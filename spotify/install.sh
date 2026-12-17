#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
python=.spotify-venv/bin/python
if [ ! -x "$python" ]; then
  if [ -x .moderation-venv/bin/python ]; then
    .moderation-venv/bin/python -m venv .spotify-venv
  else
    python3 -m venv .spotify-venv
  fi
fi
"$python" -m pip install --disable-pip-version-check --only-binary=:all: playwright==1.66.0
if [ -z "${SPOTIFY_CHROMIUM:-}" ] && ! command -v chromium >/dev/null && ! command -v google-chrome >/dev/null; then
  PLAYWRIGHT_BROWSERS_PATH=0 "$python" -m playwright install --only-shell chromium
fi
