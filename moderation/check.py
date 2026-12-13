"""Offline smoke check using generated examples, without reading any chat data."""
import subprocess
import tempfile
import wave
from pathlib import Path

import av
import cv2
import numpy as np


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
    for _ in range(16):
        video.write(image)
    video.release()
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
