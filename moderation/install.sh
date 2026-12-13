#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
# RapidOCR and NudeNet declare different OpenCV distributions. Install only
# the headless build so there is one cv2 module and no desktop dependencies.
venv=.moderation-venv
# A clean Node build has no git-ignored scanner. Keep managed Python inside
# the app so the interpreter is available after the build cache is removed.
if [ "${RENDER:-}" = true ]; then
  export UV_PYTHON_INSTALL_DIR="$PWD/.moderation-cache/python"
fi
# Reuse a locally bootstrapped uv when an existing build command also
# invokes moderation:setup after npm ci.
export PATH="$PWD/.moderation-cache/tools/bin:$PATH"
if [ ! -x "$venv/bin/python" ] && ! command -v uv >/dev/null 2>&1 && ! command -v python3.12 >/dev/null 2>&1; then
  python3 -m pip install --disable-pip-version-check --no-deps --only-binary=:all: \
    --target .moderation-cache/tools uv==0.13.15
fi
if command -v uv >/dev/null 2>&1; then
  test -x "$venv/bin/python" || uv venv --python 3.12 "$venv"
  uv pip install --python "$venv/bin/python" --no-deps -r moderation/requirements.txt
else
  test -x "$venv/bin/python" || python3.12 -m venv "$venv"
  "$venv/bin/python" -m pip --version >/dev/null 2>&1 || "$venv/bin/python" -m ensurepip
  "$venv/bin/python" -m pip install --disable-pip-version-check --no-deps -r moderation/requirements.txt
fi
"$venv/bin/python" moderation/setup.py
"$venv/bin/python" -I -c 'import av, cv2, nudenet, rapidocr_onnxruntime, faster_whisper'
