#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
venv=.moderation-venv
python="$venv/bin/python"
uv_bin=

# Render puts an executable shim named uv on PATH even when uv isn't installed.
# Prefer the Python pinned in .python-version. Check the interpreter itself,
# since a Node service can also have a different system Python on PATH.
is_python312() {
  "$1" -I -c 'import sys; sys.exit(sys.version_info[:2] != (3, 12))' >/dev/null 2>&1
}

if ! is_python312 "$python"; then
  if is_python312 python3; then
    python3 -I -m venv "$venv"
  elif is_python312 python3.12; then
    python3.12 -I -m venv "$venv"
  else
    # Hosts without 3.12 can bootstrap a private interpreter. Never invoke
    # Render's uv wrapper or rely on the build user's home at runtime.
    uv_bin="$PWD/.moderation-cache/tools/bin/uv"
    if [ "${RENDER:-}" = true ]; then
      # Render's Node image can limit uv to system interpreters and forbid
      # downloads. Scope the override to this private scanner installation.
      echo "[moderation] Preparing private Python 3.12 with uv."
      unset UV_SYSTEM_PYTHON UV_NO_MANAGED_PYTHON
      export UV_PYTHON_PREFERENCE=only-managed UV_PYTHON_DOWNLOADS=automatic
      export UV_PYTHON_INSTALL_DIR="$PWD/.moderation-cache/python"
    elif uv --version >/dev/null 2>&1; then
      uv_bin=uv
    fi
    if ! "$uv_bin" --version >/dev/null 2>&1; then
      python3 -m pip install --disable-pip-version-check --no-deps --only-binary=:all: \
        --upgrade --target .moderation-cache/tools uv==0.13.15
    fi
    "$uv_bin" venv --python 3.12 "$venv"
  fi
fi

# RapidOCR and NudeNet declare different OpenCV distributions. Install only
# the headless build so there is one cv2 module and no desktop dependencies.
if [ -n "$uv_bin" ]; then
  "$uv_bin" pip install --python "$python" --no-deps --only-binary=:all: -r moderation/requirements.txt
else
  "$python" -I -m pip --version >/dev/null 2>&1 || "$python" -I -m ensurepip
  "$python" -I -m pip install --disable-pip-version-check --no-deps --only-binary=:all: -r moderation/requirements.txt
fi
"$python" -I moderation/setup.py
"$python" -I -c 'import av, cv2, nudenet, rapidocr_onnxruntime, faster_whisper'
