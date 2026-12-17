"""Single-use media reader. The file and the reply never leave the pipes."""
import base64
from functools import cache
import io
import json
from pathlib import Path
import re
import sys
import wave

CACHE = Path(__file__).resolve().parents[1] / ".moderation-cache"
RATE = 16000
OCR_PATH = CACHE / "search-ocr"
SCRIPT_MODELS = {
    "Arabic": "ara+urd", "Bengali": "ben", "Cyrillic": "rus", "Devanagari": "hin+mar",
    "Gujarati": "guj", "Gurmukhi": "pan", "Hangul": "kor", "Korean": "kor",
    "Japanese": "jpn", "Hiragana": "jpn", "Katakana": "jpn", "Kannada": "kan",
    "Malayalam": "mal", "Tamil": "tam", "Telugu": "tel", "Thai": "tha",
}


class InvalidSample(Exception):
    pass


def detect_script(image):
    from tesserocr import PyTessBaseAPI, PSM
    # Short song cards contain fewer characters than a scanned page. Try
    # a second scale only when the first pass has little script evidence.
    with PyTessBaseAPI(path=str(OCR_PATH), lang="osd", psm=PSM.OSD_ONLY) as engine:
        engine.SetVariable("min_characters_to_try", "12")
        engine.SetImage(image)
        best = engine.DetectOrientationScript() or {}
        if best.get("script_conf", 0) < 4:
            scale = 1.35 if max(image.size) < 1300 else .7
            engine.SetVariable("min_characters_to_try", "6")
            engine.SetImage(image.resize(tuple(max(1, round(n * scale)) for n in image.size)))
            other = engine.DetectOrientationScript() or {}
            if other.get("script_conf", 0) > best.get("script_conf", 0):
                best = other
        return best.get("script_name") if best.get("script_conf", 0) >= 2 else None


def decode_image(data, max_pixels=16000000):
    from PIL import Image, ImageOps
    try:
        with Image.open(io.BytesIO(data), formats=("PNG", "JPEG", "WEBP")) as original:
            # Pillow only defines is_animated on formats supporting multiple frames.
            if original.width * original.height > max_pixels or getattr(original, "is_animated", False):
                raise InvalidSample()
            original.thumbnail((2200, 3200))
            return ImageOps.exif_transpose(original).convert("RGB")
    except (OSError, ValueError, Image.DecompressionBombError) as exc:
        raise InvalidSample() from exc


def enhance(image):
    from PIL import Image, ImageFilter, ImageOps
    # Keep OCR coordinates consistent by resizing the whole input once.
    scale = min(4, 1000 / image.width, 2000 / image.height)
    if scale < 1.35:
        return image
    size = tuple(max(1, round(n * scale)) for n in image.size)
    enlarged = image.resize(size, Image.Resampling.LANCZOS)
    return ImageOps.autocontrast(enlarged, cutoff=1).filter(ImageFilter.UnsharpMask(1.6, 90, 4))


def printed_list(gray, image):
    """Read flat-background lists without loading the neural artwork models."""
    from statistics import median
    from PIL import Image
    # Keep highlighted rows visible, including pale credits on grey. Work
    # on grayscale only and map coordinates back before sampling colour art.
    scale = min(1.5, 2400 / max(gray.size))
    size = tuple(max(1, round(side * scale)) for side in gray.size)
    page = gray.resize(size, Image.Resampling.LANCZOS).point(lambda x: (x - 67) * 2.78)
    lines = language_lines(page, "eng")
    if len(lines) < 8:
        return None
    for line in lines:
        line[:3] = [round(v / scale) for v in line[:3]]
    # Reject scattered poster credits and page furniture. A music list
    # repeats the same left edge at several different vertical positions.
    unit = median(row[2] for row in lines)
    column = max(lines, key=lambda row: sum(abs(other[0]-row[0]) <= unit for other in lines))
    aligned = [row for row in lines if abs(row[0]-column[0]) <= unit]
    if len(aligned) < 6 or max(row[2] for row in aligned) > image.height / 12:
        return None
    refine_playlist_column(image, lines, reread=False)
    return lines


