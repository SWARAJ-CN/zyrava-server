import test from "node:test";
import assert from "node:assert/strict";
import { playlistReader } from "../src/services/spotifyPlaylist.js";

const id = "A".repeat(22);
const result = { id, tracks: [{ title: "Same" }, { title: "Same" }], total: 2 };

test("only a Spotify collection ID can be passed to the browser", async () => {
  let count = 0;
  const read = playlistReader(async () => { count++; return result; });
  for (const value of ["", "abc", "https://open.spotify.com/playlist/" + id, id + "?si=share", "../" + id]) {
    assert.equal(await read(value), null);
  }
  assert.equal(count, 0);
});

test("albums and playlists have distinct cache entries and other kinds cannot launch the browser", async () => {
  const calls = [];
  const read = playlistReader(async (id, kind) => {
    calls.push([id, kind]);
    return { ...result, title: kind };
  });
  assert.equal(await read(id, "user"), null);
  assert.equal((await read(id, "album")).title, "album");
  assert.equal((await read(id)).title, "playlist");
  assert.equal((await read(id, "album")).title, "album");
  assert.deepEqual(calls, [[id, "album"], [id, "playlist"]]);
});

test("concurrent reads share the same browser and completed snapshots are reused", async () => {
  let count = 0;
  const read = playlistReader(async () => { count++; return result; });
  const [first, second, busy] = await Promise.all([read(id), read(id), read("B".repeat(22))]);
  assert.deepEqual(first, result);
  assert.deepEqual(second, first);
  assert.equal(busy, null);
  assert.deepEqual(await read(id), result);
  assert.equal(count, 1);
});

test("a missing browser, wrong playlist, or skipped row yields no snapshot", async () => {
  for (const data of [null, { ...result, id: "B".repeat(22) }, { ...result, total: 3 }]) {
    assert.equal(await playlistReader(async () => data)(id), null);
  }
  assert.equal(await playlistReader(async () => { throw new Error("offline"); })(id), null);
});
