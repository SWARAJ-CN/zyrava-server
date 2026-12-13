"""Private stdin/stdout worker. Only the parent process receives extracted text."""
import json
from pathlib import Path
import sys
import warnings

if __name__ == "__main__":
    warnings.simplefilter("ignore")
    output = sys.stdout
    sys.stdout = sys.stderr

import av
import numpy as np

root = Path(__file__).resolve().parent.parent
visual = ocr = speech = qr = None

# An exposed chest can receive either label, including on the same person
# at different scales. Apply the same rule without inferring gender from faces.
exposure_thresholds = {
    "MALE_BREAST_EXPOSED": 0.60,
    "FEMALE_BREAST_EXPOSED": 0.60,
    "MALE_GENITALIA_EXPOSED": 0.60,
    "FEMALE_GENITALIA_EXPOSED": 0.60,
    "ANUS_EXPOSED": 0.75,
    "BUTTOCKS_EXPOSED": 0.75,
}


def has_exposure(detections):
    return any(hit["class"] in exposure_thresholds and
               hit["score"] >= exposure_thresholds[hit["class"]] for hit in detections)


def exposure_crop(image, candidate, torso):
    # NudeNet fits a whole frame into 320px. Keep a small detection in
    # view when zooming in, including at the edges of a portrait or clip.
    height, width = image.shape[:2]
    if candidate:
        x, y, w, h = candidate["box"]
        cx, cy = x + w / 2, y + h / 2
        side = 4 * max(w, h)
    elif torso:
        # A visible midriff helps locate the chest above it. It is never
        # itself grounds for rejection.
        x, y, w, h = torso["box"]
        cx, cy = x + w / 2, y - h / 2
        side = 2 * max(w, h)
    else:
        cx, cy = width / 2, height / 2
        side = max(320, min(width, height) // 2)

    side = min(width, height, max(160, side))
    left = max(0, min(width - side, round(cx - side / 2)))
    top = max(0, min(height - side, round(cy - side / 2)))
    return image[top:top + side, left:left + side]


def check_exposure(image, detector, full):
    hits = detector.detect(image)
    if has_exposure(hits):
        return True

    candidate = max((hit for hit in hits if hit["class"] in exposure_thresholds),
                    key=lambda hit: hit["score"], default=None)
    if not full and not candidate:
        return False
    torso = max((hit for hit in hits if hit["class"] == "BELLY_EXPOSED" and hit["score"] >= .60),
                key=lambda hit: hit["score"], default=None)
    crop = exposure_crop(image, candidate, torso)
    focused = detector.detect(crop) if crop.shape != image.shape else []
    if has_exposure(focused):
        return True

    # Only retry ambiguous full samples. Mirroring preserves context for
    # a localized subject. A hint seen only in the center crop gets a
    # closer view at the original aspect ratio. Each pass must independently
    # meet the policy threshold.
    if not full:
        return False
    if candidate or torso:
        return has_exposure(detector.detect(image[:, ::-1]))
    if any(hit["class"] in exposure_thresholds for hit in focused):
        height, width = image.shape[:2]
        center = image[height // 4:3 * height // 4, width // 4:3 * width // 4]
        if center.size and center.shape != crop.shape:
            return has_exposure(detector.detect(center))
    return False


def inspect_frame(image, full, record):
    global visual, ocr, qr
    import cv2
    if visual is None:
        cv2.setNumThreads(1)
        from nudenet import NudeDetector
        visual = NudeDetector()
    if check_exposure(image, visual, full):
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
        audio_duration = 0.0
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
                # Count decoded playback time once, before the speech
                # recognizer introduces overlapping transcription windows.
                audio_duration += frame.samples / frame.sample_rate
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
    result = {"ok": True, "explicit": False, "text": found, "hasAudio": audio is not None}
    if kind == "audio":
        result["audioDuration"] = round(audio_duration, 6)
    return result


if __name__ == "__main__":
    try:
        item = json.load(sys.stdin)
        answer = scan(item["file"], item["kind"])
        answer["kind"] = item["kind"]
    except Exception:
        answer = {"ok": False}
    print(json.dumps(answer), file=output, flush=True)