def screenshot(original, language, image=None):
    from PIL import Image, ImageOps, ImageStat
    image = image or enhance(original)
    small = max(original.size) < 700
    gray = ImageOps.grayscale(image)
    dark = ImageStat.Stat(gray).median[0] < 125
    if dark:
        gray = ImageOps.invert(gray)
    try:
        models = language
        script = None
        if not language:
            script = detect_script(gray)
            if small and not script:
                # Compression can break the continuous headlines of Indic text.
                script = detect_script(gray.point(lambda px: 0 if px < 160 else 255))
                if script in ("Bengali", "Devanagari"):
                    models = "hin+ben+mar"
            models = models or ("eng" if small and script == "Latin" else SCRIPT_MODELS.get(script))
        if not small and (language == "eng" or not language and script in ("Latin", None)):
            if max(gray.histogram()) >= gray.width * gray.height * .35:
                printed = printed_list(gray, image)
                if printed:
                    return printed
        if models:
            lines = language_lines(gray, models)
            if small and (len(lines) < 2 or len(lines) % 2):
                # Sharpening helps faint type but can join adjacent letters.
                # Compare with gentle interpolation, keeping one layout intact.
                soft = original.convert("L").resize(tuple(3*n for n in original.size), Image.Resampling.BILINEAR)
                other = language_lines(ImageOps.invert(soft) if dark else soft, models)
                if len(other) > len(lines):
                    lines = other
            if any(any(c.isalpha() for c in line[3]) for line in lines):
                return lines
    except (ImportError, RuntimeError, OSError):
        # Older local installs may still be missing the script detector or
        # a language pack. The bundled Latin/Chinese reader works offline.
        pass

    lines = rapid_lines(image)
    if len(lines) >= 8:
        refine_playlist_column(image, lines)
    return lines


def refine_playlist_column(image, lines, reread=True):
    """Re-read small type in a playlist's stacked title and artist column."""
    from difflib import SequenceMatcher
    import numpy as np
    from PIL import Image, ImageOps, ImageStat
    height = int(np.median([line[2] for line in lines]))
    if height < 6:
        return
    starts = np.array([line[0] for line in lines])
    counts = (np.abs(starts[:, None] - starts) <= height).sum(axis=1)
    column = starts[counts.argmax()]
    right = starts[(starts > column + height*5) & (counts >= 3)]
    if counts.max() < 5 or not right.size:
        return
    main = [line for line in lines if abs(line[0]-column) <= height]
    if column >= height*2:
        attach_thumbnails(image, main, int(column), height)
    if not reread:
        return
    try:
        from tesserocr import PyTessBaseAPI, PSM
        with PyTessBaseAPI(path=str(OCR_PATH), lang="eng", psm=PSM.SINGLE_LINE) as engine:
            for line in main[:100]:
                x, y, h, text = line[:4]
                if not text.isascii() or not 6 <= h <= 44:
                    continue
                crop = image.crop((max(0, x-4), y, int(right.min())-5, y+h)).convert("L")
                if ImageStat.Stat(crop).median[0] < 125:
                    crop = ImageOps.invert(crop)
                engine.SetImage(crop.resize((crop.width*3, h*3), Image.Resampling.LANCZOS))
                candidate = engine.GetUTF8Text().strip()
                # Recover lost spaces without accepting an unrelated second reading.
                if engine.MeanTextConf() >= 82 and len(candidate) <= 180 and SequenceMatcher(
                        None, text.replace(" ", ""), candidate.replace(" ", "")).ratio() >= .94:
                    line[3] = candidate
    except (ImportError, RuntimeError, OSError):
        pass


