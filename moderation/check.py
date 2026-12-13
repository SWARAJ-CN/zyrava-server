"""Offline smoke check using generated examples, without reading any chat data."""
import importlib.util
import subprocess
import tempfile
import wave
from pathlib import Path
from unittest.mock import Mock

import av
import cv2
import numpy as np


def check_visual_policy(directory, image):
    # Python runs in isolated mode. Load this worker by path and feed it
    # detector results so the test suite needs no sensitive fixtures.
    spec = importlib.util.spec_from_file_location("worker", Path(__file__).with_name("worker.py"))
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    worker.visual = Mock()
    worker.ocr = Mock(return_value=([], None))
    worker.qr = Mock()
    worker.qr.detectAndDecodeMulti.return_value = (False, (), None, None)

    def hit(label, score):
        return {"class": label, "score": score, "box": [620, 364, 20, 20]}

    for label in ("MALE_BREAST_EXPOSED", "FEMALE_BREAST_EXPOSED",
                  "MALE_GENITALIA_EXPOSED", "FEMALE_GENITALIA_EXPOSED",
                  "ANUS_EXPOSED", "BUTTOCKS_EXPOSED"):
        worker.visual.detect.return_value = [hit(label, 0.90)]
        assert worker.scan(directory / "music.png", "image")["explicit"], label
        worker.visual.detect.return_value = [hit(label, 0.30)]
        assert not worker.check_exposure(image, worker.visual, full=True), label

    worker.visual.detect.return_value = [hit(label, 0.99) for label in (
        "FACE_MALE", "FACE_FEMALE", "BELLY_EXPOSED", "ARMPITS_EXPOSED",
        "FEMALE_BREAST_COVERED", "FEMALE_GENITALIA_COVERED", "BUTTOCKS_COVERED",
    )]
    assert not worker.scan(directory / "music.png", "image")["explicit"]

    # A weak detection on an intermediate video frame can be confirmed
    # by a bounded close-up even at the bottom-right edge of the frame.
    worker.visual.detect.side_effect = [
        [hit("MALE_GENITALIA_EXPOSED", 0.35)], [hit("MALE_GENITALIA_EXPOSED", 0.65)],
    ]
    assert worker.check_exposure(image, worker.visual, full=False)
    crop = worker.visual.detect.call_args.args[0]
    assert crop.size and np.shares_memory(crop, image[-1:, -1:])

    # A subject too small to register in the original can first appear
    # in the central crop. A weak hint alone must never be enough.
    weak = hit("MALE_BREAST_EXPOSED", 0.35)
    for score, expected in [(0.35, False), (0.70, True)]:
        worker.visual.detect.side_effect = [[], [weak], [hit("MALE_BREAST_EXPOSED", score)]]
        assert worker.check_exposure(image, worker.visual, full=True) == expected

    # Only the second half of the generated clip is dark. A detection
    # there must stop delivery even though the first frame was allowed.
    worker.visual.detect.side_effect = lambda frame: (
        [hit("MALE_BREAST_EXPOSED", 0.65)] if frame.mean() < 10 else [])
    assert worker.scan(directory / "music.mp4", "video")["explicit"]
    print("Visual policy checks passed for exposed and covered areas, close-ups and later video frames.")


with tempfile.TemporaryDirectory() as folder:
    directory = Path(folder)
    image = np.full((384, 640, 3), 255, dtype=np.uint8)
    cv2.putText(image, "Music is life", (22, 140), cv2.FONT_HERSHEY_SIMPLEX, 1.4, (0, 0, 0), 3)
    assert cv2.imwrite(str(directory / "music.png"), image)
    # Chat downloads arrive without a file extension. Exercise a tall JPEG
    # in that exact form, in addition to the PNG text fixture.
    portrait = np.full((1600, 900, 3), (112, 88, 70), dtype=np.uint8)
    ok, jpeg = cv2.imencode(".jpg", portrait)
    assert ok
    (directory / "media").write_bytes(jpeg.tobytes())
    video = cv2.VideoWriter(str(directory / "music.mp4"), cv2.VideoWriter_fourcc(*"mp4v"), 8, (640, 384))
    for index in range(16):
        video.write(image if index < 8 else np.zeros_like(image))
    video.release()
    check_visual_policy(directory, image)
    with wave.open(str(directory / "silence.wav"), "wb") as audio:
        audio.setparams((1, 2, 16000, 32000, "NONE", "uncompressed"))
        audio.writeframes(bytes(64000))
    # Include a video with sound so both passes of the Node bridge run.
    with av.open(str(directory / "clip.mkv"), "w") as output:
        frames = output.add_stream("mpeg4", rate=8)
        frames.cctx.width, frames.cctx.height = 640, 384
        sound = output.add_stream("pcm_s16le", rate=16000)
        sound.cctx.layout = "mono"
        for _ in range(8):
            for packet in frames.encode(av.VideoFrame.from_ndarray(image, format="bgr24")):
                output.mux(packet)
            silence = av.AudioFrame.from_ndarray(np.zeros((1, 2000), dtype=np.int16), format="s16", layout="mono")
            silence.sample_rate = 16000
            for packet in sound.encode(silence):
                output.mux(packet)
        for stream in (frames, sound):
            for packet in stream.encode():
                output.mux(packet)
    subprocess.run(["node", str(Path(__file__).with_name("check.js")), str(directory)], check=True, timeout=180)
