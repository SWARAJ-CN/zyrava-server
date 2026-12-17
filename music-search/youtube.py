"""Pick music-rich excerpts from a bounded prefix of a public YouTube video."""
import base64
import io
import json
from pathlib import Path
import re
import sys
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, Request
import wave

import av
import numpy as np
import onnxruntime as ort
from yt_dlp import YoutubeDL
from yt_dlp.utils import DownloadError

MODEL = Path(__file__).resolve().parents[1] / ".moderation-cache/yamnet.onnx"
RATE = 16000
LIMIT = 1536 * 1024
SECONDS = 96
# AudioSet labels in the pinned YAMNet model.
SPEECH, SINGING, MUSIC = 0, 24, 132


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def audio_format(item):
    if item.get("vcodec") != "none" or item.get("ext") not in ("webm", "m4a") or item.get("has_drm"):
        return False
    url = urlsplit(item.get("url") or "")
    return (url.scheme == "https" and url.hostname and url.hostname.endswith(".googlevideo.com")
            and not url.username and not url.password and url.port in (None, 443)
            and url.path == "/videoplayback" and not item.get("fragments"))


def fetch_sample(video_id):
    with YoutubeDL({
        "quiet": True, "no_warnings": True, "cachedir": False, "noplaylist": True,
        "skip_download": True, "socket_timeout": 5, "retries": 0, "extractor_retries": 0,
    }) as client:
        info = client.extract_info("https://www.youtube.com/watch?v=" + video_id,
                                   ie_key="Youtube", download=False, process=False)
    if not info or info.get("id") != video_id or info.get("is_live"):
        raise ValueError("No public recording")
    formats = [item for item in info.get("formats", []) if audio_format(item)]
    # Prefer the original audio track over a dubbed or descriptive audio stream.
    formats.sort(key=lambda item: (item.get("language_preference") or 0, item["ext"] == "webm",
                                   item.get("abr") or 0), reverse=True)
    if not formats:
        raise ValueError("No audio stream")
    opener = build_opener(NoRedirect)
    attempts = formats[:2]
    for index, item in enumerate(attempts):
        request = Request(item["url"], headers={"Range": f"bytes=0-{LIMIT - 1}"})
        try:
            with opener.open(request, timeout=5) as response:
                raw = response.read(LIMIT)
            samples = decode(raw, item["ext"])
            if samples.size >= 5 * RATE:
                return (info.get("title") or "")[:300], samples
        except (OSError, av.FFmpegError):
            if index + 1 == len(attempts):
                raise
    raise ValueError("Too little audio")


def decode(raw, ext):
    resampler = av.AudioResampler(format="s16", layout="mono", rate=RATE)
    parts = []
    size = 0
    # Force a media demuxer and forbid external I/O when decoding in memory.
    with av.open(io.BytesIO(raw), format="webm" if ext == "webm" else "mov",
                 options={"protocol_whitelist": ""}) as source:
        try:
            for packet in source.decode(audio=0):
                for frame in resampler.resample(packet):
                    parts.append(frame.to_ndarray().ravel())
                    size += frame.samples
                if size >= SECONDS * RATE:
                    break
        except av.FFmpegError:
            # A bounded range can end partway through a packet.
            if size < RATE * 5:
                raise
    return np.concatenate(parts)[:SECONDS * RATE] if parts else np.empty(0, dtype=np.int16)


def music_scores(samples):
    options = ort.SessionOptions()
    options.inter_op_num_threads = 1
    options.intra_op_num_threads = 2
    options.enable_cpu_mem_arena = False
    model = ort.InferenceSession(str(MODEL), sess_options=options, providers=["CPUExecutionProvider"])
    # Score in small batches. Each prediction covers 0.96 s with a 0.48 s hop.
    hop = 7680
    scores = []
    for start in range(0, samples.size - hop, 24 * hop):
        audio = samples[start:start + 25 * hop].astype(np.float32) / 32768
        labels, = model.run(["output_0"], {"waveform": audio})
        music = np.maximum(labels[:, MUSIC], labels[:, SINGING])
        scores.extend(music * (1 - 0.6 * labels[:, SPEECH]))
    return np.array(scores)


def windows(samples, scores):
    hop = 7680
    width = min(12 * RATE, samples.size)
    count = min(len(scores), max(1, width // hop - 1))
    # Prefer sustained music, then another section well away
    # from it. Never count overlapping fingerprints as independent evidence.
    weights = np.ones(count) / count
    average = np.convolve(scores, weights, mode="valid")
    coverage = np.convolve(scores >= 0.12, weights, mode="valid")
    starts = np.arange(len(average)) * hop
    valid = (starts + width <= samples.size) & (average >= 0.12) & (coverage >= 0.4)
    for _ in range(3):
        if not valid.any():
            break
        best = np.argmax(np.where(valid, average, -1))
        start = starts[best]
        yield start / RATE, samples[start:start + width]
        distance = np.abs(starts - start)
        valid &= distance >= width
        average *= 0.8 + 0.2 * np.minimum(distance / (RATE * 36), 1)


def wav(samples):
    data = io.BytesIO()
    with wave.open(data, "wb") as file:
        file.setparams((1, 2, RATE, 0, "NONE", ""))
        file.writeframes(samples.astype("<i2", copy=False).tobytes())
    return base64.b64encode(data.getvalue()).decode("ascii")


def main():
    raw = sys.stdin.buffer.read(12)
    if not re.fullmatch(rb"[a-zA-Z0-9_-]{11}", raw):
        sys.exit(2)
    try:
        title, samples = fetch_sample(raw.decode("ascii"))
    except HTTPError as error:
        if error.code in (401, 403, 404, 410, 451):
            sys.exit(2)
        raise
    except (ValueError, DownloadError):
        sys.exit(2)
    clips = [{"start": start, "wav": wav(part)} for start, part in windows(samples, music_scores(samples))]
    if clips:
        print(json.dumps({"videoTitle": title, "clips": clips}))


if __name__ == "__main__":
    main()