def attach_thumbnails(image, lines, column, height):
    """Find the two shared vertical edges of the artwork beside the text."""
    import numpy as np
    start = max(0, column-5*height)
    strip = np.asarray(image.crop((start, 0, column, image.height)), dtype=np.int16)
    contrast = np.abs(np.diff(strip, axis=1)).max(axis=2).mean(axis=0)
    peaks = np.argsort(contrast)[-2:]
    left, right = sorted(peaks+1)
    side = int(right-left)
    if not 24 <= side <= 96 or contrast[peaks].min() < max(16, np.median(contrast)*2):
        return
    pixels = strip[:, left:right]
    edges = np.abs(np.diff(pixels, axis=0)).max(axis=2).mean(axis=1)
    edges[pixels[:-1].std(axis=1).max(axis=1) > 10] = 0
    for line in lines[:100]:
        y = line[1]
        lo, hi = max(0, y-side//4), min(len(edges), y+side//4)
        if hi <= lo:
            continue
        top = lo + int(edges[lo:hi].argmax()) + 1
        if edges[top-1] < 14:
            continue
        bottom = min(image.height, top+side)
        # A screenshot can end partway through a row, with a black border.
        while bottom > top and pixels[bottom-1].max() < 4:
            bottom -= 1
        if bottom-top < side*.32:
            continue
        thumb = io.BytesIO()
        image.crop((int(start+left), top, int(start+right), bottom)).save(thumb, "JPEG", quality=92)
        line.append(base64.b64encode(thumb.getvalue()).decode("ascii"))


@cache  # The worker exits after one upload. Share the model across its OCR passes.
def rapid_reader():
    import cv2
    from rapidocr_onnxruntime import RapidOCR
    cv2.setNumThreads(1)
    # RapidOCR's detector selects its own size buckets. Bound the image at
    # the preprocessor and avoid padding a whole batch to the longest line.
    return RapidOCR(intra_op_num_threads=1, inter_op_num_threads=1,
                    det_limit_type="max", max_side_len=608, rec_batch_num=1, use_cls=False)


def text_bounds(box):
    """Measure the short edges, since a rising baseline can cross the top left."""
    from math import dist
    if len(box) != 4:
        return (*box[0], *box[2])
    left = min(p[0] for p in box)
    right = max(p[0] for p in box)
    height = (dist(box[0], box[3]) + dist(box[1], box[2])) / 2
    center = sum(p[1] for p in box) / 4
    return left, center-height/2, right, center+height/2


def rapid_lines(image):
    import cv2
    import numpy as np
    ocr = rapid_reader()
    rows, _ = ocr(cv2.cvtColor(np.asarray(image), cv2.COLOR_RGB2BGR))
    lines = []
    for box, text, confidence in rows or []:
        if confidence < .81 or not text.strip():
            continue
        x, y, _, bottom = text_bounds(box)
        lines.append([round(x), round(y), round(bottom-y), text.strip()[:180]])
    return lines[:180]


def language_lines(image, language):
    from tesserocr import PyTessBaseAPI, PSM, RIL
    lang = language if language == "eng" else language + "+eng"
    lines = []
    with PyTessBaseAPI(path=str(OCR_PATH), lang=lang, psm=PSM.SPARSE_TEXT) as engine:
        engine.SetImage(image)
        engine.Recognize()
        iterator = engine.GetIterator()
        while iterator:
            box = iterator.BoundingBox(RIL.TEXTLINE)
            if box and iterator.Confidence(RIL.TEXTLINE) >= 72:
                text = iterator.GetUTF8Text(RIL.TEXTLINE).strip()
                if text:
                    lines.append([box[0], box[1], box[3] - box[1], text[:180]])
            if len(lines) >= 180 or not iterator.Next(RIL.TEXTLINE):
                break
    return lines


def cover_grid(image):
    """Find a grid of square covers using discontinuities along both axes."""
    if min(image.size) < 105:
        return []
    import numpy as np
    sample = image.copy()
    sample.thumbnail((900, 900))
    pixels = np.asarray(sample, dtype=np.int16)

    def borders(axis):
        contrast = np.abs(np.diff(pixels, axis=axis)).max(axis=2)
        profile = np.minimum(contrast, 70).mean(axis=1-axis)
        peaks = max(18, np.median(profile) * 1.7, np.percentile(profile, 98))
        return [count for count in (3, 2, 1)
                if all(profile[mid-3:mid+3].max() >= peaks
                       for mid in (round(len(profile)*i/count) for i in range(1, count)))]

    rows, columns = borders(0), borders(1)
    for ny in rows:
        for nx in columns:
            w, h = image.width // nx, image.height // ny
            if nx * ny == 1 or min(w, h) < 100 or not .92 <= w / h <= 1.08:
                continue
            tiles = []
            for row in range(ny):
                for col in range(nx):
                    x, y = round(col * image.width / nx), round(row * image.height / ny)
                    tiles.append(image.crop((x, y, x+w, y+h)))
            return tiles
    return []


def expanded_title(mat, box, initial, engine):
    """Recover faint initials and flourishes outside the detected word box."""
    import cv2
    import numpy as np
    from difflib import SequenceMatcher
    x, y, w, h = cv2.boundingRect(np.asarray(box, dtype=np.float32))
    # A slanted baseline inflates the enclosing rectangle. Size the margin
    # from the character height so the crop doesn't pick up adjacent lines.
    left, top, right, bottom = text_bounds(box)
    if h > (bottom-top) * 1.1:
        pad = (bottom-top) * .025
        x, y, w, h = cv2.boundingRect(np.asarray([[left, top-pad], [right, bottom+pad]], dtype=np.float32))
    crop = mat[max(0, y-h//2):y+h+h//2, max(0, x-h):x+w+h]
    # Colored type can be almost invisible in grayscale. Require agreement
    # across representations before using a weak reading as a lookup hint.
    chroma = crop.max(axis=2) - crop.min(axis=2)
    votes = {}
    red = mat[max(0, y-h//2):y+h+h//2, max(0, x-3*h//4):x+w+3*h//4, 2]
    for channel in (chroma, red, cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)):
        layer = cv2.normalize(channel, None, 0, 255, cv2.NORM_MINMAX)
        layer = cv2.copyMakeBorder(layer, 8, 8, 10, 10, cv2.BORDER_REPLICATE)
        if np.median(layer) < 125:
            layer = 255-layer
        height, width = layer.shape
        engine.SetImageBytes(layer.tobytes(), width, height, 1, width)
        text = engine.GetUTF8Text().strip(" \t\r\n.,:®‘’\"'_-").strip()
        if 5 <= len(text) <= 60 and all(c.isalpha() or c == " " for c in text):
            key = text.casefold()
            votes[key] = votes.get(key, 0) + 1
            if votes[key] >= 2 and SequenceMatcher(None, initial.casefold(), key).ratio() >= .7:
                return text
    return None


FILM_CREDIT = re.compile(r"director|directed\s*by|produced\s*by|motion\s*picture|soundtrack|"
                         r"starring|screenplay|cinematography|film\s*by|in\s*cinemas", re.I)
MUSIC_CREDIT = re.compile(r"^musi[cg](?:\s*(?:director|by))?[\s:|.-]*", re.I)
FILM_LANGUAGES = {"malayalam": "mal", "tamil": "tam", "telugu": "tel", "hindi": "hin",
                  "kannada": "kan", "bengali": "ben", "marathi": "mar", "gujarati": "guj",
                  "punjabi": "pan", "english": "eng", "urdu": "urd"}


def film_language(lines):
    for row in lines:
        match = re.search(r"\b([a-z]+)\s+(?:movie|film|version|dubbed)\b", row[3], re.I)
        if match and match[1].lower() in FILM_LANGUAGES:
            return FILM_LANGUAGES[match[1].lower()]
    return None


def poster_hints(lines, side):
    """Select prominent titles separately from small cast and production credits."""
    if not lines or any(len(row) > 4 or re.search(r"\d+:\d\d\s*$", row[3]) for row in lines):
        return None
    hints = {}
    language = film_language(lines)
    if language:
        hints.update(language=language, explicit=True)
    titles = []
    for x, y, height, text in lines:
        text = text.strip()
        label = re.match(r"^(?:movie|film)(?:\s*title)?\s*[:|-]\s*(.+)", text, re.I)
        if label or FILM_CREDIT.search(text):
            hints["explicit"] = True
        year = re.search(r"\b(?:19|20)\d\d\b", text)
        if year and (len(text) != 4 or height < side * .05):
            hints["year"] = year.group()
            if len(text) == 4:
                continue
        if MUSIC_CREDIT.match(text):
            credit = MUSIC_CREDIT.sub("", text)
            if 5 <= len(credit) <= 100:
                hints["music"] = credit
            continue
        if label:
            text = label.group(1)
        if not label and height < side * .03:
            continue
        if (not 2 <= len(text) <= 80 or FILM_CREDIT.match(text) or re.search(r"film\s*by", text, re.I)
                or (language and re.search(r"\b(?:movie|film|version|dubbed)$", text, re.I))
                or re.search(r"^(?:lyrics|singer|written by|presented by)|(?:presents|productions|records)$", text, re.I)):
            continue
        if sum(c.isalpha() for c in text) >= 2 or (text.isdigit() and 3 <= len(text) <= 4):
            titles.append((x, y, height, text))
    if not titles and not hints.get("music") and not hints.get("explicit"):
        return None
    titles.sort(key=lambda row: -row[2])
    if titles and titles[0][2] < .05 * side and not hints.get("explicit"):
        if hints.get("music"):
            titles = []
        else:
            hints["small"] = True
    names = [row[3] for row in titles[:2]]
    if len(titles) > 1:
        a, b = sorted(titles[:2], key=lambda row: (row[1], row[0]))
        if (titles[1][2] >= .7 * titles[0][2] and b[1] - a[1] < 1.8 * a[2]
                and len(a[3]) + len(b[3]) < 75):
            if b[1] - a[1] < .5 * a[2] and a[0] > b[0]:
                a, b = b, a
            names.insert(0, a[3] + " " + b[3])
    hints["titles"] = names
    return hints


def cover_titles(tile, reader, engine, single=False):
    import cv2
    import numpy as np
    mat = cv2.resize(cv2.cvtColor(np.asarray(tile), cv2.COLOR_RGB2BGR), (896, 896),
                     interpolation=cv2.INTER_CUBIC)
    rows, _ = reader(mat, text_score=.35)
    titles = []
    # Ignore small print and publisher badges. Low-confidence candidates
    # are never returned as songs without independent artwork verification.
    lines = []
    prominent = []
    for box, text, confidence in rows or []:
        x, y, right, bottom = text_bounds(box)
        if confidence >= .85:
            lines.append([x, y, bottom-y, text])
        if bottom-y >= 52 and right-x >= 130:
            prominent.append((bottom-y, box, text, confidence))
    poster = poster_hints(lines, 896)
    card = None
    if single and not (poster and poster.get("explicit")):
        card = song_card(rows or [], 896, 896, mat)
    if card:
        return card["titles"], poster, card
    for _, box, text, confidence in sorted(prominent, key=lambda row: -row[0])[:4]:
        if confidence < .88 or len(text) < 5:
            text = expanded_title(mat, box, text, engine) if engine else None
        if text and 5 <= len(text) <= 80 and sum(c.isalpha() for c in text) >= 5:
            titles.append(text)
        if len(titles) >= 2:
            break
    return titles, poster, card


def attach_cover_art(cover, tile):
    tile.thumbnail((256, 256))
    thumb = io.BytesIO()
    tile.save(thumb, format="JPEG", quality=90)
    cover["thumb"] = base64.b64encode(thumb.getvalue()).decode("ascii")


PROMOTION = re.compile(r"[\d.,]*(?:[kmb]\+?)?views|"
                       r"[\d.,]*(?:[mb][il1]{3,4}on|lakh|crore)s?\+?(?:views)?|"
                       r"(?:official|full|hd)?(?:musicvideo|lyricalvideo|videosong|lyricalsong|video|lyrical|audio)", re.I)
PUBLISHER = re.compile(r"\b(?:presents?|productions?|records?|music|original|soundtrack|lyrics|directed|label)\b"
                       r"|https?:|www\.|@", re.I)


def display_readings(mat, group):
    """Re-read only the large lettering, straightened and separated from its background."""
    from collections import Counter
    from difflib import SequenceMatcher
    import cv2
    import numpy as np
    reader = rapid_reader()
    boxes = np.asarray([row[6] for row in group], dtype=np.float32)
    crops = reader.get_crop_img_list(mat, boxes)
    variants = []
    for crop in crops:
        gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
        saturation = cv2.cvtColor(crop, cv2.COLOR_BGR2HSV)[:, :, 1]
        # Saturation separates light lettering from a colourful illustration.
        # Widen compressed fonts before the recognizer resizes the line.
        for layer in (gray, 255-saturation, crop[:, :, 0], crop[:, :, 1]):
            _, ink = cv2.threshold(layer, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
            wide = cv2.resize(ink, None, fx=1.3, fy=1, interpolation=cv2.INTER_CUBIC)
            variants.append(cv2.cvtColor(wide, cv2.COLOR_GRAY2BGR))
    readings, _ = reader.text_rec(variants)
    corrected = []
    for index, block in enumerate(group):
        original = block[4]
        votes = Counter()
        for text, confidence in readings[4*index:4*index+4]:
            text = text.strip()
            if confidence >= .82 and 2 <= len(text) <= 80 and SequenceMatcher(
                    None, text.casefold(), original.casefold()).ratio() >= .65:
                votes[text] += 1
        best = max(votes, key=votes.get, default=original)
        corrected.append(best if votes[best] >= 3 else original)
    return " ".join(corrected)


def song_card(rows, width, height, mat=None):
    """Read a poster or video thumbnail, retaining repeated and staggered words."""
    blocks = []
    promo = False
    for box, text, confidence in rows:
        text = text.strip()
        if confidence < (.5 if mat is not None else .74) or not text:
            continue
        if PROMOTION.fullmatch(re.sub(r"\s+", "", text)):
            promo = True
            continue
        if re.match(r"^(?:singers?|vocals?|sung by)\b", text, re.I):
            promo = True
        if (sum(c.isalpha() for c in text) < 2 or len(text) > 100
                or re.search(r"https?:|www\.|@", text, re.I)):
            continue
        left, top, right, bottom = text_bounds(box)
        blocks.append((left, top, right, bottom, text, confidence, box))
    if not promo and (mat is None or len(blocks) > 12):
        return None

    # Keep small publisher badges and the credits out of the display title.
    unit_height = height if promo else min(width, height)
    large = [b for b in blocks if b[3]-b[1] >= unit_height*.075 and b[2]-b[0] >= width*.08
             and not (b[1] < height*.1 and (b[2] < width*.2 or b[0] > width*.8))]
    if not large:
        return None
    groups = []
    for block in sorted(large, key=lambda b: b[1]):
        x, y, right, bottom = block[:4]
        for group in groups:
            a, b, end, base = group[-1][:4]
            unit = max(base-b, bottom-y)
            if (min(base-b, bottom-y) >= (.55 if promo else .7)*unit and y-b <= 1.55*unit
                    and max(x-end, a-right) <= unit):
                if y-b < .45*unit and x < a:
                    group.insert(len(group)-1, block)
                else:
                    group.append(block)
                break
        else:
            groups.append([block])

    def area(group):
        return sum((r-x)*(bottom-y)*score for x, y, r, bottom, _, score, _ in group)

    group = max(groups, key=area)
    title = " ".join(b[4] for b in group)
    if len(title) > 100 or len(group) > 4:
        return None
    left, right = min(b[0] for b in group), max(b[2] for b in group)
    base = max(b[3] for b in group)
    # Singers are often printed together with no readable delimiters. Keep
    # each line intact for comparison against the catalogue's artist names.
    credits = []
    size = max(b[3]-b[1] for b in group)
    for x, y, end, bottom, text, score, _ in blocks:
        if score < .8:
            continue
        if promo:
            if not (base-height*.015 <= y <= base+height*.16 and bottom-y < height*.075
                    and x < right and end > left):
                continue
        elif bottom-y >= size*.7 or PUBLISHER.search(text):
            continue
        credits.append(text)
    titles = [title]
    if mat is not None and any(b[5] < .99 for b in group):
        alternate = display_readings(mat, group)
        if title.casefold() != alternate.casefold() and len(alternate) <= 100:
            titles.insert(0, alternate)
    return {"titles": titles, "credits": credits[:5]}


def read_song_card(image):
    import cv2
    import numpy as np
    # Keep the original colour contrast. Sharpening used for screenshot
    # text can merge the edges of outlined or pixelated display letters.
    scale = 1000 / max(image.size)
    mat = cv2.resize(cv2.cvtColor(np.asarray(image), cv2.COLOR_RGB2BGR), None,
                     fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
    rows, _ = rapid_reader()(mat, text_score=.5)
    return song_card(rows or [], mat.shape[1], mat.shape[0], mat)


def add_display_details(card, poster, lines, side):
    """Keep a second full-title reading and credits from the other OCR scale."""
    from difflib import SequenceMatcher
    if poster and poster.get("titles"):
        name = poster["titles"][0]
        if (all(name.casefold() != title.casefold() for title in card["titles"])
                and SequenceMatcher(None, card["titles"][0].casefold(), name.casefold()).ratio() >= .85):
            card["titles"].append(name)
    for _, _, height, text in lines:
        if (.012*side <= height < .06*side and 3 <= len(text) <= 60
                and sum(c.isalpha() for c in text) >= 3 and not PUBLISHER.search(text)
                and not PROMOTION.fullmatch(re.sub(r"\s+", "", text))
                and text not in card["credits"] and len(card["credits"]) < 5):
            card["credits"].append(text)


def read_image(data, language):
    from contextlib import ExitStack
    from PIL import ImageOps
    if language and language not in json.loads(Path(__file__).with_name("languages.json").read_text()):
        raise InvalidSample()
    image = decode_image(data)
    tiles = cover_grid(image)
    poster = None
    display = False
    if not tiles:
        enhanced = enhance(image)
        lines = screenshot(image, language, enhanced)
        if min(image.size) < 100 or len(lines) > 32:
            return {"lines": lines}
        square = .94 <= image.width / image.height <= 1.06
        poster = poster_hints(lines, min(enhanced.size))
        display = (.5 <= image.width / image.height <= 2.4 and len(lines) <= 18
                   and not (poster and poster.get("explicit"))
                   and not any(len(row) > 4 or re.search(r"\d+:\d\d\s*$", row[3]) for row in lines))
        if display and not square:
            card = read_song_card(image)
            if card:
                add_display_details(card, poster, lines, min(enhanced.size))
                if poster:
                    card["poster"] = poster
                attach_cover_art(card, image)
                return {"lines": lines, "covers": [card]}
        if poster and poster.get("explicit") and not poster["titles"] and len(lines) < 8:
            # Oversized display type can be missed by the ordinary text detector.
            try:
                model = language or poster.get("language") or "eng"
                small = image.convert("L")
                small.thumbnail((500, 740))
                for sample in (small, enhanced):
                    other = poster_hints(language_lines(sample, model), min(sample.size))
                    if other and other["titles"]:
                        poster.update(other)
                        break
            except (ImportError, RuntimeError, OSError):
                pass
        if len(lines) >= 6 and not (poster and poster.get("explicit")) and not (
                square and display and max(row[2] for row in lines) >= .075*min(enhanced.size)):
            return {"lines": lines}
        if not square:
            if not poster:
                return {"lines": lines}
            cover = {"titles": [], "poster": poster}
            attach_cover_art(cover, image)
            return {"lines": lines, "covers": [cover]}
        tiles = [image]
    else:
        lines = []
    covers = []
    with ExitStack() as stack:
        reader = rapid_reader()
        try:
            from tesserocr import PyTessBaseAPI, PSM
            engine = stack.enter_context(PyTessBaseAPI(path=str(OCR_PATH), lang="eng", psm=PSM.SINGLE_LINE))
        except (ImportError, RuntimeError, OSError):
            engine = None
        for tile in tiles:
            titles, info, card = cover_titles(tile, reader, engine, single=display)
            if card:
                add_display_details(card, poster, lines, min(enhanced.size))
            if poster and (not info or (poster["titles"] and poster.get("explicit")) or
                           not info.get("explicit") and not poster.get("small") and not info.get("music")):
                info = poster
            if not titles and not info and engine:
                # A native-script title may be the only large text on a tile.
                gray = ImageOps.grayscale(enhance(tile))
                try:
                    model = language or SCRIPT_MODELS.get(detect_script(gray))
                    if model:
                        native = language_lines(gray, model)
                        info = poster_hints(native, min(gray.size))
                        titles = [text for _, _, height, text in native
                                  if height >= gray.height * .06 and 5 <= len(text) <= 80][:2]
                except (ImportError, RuntimeError, OSError):
                    pass
            cover = card or {"titles": titles}
            if info:
                cover["poster"] = info
            if titles or info:
                attach_cover_art(cover, tile)
            covers.append(cover)
    return {"lines": lines, "covers": covers}


def compare_covers(data):
    """Count matching artwork features that agree on position and scale."""
    import cv2
    import numpy as np
    cv2.setNumThreads(1)
    try:
        groups = json.loads(data)
    except (ValueError, RecursionError) as exc:
        raise InvalidSample() from exc
    if (not isinstance(groups, list) or not 1 <= len(groups) <= 9 or
            any(not isinstance(g, list) or not 2 <= len(g) <= 9 for g in groups) or
            sum(len(g)-1 for g in groups) > 18):
        raise InvalidSample()
    sift = cv2.SIFT_create(nfeatures=300)
    matcher = cv2.BFMatcher()

    def decode(encoded):
        if not isinstance(encoded, str) or len(encoded) > 131072:
            raise InvalidSample()
        try:
            return decode_image(base64.b64decode(encoded, validate=True), max_pixels=512*512)
        except (ValueError, InvalidSample):
            return None

    def thumbnail_score(picture, reference):
        # List thumbnails have too few keypoints for SIFT. Compare their
        # visible top strip directly, ignoring the rounded side edges.
        w, h = picture.size
        if reference is None or not .32*w <= h <= w or h < 12:
            return 0
        patch = cv2.GaussianBlur(np.asarray(picture), (3, 3), .65)[:, 2:-2]
        if patch.std(axis=(0, 1)).mean() < 10:
            return 0
        full = cv2.resize(np.asarray(reference), (w, w), interpolation=cv2.INTER_AREA)
        area = cv2.GaussianBlur(full, (3, 3), .65)[:h+3]
        scores = cv2.matchTemplate(area, patch, cv2.TM_CCOEFF_NORMED)
        _, confidence, _, (x, y) = cv2.minMaxLoc(scores)
        delta = cv2.absdiff(area[y:y+h, x:x+w-4], patch).mean()
        return round(100*confidence) if confidence >= .94 and delta < 12 else 0

    def features(picture):
        if picture is None:
            return [], None
        # A portrait poster can share part of a square soundtrack cover.
        # Preserve the proportions so the same features have the same shape.
        size = tuple(max(1, round(n * 320 / max(picture.size))) for n in picture.size)
        gray = cv2.resize(np.asarray(picture.convert("L")), size, interpolation=cv2.INTER_CUBIC)
        return sift.detectAndCompute(gray, None)

    def agreement(sample, reference):
        a, d = sample
        b, e = reference
        if len(a) < 16 or len(b) < 16:
            return 0
        pairs = [m for m, n in matcher.knnMatch(d, e, k=2) if m.distance < .75*n.distance]
        if len({m.trainIdx for m in pairs}) < 16:
            return 0
        src = np.float32([a[m.queryIdx].pt for m in pairs])
        dst = np.float32([b[m.trainIdx].pt for m in pairs])
        transform, mask = cv2.estimateAffinePartial2D(src, dst, ransacReprojThreshold=4)
        if transform is None or not .5 <= np.linalg.norm(transform[0, :2]) <= 2:
            return 0
        aligned = src[mask.ravel() > 0]
        # A small publisher badge can be shared by unrelated releases.
        if len(aligned) < 16 or np.ptp(aligned, axis=0).max() < 85:
            return 0
        return len(aligned)

    scores = []
    for group in groups:
        picture = decode(group[0])
        if picture is not None and 24 <= picture.width <= 96:
            scores.append([thumbnail_score(picture, decode(c)) for c in group[1:]])
        else:
            sample = features(picture)
            scores.append([agreement(sample, features(decode(c))) for c in group[1:]])
    return scores


def audio(data):
    import av
    import numpy as np
    # Restrict the demuxer to self-contained microphone formats. Never
    # interpret an upload as a playlist, a filename or a network location.
    formats = {b"\x1aE\xdf\xa3": "webm", b"OggS": "ogg", b"RIFF": "wav"}
    fmt = "mp4" if data[4:8] == b"ftyp" else formats.get(data[:4])
    if not fmt:
        raise InvalidSample()
    resampler = av.AudioResampler(format="s16", layout="mono", rate=RATE)
    chunks = []
    count = 0
    try:
        with av.open(io.BytesIO(data), format=fmt, options={"protocol_whitelist": ""}) as container:
            if len(container.streams) != 1 or len(container.streams.audio) != 1:
                raise InvalidSample()
            stream = container.streams.audio[0].codec_context
            if stream.channels > 2 or stream.rate > 96000 or stream.rate < 8000:
                raise InvalidSample()
            for frame in container.decode(audio=0):
                for part in resampler.resample(frame):
                    count += part.samples
                    if count > RATE * 16:
                        raise InvalidSample()
                    chunks.append(part.to_ndarray().reshape(-1))
    except (av.FFmpegError, ValueError, OverflowError) as exc:
        raise InvalidSample() from exc
    if count < RATE:
        raise InvalidSample()
    return np.concatenate(chunks)


def prepare_music(pcm):
    """Preserve musical transients and harmonics without a speech detector."""
    import numpy as np
    samples = pcm.astype(np.float32)
    samples -= samples.mean()
    # Look for sustained sound, including quiet recordings. A single loud
    # click, silence or a DC offset shouldn't trigger an identification.
    block = RATE // 10
    levels = samples[:len(samples)//block*block].reshape(-1, block).std(axis=1)
    audible = np.flatnonzero(levels >= max(2, np.percentile(levels, 90)*.01))
    if len(audible) < 10:
        return None
    start = max(0, (audible[0]-2)*block)
    end = min(len(samples), (audible[-1]+3)*block)
    if end-start >= 3*RATE:
        samples = samples[start:end]

    # Estimate persistent background sound per frequency band. Soft
    # attenuation keeps drum hits, sustained notes and vocals together.
    size, hop = 1024, 512
    window = np.sqrt(np.hanning(size+1)[:-1]).astype(np.float32)
    padded = np.pad(samples, (hop, size))
    frames = np.lib.stride_tricks.sliding_window_view(padded, size)[::hop]
    spectrum = np.fft.rfft(frames * window)
    power = np.abs(spectrum)
    floor = np.percentile(power, 15, axis=0)
    spectrum *= np.clip(1 - .65*floor/(power+1e-6), .38, 1)
    spectrum[:, :3] *= .1  # Sub-bass rumble below 47 Hz.
    clean = np.zeros_like(padded)
    for i, frame in enumerate(np.fft.irfft(spectrum)):
        clean[i*hop:i*hop+size] += frame * window
    clean = clean[hop:hop+len(samples)]
    gain = min(512, 28000 / max(1, np.max(np.abs(clean))))
    return np.rint(clean * gain).astype("<i2")


def transcribe(pcm):
    from faster_whisper import WhisperModel
    model = WhisperModel(str(CACHE / "whisper-tiny"), device="cpu", compute_type="int8",
                         cpu_threads=2, local_files_only=True)
    segments, _ = model.transcribe(pcm.astype("float32") / 32768, beam_size=3,
                                   vad_filter=True, condition_on_previous_text=False)
    return " ".join(s.text.strip() for s in segments if
                    s.no_speech_prob < .45 and s.avg_logprob > -.85 and s.compression_ratio < 2)[:200]


def run(mode, language, data):
    if mode == "image":
        return json.dumps(read_image(data, language)).encode()
    if mode == "artwork":
        return json.dumps(compare_covers(data)).encode()
    pcm = audio(data)
    if mode == "speech":
        if max(abs(int(pcm.min())), abs(int(pcm.max()))) < 80:
            return b""
        return json.dumps({"phrase": transcribe(pcm)}).encode()
    if mode != "music" or len(pcm) < 3 * RATE:
        raise InvalidSample()
    pcm = prepare_music(pcm)
    if pcm is None:
        return b""
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as output:
        output.setparams((1, 2, RATE, 0, "NONE", ""))
        output.writeframes(pcm.tobytes())
    return buffer.getvalue()


if __name__ == "__main__":
    result = sys.stdout.buffer
    sys.stdout = sys.stderr
    try:
        result.write(run(sys.argv[1], sys.argv[2], sys.stdin.buffer.read()))
    except InvalidSample:
        sys.exit(2)
