"""Run once at build time in the moderation virtual environment."""
from hashlib import sha256
from pathlib import Path
from urllib.request import urlopen

directory = Path(__file__).resolve().parent.parent / ".moderation-cache/whisper-tiny"
directory.mkdir(parents=True, exist_ok=True)
revision = "d90ca5fe260221311c53c58e660288d3deb8d356"
for filename, digest in {
    "config.json": "a73a28cdfe1c43ccc7202fa333d1f89c202477271407ae9a7f19afa52039cac8",
    "model.bin": "dcb76c6586fc06cbdac6dd21f14cfd129cc4cdd9dce19bf4ffa62e59cbe6e6d1",
    "tokenizer.json": "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab",
    "vocabulary.txt": "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913",
}.items():
    target = directory / filename
    if target.is_file() and sha256(target.read_bytes()).hexdigest() == digest:
        continue
    url = f"https://huggingface.co/Systran/faster-whisper-tiny/resolve/{revision}/{filename}"
    pending = target.with_suffix(".part")
    checksum = sha256()
    with urlopen(url, timeout=180) as response, pending.open("wb") as file:
        while chunk := response.read(1024 * 1024):
            file.write(chunk)
            checksum.update(chunk)
    if checksum.hexdigest() != digest:
        pending.unlink()
        raise RuntimeError("Speech model integrity check failed")
    pending.replace(target)
