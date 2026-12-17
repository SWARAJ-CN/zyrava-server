"""Read the numbered rows of one public Spotify playlist or album in a fresh browser."""
import json
import os
import re
import shutil
import sys
import time
from urllib.parse import urlsplit

from playwright.sync_api import Error, sync_playwright

GRIDS = {
    "playlist": '[data-testid="playlist-tracklist"]',
    "album": 'main [data-testid="track-list"]',
}
# Only use the rendered playlist grid. Other lists on the page may contain
# recommendations, and Spotify reuses row elements while scrolling.
READ_GRID = r"""
grid => {
  const total = Number(grid.getAttribute('aria-rowcount')) - 1;
  const rows = [];
  for (const row of grid.querySelectorAll('[role=row][aria-rowindex]')) {
    const cell = row.querySelector('[data-testid="tracklist-row"] [aria-colindex="2"]');
    if (!cell) continue;
    const link = cell.querySelector('a[href*="/track/"], a[href*="/episode/"]');
    const item = link?.pathname.match(/\/(track|episode)\/([a-zA-Z0-9]{22})$/);
    const title = (link || cell.querySelector('[dir=auto]'))?.textContent.trim();
    if (!title) continue;
    const artists = Array.from(cell.querySelectorAll('a[href*="/artist/"], a[href*="/show/"]'),
      a => a.textContent.trim()).filter(Boolean);
    const duration = row.innerText.trim().match(/(?:^|\s)(\d+):(\d{2})$/);
    const image = cell.querySelector('img')?.src;
    rows.push({
      position: Number(row.getAttribute('aria-rowindex')) - 2,
      uri: item ? 'spotify:' + item[1] + ':' + item[2] : '',
      title: title.slice(0, 300), artist: artists.join(', ').slice(0, 300),
      ...(image?.startsWith('https://') && image.length <= 500 ? {image} : {}),
      duration: duration ? Number(duration[1]) * 60 + Number(duration[2]) : 0,
    });
  }
  return {total, rows};
}
"""


def public_resource(route):
    request = route.request
    url = urlsplit(request.url)
    host = url.hostname or ""
    allowed = any(host == domain or host.endswith("." + domain)
                  for domain in ("spotify.com", "scdn.co", "spotifycdn.com", "spotifycdn.net"))
    # Spotify removes failed images from its grid. Keep their source URLs
    # visible for the reader without downloading the cover files here.
    if url.scheme == "https" and allowed and request.resource_type == "image":
        route.fulfill(content_type="image/svg+xml",
                      body='<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')
    elif url.scheme == "https" and allowed and request.resource_type not in ("font", "media"):
        route.continue_()
    else:
        route.abort()


def collect(page, playlist_id, kind):
    url = f"https://open.spotify.com/{kind}/{playlist_id}"
    response = page.goto(url, wait_until="domcontentloaded", timeout=12000)
    if not response or not response.ok:
        return None
    grid = page.locator(GRIDS[kind]).first
    grid.locator('[data-testid="tracklist-row"]').first.wait_for(state="attached", timeout=12000)
    meta = page.evaluate("""kind => {
      const value = key => document.querySelector('meta[property="og:' + key + '"]')?.content || '';
      const heading = document.querySelector('main h1')?.textContent.trim();
      const credit = kind === 'album' ? 'main a[href*="/artist/"]' : 'main a[href*="/user/"]';
      return {title: heading || value('title'), image: value('image'),
              owner: document.querySelector(credit)?.textContent || ''};
    }""", kind)
    rows = {}
    total = None
    next_position = 0
    deadline = time.monotonic() + 16
    while time.monotonic() < deadline:
        if page.url.split("?", 1)[0].rstrip("/") != url:
            return None
        batch = grid.evaluate(READ_GRID)
        if total is None:
            total = batch["total"]
        if not total or not 0 < total <= 10000 or batch["total"] != total:
            return None
        for row in batch["rows"]:
            position = row.pop("position")
            if not 0 <= position < total or (position in rows and rows[position]["uri"] != row["uri"]):
                return None
            rows[position] = row
        while next_position in rows:
            next_position += 1
        if next_position == total:
            return dict(meta, id=playlist_id, total=total, tracks=[rows[i] for i in range(total)])
        # Move the last contiguous row to the centre and wait for Spotify's
        # virtual list to load its neighbour. Never fill a gap by guessing.
        if next_position:
            anchor = grid.locator(f'[role=row][aria-rowindex="{next_position + 1}"]')
            anchor.evaluate("row => row.scrollIntoView({block:'center'})", timeout=2200)
        target = grid.locator(f'[role=row][aria-rowindex="{next_position + 2}"] [data-testid="tracklist-row"]')
        target.wait_for(state="attached", timeout=4500)
        page.wait_for_timeout(100)
    return None


def fetch(playlist_id, kind="playlist"):
    if kind not in GRIDS or not re.fullmatch(r"[a-zA-Z0-9]{22}", playlist_id):
        return None
    executable = os.getenv("SPOTIFY_CHROMIUM") or shutil.which("chromium") or shutil.which("google-chrome")
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=executable, chromium_sandbox=True,
                                             headless=True, timeout=8000)
        try:
            page = browser.new_page(viewport={"width": 1300, "height": 1540},
                                    locale="en-US", service_workers="block", accept_downloads=False)
            page.route("**/*", public_resource)
            return collect(page, playlist_id, kind)
        finally:
            browser.close()


if __name__ == "__main__":
    try:
        result = fetch(*sys.argv[1:])
    except Error:
        result = None
    print(json.dumps(result, ensure_ascii=False))
