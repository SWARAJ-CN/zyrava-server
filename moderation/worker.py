"""Private stdin/stdout worker. Only the parent process receives extracted text."""
import json
from pathlib import Path
import sys
import warnings

warnings.simplefilter("ignore")
output = sys.stdout
sys.stdout = sys.stderr
import av
import numpy as np

root = Path(__file__).resolve().parent.parent
visual = ocr = speech = qr = None
explicit_labels = {"FEMALE_GENITALIA_EXPOSED", "MALE_GENITALIA_EXPOSED", "ANUS_EXPOSED",
                   "FEMALE_BREAST_EXPOSED", "BUTTOCKS_EXPOSED"}


def inspect_frame(image, full, record):
    global visual, ocr, qr
    import cv2
    if visual is None:
        cv2.setNumThreads(1)
        from nudenet import NudeDetector
        visual = NudeDetector()
    if any(hit["class"] in explicit_labels and hit["score"] >= .75 for hit in visual.detect(image)):
        return True
    if full:
        if ocr is None:
            from rapidocr_onnxruntime import RapidOCR
            # The default detector enlarges the shortest side to 736px.
            # For tall phone photos that can allocate several large tensors.
            ocr = RapidOCR(intra_op_num_threads=1, inter_op_num_threads=1, det_limit_type="max")
            qr = cv2.QRCodeDetector()
        lines, _ = ocr(image)
        if lines:
            record("ocr", " ".join(line[1] for line in lines if line[2] >= .75))
        ok, values, _, _ = qr.detectAndDecodeMulti(image)
        if ok:
            for value in values:
                record("qr", value)
    return False


def transcribe(samples, record):
    global speech
    if speech is None:
        from faster_whisper import WhisperModel
        speech = WhisperModel(str(root / ".moderation-cache/whisper-tiny"), device="cpu",
                              compute_type="int8", cpu_threads=2, local_files_only=True)
    segments, _ = speech.transcribe(samples, beam_size=1, vad_filter=True,
                                    condition_on_previous_text=False)
    record("speech", " ".join(segment.text.strip() for segment in segments
                             if segment.no_speech_prob < .6 and segment.avg_logprob > -1.0))


def scan(file, kind):
    found = []
    seen = set()
    characters = 0

    def record(signal, text):
        nonlocal characters
        text = text.strip()
        if not text or (signal, text) in seen:
            return
        characters += len(text)
        if characters > 100000:
            raise ValueError()
        seen.add((signal, text))
        for pos in range(0, len(text), 3500):
            found.append({"signal": signal, "text": text[pos:pos + 4000]})

    # Only accept the server-rendered bytes on a file object. The decoder
    # cannot open external network resources from a playlist.
    with open(file, "rb") as data, av.open(data, options={"protocol_whitelist": "pipe"}) as media:
        video = media.streams.video[0] if media.streams.video else None
        audio = media.streams.audio[0] if media.streams.audio else None
        # Node runs a separate speech pass for clips with sound. Each pass
        # opens the same private file and must decode its requested stream.
        speech_pass = kind in ("audio", "soundtrack")
        stream = audio if speech_pass else video
        if stream is None or (kind == "audio" and video is not None):
            raise ValueError()
        stream.thread_count = 2
        resampler = av.AudioResampler(format="flt", layout="mono", rate=16000)
        frames = 0
        next_visual = next_text = 0
        samples = []
        count = 0
        heard = False
        for frame in media.decode(stream):
            if isinstance(frame, av.VideoFrame):
                if frame.width * frame.height > 24000000:
                    raise ValueError()
                stamp = float(frame.time) - float(video.start_time or 0) * float(video.time_base) if frame.time is not None else frames / 30
                frames += 1
                if frames != 1 and stamp < next_visual:
                    continue
                ratio = min(1, 960 / max(frame.width, frame.height))
                image = frame.reformat(width=max(1, int(frame.width * ratio)),
                                       height=max(1, int(frame.height * ratio)), format="bgr24").to_ndarray()
                full = frames == 1 or stamp >= next_text
                if inspect_frame(image, full, record):
                    return {"ok": True, "explicit": True, "text": [], "hasAudio": audio is not None}
                next_visual = stamp + (.25 if kind == "image" else 1)
                if full:
                    next_text = stamp + 3
            elif isinstance(frame, av.AudioFrame):
                for chunk in resampler.resample(frame):
                    heard = True
                    samples.append(chunk.to_ndarray().ravel())
                    count += chunk.samples
                    if count >= 16000 * 28:
                        chunk_audio = np.concatenate(samples)
                        transcribe(chunk_audio, record)
                        samples = [chunk_audio[-32000:]]
                        count = 32000
        if (not speech_pass and not frames) or (speech_pass and not heard):
            raise ValueError()
        if samples:
            transcribe(np.concatenate(samples), record)
    return {"ok": True, "explicit": False, "text": found, "hasAudio": audio is not None}


if __name__ == "__main__":
    try:
        item = json.load(sys.stdin)
        answer = scan(item["file"], item["kind"])
        answer["kind"] = item["kind"]
    except Exception:
        answer = {"ok": False}
    print(json.dumps(answer), file=output, flush=True)
