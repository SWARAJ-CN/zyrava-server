"""Offline checks for the image reader, including real Pillow decoders."""
import base64
import importlib.util
import io
import json
from pathlib import Path
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image, ImageDraw

spec = importlib.util.spec_from_file_location("recognize", Path(__file__).with_name("recognize.py"))
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)


def sample(format="JPEG", **options):
    buffer = io.BytesIO()
    Image.new("RGB", (160, 80), "white").save(buffer, format, **options)
    return buffer.getvalue()


class ScreenshotTests(unittest.TestCase):
    def test_flat_playlist_takes_the_lightweight_path_and_preserves_artwork_coordinates(self):
        image = Image.new("RGB", (1024, 860), "#141414")
        for i in range(13):
            image.paste((160, 112, 74), (20, 10 + i*64, 60, 50 + i*64))

        def read(page, model):
            self.assertEqual(model, "eng")
            self.assertEqual(page.size, (1536, 1290))
            return [line for i in range(13) for line in (
                [108, 15 + i*96, 24, f"Song {i}"],
                [108, 45 + i*96, 21, "Artist"],
                [750, 30 + i*96, 21, "Album"],
            )]

        with patch.object(reader, "detect_script", return_value="Latin"), \
                patch.object(reader, "language_lines", side_effect=read), \
                patch.object(reader, "rapid_lines") as neural:
            rows = reader.screenshot(image, "")
            neural.assert_not_called()
        self.assertEqual(len(rows), 39)
        self.assertEqual(rows[-3][:4], [72, 778, 16, "Song 12"])
        self.assertEqual(sum(len(line) == 5 for line in rows), 13)

    def test_sparse_credits_still_get_the_artwork_reader(self):
        image = Image.new("RGB", (900, 760), "navy")
        with patch.object(reader, "detect_script", return_value="Latin"), \
                patch.object(reader, "language_lines", return_value=[[40, 50, 22, "Publisher"]]), \
                patch.object(reader, "rapid_lines", return_value=[[16, 60, 64, "Title"]]) as neural:
            self.assertEqual(reader.screenshot(image, ""), [[16, 60, 64, "Title"]])
            neural.assert_called_once()

    def test_stacked_display_type_keeps_the_slanted_artist_credit(self):
        rows = [
            ([[304, 35], [615, 43], [612, 139], [301, 131]], "MALAYALT", .91),
            ([[324, 119], [589, 119], [589, 217], [324, 217]], "MANKA", .97),
            ([[21, 818], [111, 816], [112, 852], [22, 854]], "SRINA MUSIC", .95),
            ([[747, 862], [875, 823], [884, 853], [756, 892]], "ZUKABOI", .99),
        ]
        mat = np.zeros((896, 896, 3), dtype=np.uint8)
        with patch.object(reader, "rapid_reader") as model:
            model.return_value.get_crop_img_list.return_value = [mat[:80, :250]] * 2
            model.return_value.text_rec.return_value = (
                [("MALAYALI", .97)]*3 + [("MALAYAU", .9)] + [("MANKA", .95)]*4, 0)
            card = reader.song_card(rows, 896, 896, mat)
        self.assertEqual(card, {"titles": ["MALAYALI MANKA", "MALAYALT MANKA"], "credits": ["ZUKABOI"]})
        _, top, _, bottom = reader.text_bounds(rows[-1][0])
        self.assertGreater(bottom-top, 30)

    def test_custom_poster_admits_another_complete_reading_but_not_single_words(self):
        card = {"titles": ["SUMMER RAIN"], "credits": []}
        lines = [[112, 230, 110, "SUMMER"], [94, 345, 105, "RAIN"], [705, 735, 44, "A Singer"]]
        reader.add_display_details(card, {"titles": ["SUMMER RAlN", "RAIN"]}, lines, 800)
        self.assertEqual(card, {"titles": ["SUMMER RAIN", "SUMMER RAlN"], "credits": ["A Singer"]})

    def test_video_thumbnail_keeps_repeated_words_and_ignores_promotion(self):
        rows = [
            ([[882, 20], [], [978, 66]], "Logo", .9),
            ([[368, 191], [], [574, 262]], "GIRA", .87),
            ([[143, 193], [], [345, 261]], "GIRA", .88),
            ([[255, 294], [], [448, 317]], "VASUKIVAIBHAV", .97),
            ([[150, 330], [], [585, 392]], "11 MILLION+", .98),
            ([[307, 403], [], [474, 427]], "V I E W S", .97),
        ]
        self.assertEqual(reader.song_card(rows, 1000, 563),
                         {"titles": ["GIRA GIRA"], "credits": ["VASUKIVAIBHAV"]})
        self.assertIsNone(reader.song_card(rows[:-2], 1000, 563))
        self.assertIsNone(reader.song_card(rows[-2:], 1000, 563))

    def test_staggered_song_title_stays_separate_from_the_film_and_view_counter(self):
        rows = [
            ([[406, 49], [], [589, 101]], "DO AUR DO", .92),
            ([[410, 91], [], [590, 172]], "PYAAR", .96),
            ([[441, 353], [], [731, 437]], "JAZBAATI", .96),
            ([[18, 393], [], [153, 502]], "12", .99),
            ([[154, 416], [], [356, 455]], "MILLION+", .98),
            ([[635, 419], [], [832, 497]], "HAI DIL", .92),
            ([[156, 449], [], [330, 498]], "VIEWS", .98),
            ([[509, 510], [], [756, 529]], "SINGERS ARMAAN MALIK ANANYA BIRLA", .89),
        ]
        self.assertEqual(reader.song_card(rows, 1000, 562), {
            "titles": ["JAZBAATI HAI DIL"], "credits": ["SINGERS ARMAAN MALIK ANANYA BIRLA"]})

    def test_wide_song_lists_keep_their_rows(self):
        image = io.BytesIO()
        Image.new("RGB", (640, 360), "navy").save(image, "PNG")
        lines = [[10, 35, 48, "First Song 3:20"], [10, 200, 48, "Second Song 2:42"]]
        with patch.object(reader, "screenshot", return_value=lines), patch.object(reader, "read_song_card") as read:
            self.assertEqual(reader.read_image(image.getvalue(), ""), {"lines": lines})
            read.assert_not_called()

    def test_portrait_poster_keeps_the_film_title_and_release_clues(self):
        image = io.BytesIO()
        Image.new("RGB", (600, 900), "navy").save(image, "PNG")
        lines = [[10, 40, 34, "A FILM BY A DIRECTOR"], [20, 240, 88, "MINNAL"],
                 [20, 332, 91, "MURALI"], [22, 612, 24, "Malayalam Movie"],
                 [12, 687, 30, "IN CINEMAS 2021"]]
        with patch.object(reader, "screenshot", return_value=lines):
            result = reader.read_image(image.getvalue(), "")
        cover, = result["covers"]
        self.assertEqual(cover["titles"], [])
        self.assertEqual(cover["poster"]["titles"][0], "MINNAL MURALI")
        self.assertEqual(cover["poster"]["year"], "2021")
        self.assertEqual(cover["poster"]["language"], "mal")
        self.assertIn("thumb", cover)

    def test_poster_hints_keep_short_titles_and_reject_playlist_rows(self):
        self.assertEqual(reader.poster_hints([[0, 10, 87, "RRR"]], 700)["titles"], ["RRR"])
        self.assertEqual(reader.poster_hints([[0, 10, 87, "2018"]], 700)["titles"], ["2018"])
        self.assertEqual(reader.poster_hints([[0, 10, 21, "Movie: Leo"]], 700)["titles"], ["Leo"])
        self.assertIsNone(reader.poster_hints([[0, 10, 87, "Movie: Leo"], [400, 10, 20, "03:15"]], 700))
        self.assertIsNone(reader.poster_hints([[0, 10, 87, "Movie: Leo", "cover"]], 700))
        self.assertEqual(reader.poster_hints([[2, 30, 20, "Music by Ari Singh"]], 700),
                         {"music": "Ari Singh", "titles": []})

    def test_static_images_with_and_without_animation_attribute(self):
        for format in ("JPEG", "PNG", "WEBP"):
            with self.subTest(format=format), patch.object(reader, "detect_script", return_value="Han"), \
                    patch.object(reader, "rapid_lines", return_value=[]) as read:
                self.assertEqual(reader.read_image(sample(format), ""), {"lines": []})
                read.assert_called_once()

    def test_auto_selects_models_and_manual_choice_overrides_detection(self):
        lines = [[1, 2, 20, "മലരേ"]]
        with patch.object(reader, "detect_script", return_value="Malayalam") as detect, \
                patch.object(reader, "language_lines", return_value=lines) as read:
            self.assertEqual(reader.read_image(sample(), ""), {"lines": lines})
            self.assertEqual(read.call_args.args[1], "mal")
            reader.read_image(sample(), "hin")
            self.assertEqual(read.call_args.args[1], "hin")
            detect.assert_called_once()

    def test_missing_detector_falls_back_to_default_reader(self):
        with patch.object(reader, "detect_script", side_effect=RuntimeError), \
                patch.object(reader, "rapid_lines", return_value=[]) as read:
            self.assertEqual(reader.read_image(sample(), ""), {"lines": []})
            read.assert_called_once()

    def test_rejects_invalid_or_animated_samples_before_detection(self):
        animated = sample("PNG", save_all=True, append_images=[Image.new("RGB", (160, 80))])
        with patch.object(reader, "detect_script") as detect:
            for data in (animated, b"not an image"):
                with self.assertRaises(reader.InvalidSample):
                    reader.read_image(data, "")
            detect.assert_not_called()

    def test_small_screenshots_get_a_second_read_at_a_different_scale(self):
        sharp = [[2, 3, 15, "First Song"]]
        soft = sharp + [[2, 20, 12, "Artist"]]
        with patch.object(reader, "language_lines", side_effect=[sharp, soft]) as read:
            self.assertEqual(reader.read_image(sample(), "eng")["lines"], soft)
            self.assertEqual(read.call_args_list[0].args[0].size, (640, 320))
            self.assertEqual(read.call_args_list[1].args[0].size, (480, 240))

    def test_cover_seams_are_distinct_from_an_ordinary_square_screenshot(self):
        image = Image.new("RGB", (447, 447), "black")
        self.assertEqual(reader.cover_grid(image), [])
        colors = ["red", "blue", "green", "yellow"]
        for i, color in enumerate(colors):
            image.paste(Image.new("RGB", (224, 224), color), (224*(i % 2), 224*(i // 2)))
        tiles = reader.cover_grid(image)
        self.assertEqual([t.getpixel((50, 50)) for t in tiles],
                         [Image.new("RGB", (1, 1), c).getpixel((0, 0)) for c in colors])

    def test_partial_thumbnails_only_match_the_same_visible_artwork(self):
        rng = np.random.default_rng(109)
        blocks = rng.integers(65, 240, (8, 8, 3), dtype=np.uint8)
        pixels = np.repeat(np.repeat(blocks, 5, axis=0), 5, axis=1)
        image = Image.new("RGB", (240, 92), "#121212")
        image.paste(Image.fromarray(pixels), (24, 14))
        image.paste(Image.fromarray(pixels), (24, 75))
        lines = [[76, 14, 20, "First"], [76, 35, 20, "Artist"], [76, 75, 20, "Last"]]
        reader.attach_thumbnails(image, lines, 76, 20)
        self.assertEqual(len(lines[1]), 4)
        cover = io.BytesIO()
        Image.fromarray(pixels).save(cover, "PNG")
        same = base64.b64encode(cover.getvalue()).decode()
        unrelated = base64.b64encode(sample()).decode()
        scores = reader.compare_covers(json.dumps([[lines[2][4], unrelated, same]]))
        self.assertEqual(scores[0][0], 0)
        self.assertGreaterEqual(scores[0][1], 94)

    def test_compressed_matching_artwork_beats_unrelated_art(self):
        import random

        def art(seed, size, quality):
            randomizer = random.Random(seed)
            image = Image.new("RGB", (224, 224), "navy")
            draw = ImageDraw.Draw(image)
            for _ in range(75):
                x, y = randomizer.randrange(206), randomizer.randrange(206)
                draw.ellipse((x, y, x+12, y+12), fill=randomizer.choice(["white", "orange", "yellow"]))
            out = io.BytesIO()
            image.resize((size, size)).save(out, "JPEG", quality=quality)
            return base64.b64encode(out.getvalue()).decode()

        group = [art(5, 224, 40), art(6, 150, 80), art(5, 150, 80)]
        scores = reader.compare_covers(json.dumps([group]))[0]
        self.assertEqual(scores[0], 0)
        self.assertGreaterEqual(scores[1], 16)
        for bad in (b"[]", b"not-json", b'[["x"]]', json.dumps([group] * 10)):
            with self.assertRaises(reader.InvalidSample):
                reader.compare_covers(bad)


class MusicTests(unittest.TestCase):
    def test_quiet_tones_and_beats_survive_without_speech(self):
        t = np.arange(4*reader.RATE) / reader.RATE
        pcm = (24*np.sin(2*np.pi*660*t) + 18*np.sin(2*np.pi*85*t)*(t % .5 < .1)
               + 8*np.sin(2*np.pi*30*t)).astype("<i2")
        self.assertLess(np.abs(pcm).max(), 80)
        clean = reader.prepare_music(pcm)
        self.assertEqual(len(clean), len(pcm))
        self.assertGreater(np.abs(clean).max(), 5000)
        spectrum = np.abs(np.fft.rfft(clean))
        self.assertGreater(spectrum[4*660], spectrum[4*30])
        self.assertGreater(spectrum[4*85], spectrum[4*30])

    def test_silence_dc_and_a_single_click_do_not_trigger_lookup(self):
        pcm = np.zeros(reader.RATE*4, dtype="<i2")
        self.assertIsNone(reader.prepare_music(pcm))
        pcm.fill(90)
        self.assertIsNone(reader.prepare_music(pcm))
        pcm[0] = 20000
        self.assertIsNone(reader.prepare_music(pcm))


if __name__ == "__main__":
    unittest.main()
