"""Install model files, or verify the local scanner offline before starting."""
from hashlib import file_digest, sha256
from importlib.util import find_spec
import sys
import json
from concurrent.futures import ThreadPoolExecutor
from http.client import IncompleteRead
from pathlib import Path
from time import sleep
from urllib.error import HTTPError, URLError
from urllib.request import urlopen

directory = Path(__file__).resolve().parent.parent / ".moderation-cache/whisper-tiny"
check = "--check" in sys.argv
if check:
    modules = ("av", "cv2", "nudenet", "rapidocr_onnxruntime", "faster_whisper", "tesserocr", "yt_dlp")
    if sys.version_info[:2] != (3, 12) or not all(find_spec(module) for module in modules):
        sys.exit(1)
else:
    directory.mkdir(parents=True, exist_ok=True)

revision = "d90ca5fe260221311c53c58e660288d3deb8d356"
whisper = {
    "config.json": "a73a28cdfe1c43ccc7202fa333d1f89c202477271407ae9a7f19afa52039cac8",
    "model.bin": "dcb76c6586fc06cbdac6dd21f14cfd129cc4cdd9dce19bf4ffa62e59cbe6e6d1",
    "tokenizer.json": "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab",
    "vocabulary.txt": "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913",
}


def install(target, digest, url):
    if target.is_file():
        with target.open("rb") as file:
            if file_digest(file, "sha256").hexdigest() == digest:
                return
    if check:
        sys.exit(1)
    target.parent.mkdir(parents=True, exist_ok=True)
    pending = target.with_suffix(".part")
    # Retry only the affected download. Never publish an unverified file.
    for attempt in range(3):
        try:
            checksum = sha256()
            with urlopen(url, timeout=180) as response, pending.open("wb") as file:
                while chunk := response.read(1024 * 1024):
                    file.write(chunk)
                    checksum.update(chunk)
            if checksum.hexdigest() != digest:
                raise RuntimeError(f"Model integrity check failed for {target.name}")
            pending.replace(target)
            return
        except (URLError, TimeoutError, ConnectionError, IncompleteRead) as error:
            status = error.code if isinstance(error, HTTPError) else None
            if attempt == 2 or status not in (None, 408, 429, 500, 502, 503, 504):
                raise RuntimeError(f"Failed to download {target.name}") from error
            reason = f"HTTP {status}" if status else type(error).__name__
            print(f"[moderation] Retrying {target.name} after {reason}", file=sys.stderr)
        finally:
            pending.unlink(missing_ok=True)
        sleep(2 ** attempt)

for filename, digest in whisper.items():
    install(directory / filename, digest,
            f"https://huggingface.co/Systran/faster-whisper-tiny/resolve/{revision}/{filename}")

install(directory.parent / "yamnet.onnx",
        "1510041dce24a2e9e84ec546807ac408ae496da6d1ed41bc3ccba649623f8e19",
        "https://huggingface.co/zeropointnine/yamnet-onnx/resolve/ac2ca3bd45d12ec1f19f1144205ea529b4e9dedf/yamnet.onnx")

# The fast integer models are installed once. Image searches load only
# the chosen script plus English, with no network access in the worker.
manifest = Path(__file__).resolve().parents[1] / "music-search/languages.json"
ocr_revision = "87416418657359cb625c412a48b6e1d6d41c29bd"


def install_language(entry):
    language, digest = entry
    filename = language + ".traineddata"
    install(directory.parent / "search-ocr" / filename, digest,
            f"https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/{ocr_revision}/{filename}")


with ThreadPoolExecutor(max_workers=3) as pool:
    models = json.loads(manifest.read_text())
    # OSD detects the writing system. It isn't a selectable OCR language.
    models["osd"] = "9cf5d576fcc47564f11265841e5ca839001e7e6f38ff7f7aacf46d15a96b00ff"
    list(pool.map(install_language, models.items()))
