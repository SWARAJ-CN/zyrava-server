"""Offline tests for YouTube music selection."""
import base64
import importlib.util
import io
from pathlib import Path
import unittest
import wave
import numpy as np

spec = importlib.util.spec_from_file_location("youtube", Path(__file__).with_name("youtube.py"))
youtube = importlib.util.module_from_spec(spec)
spec.loader.exec_module(youtube)


class MusicWindows(unittest.TestCase):
    def test_silence_is_not_music(self):
        samples = np.zeros(10 * youtube.RATE, dtype=np.int16)
        self.assertEqual(list(youtube.windows(samples, youtube.music_scores(samples))), [])

    def test_skip_intro_and_separate_sections(self):
        samples = np.arange(80 * youtube.RATE)
        scores = np.zeros(165)
        scores[30:58] = .91
        scores[104:132] = .98
        clips = [data for _, data in youtube.windows(samples, scores)]
        self.assertEqual(len(clips), 2)
        self.assertGreater(min(c[0] for c in clips), 12 * youtube.RATE)
        self.assertGreater(abs(clips[0][0] - clips[1][0]), 12 * youtube.RATE)
        self.assertEqual(len(clips[0]), 12 * youtube.RATE)

    def test_short_video_uses_one_excerpt(self):
        samples = np.zeros(8 * youtube.RATE, dtype=np.int16)
        (_, clip), = youtube.windows(samples, np.ones(16))
        with wave.open(io.BytesIO(base64.b64decode(youtube.wav(clip)))) as wav:
            self.assertEqual(wav.getnchannels(), 1)
            self.assertEqual(wav.getframerate(), 16000)
            self.assertEqual(wav.getnframes(), 8 * youtube.RATE)

    def test_restrict_transport_and_origin(self):
        valid = dict(vcodec="none", ext="webm", url="https://r1.googlevideo.com/videoplayback?key=x")
        self.assertTrue(youtube.audio_format(valid))
        for extra in (dict(has_drm=True), dict(vcodec="av1"), dict(ext="html"),
                      dict(url="http://r1.googlevideo.com/videoplayback"),
                      dict(url="https://r1.googlevideo.com.other.com/videoplayback"),
                      dict(url="https://user@r1.googlevideo.com/videoplayback"),
                      dict(url="https://r1.googlevideo.com:5000/videoplayback"),
                      dict(url="file:///etc/hosts")):
            self.assertFalse(youtube.audio_format({**valid, **extra}))


if __name__ == "__main__":
    unittest.main()
