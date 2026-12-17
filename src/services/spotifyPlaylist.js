import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../../", import.meta.url));
const run = promisify(execFile);

async function renderPlaylist(id, kind) {
  const { stdout } = await run(".spotify-venv/bin/python", ["-I", "spotify/playlist.py", id, kind], {
    cwd: root, timeout: 27000, maxBuffer: 4 * 1024 * 1024,
    // A fresh, logged-out browser needs no application or database secrets.
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8",
      SPOTIFY_CHROMIUM: process.env.SPOTIFY_CHROMIUM, PLAYWRIGHT_BROWSERS_PATH: "0",
    },
  });
  return JSON.parse(stdout);
}

// Repeated submissions for the same link share a worker. One browser at a
// time bounds memory on the account server, even under many distinct lookups.
export function playlistReader(render = renderPlaylist) {
  const cache = new Map();
  let active;
  return async function readPlaylist(id, kind = "playlist") {
    if (!["playlist", "album"].includes(kind) || !/^[a-zA-Z0-9]{22}$/.test(id)) return null;
    const key = kind + ":" + id;
    const cached = cache.get(key);
    if (cached?.expires > Date.now()) return cached.value;
    if (active) return active.key === key ? active.task : null;
    const task = Promise.resolve().then(() => render(id, kind)).then(value => {
      if (value?.id !== id || !Array.isArray(value.tracks) || !value.tracks.length ||
          value.tracks.length !== value.total || value.total > 10000) return null;
      return value;
    }).catch(() => null).then(value => {
      cache.delete(key);
      cache.set(key, { value, expires: Date.now() + (value ? 120000 : 10000) });
      while (cache.size > 32) cache.delete(cache.keys().next().value);
      return value;
    }).finally(() => { active = null; });
    active = { key, task };
    return task;
  };
}
