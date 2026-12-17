import assert from "node:assert/strict";
import test from "node:test";
import { Playlist } from "../src/models/Playlist.js";
import { readSharedPlaylist, sharePlaylist } from "../src/services/libraryService.js";
import { playlistKeySchema } from "../src/validators/library.js";

const key = "private-playlist-key";
const song = {
  id: "a123", title: "First", artist: "Artist",
  image: "https://c.saavncdn.com/first.jpg", imageLarge: "https://unrelated.example/cover",
  streamUrl: "https://aac.saavncdn.com/path/song.mp4?secret=abc", pageUrl: "https://private.example",
};

function library(t, songs) {
  const row = { _id: "database-id", user: "owner", key, name: "Mix", songs };
  const matches = filter => Object.entries(filter).every(([name, value]) => (row[name] ?? null) === value);
  t.mock.method(Playlist, "findOne", filter => ({
    select: () => ({ lean: async () => matches(filter) ? structuredClone(row) : null }),
  }));
  t.mock.method(Playlist, "updateOne", async (filter, update) => {
    if (!matches(filter)) return { matchedCount: 0 };
    Object.assign(row, update.$set);
    return { matchedCount: 1 };
  });
  return row;
}

test("only the owner can issue a link, and a private library key cannot be used to read it", async t => {
  const row = library(t, [song]);
  assert.equal(playlistKeySchema.safeParse({ body: { key, user: "owner" }, query: {}, params: {} }).success, false);
  await assert.rejects(sharePlaylist("stranger", key), { status: 404 });
  assert.equal(row.shareToken, undefined);
  await assert.rejects(readSharedPlaylist(key), { status: 404 });
  await assert.rejects(readSharedPlaylist("x".repeat(32)), { status: 404 });
  const id = await sharePlaylist("owner", key);
  assert.match(id, /^shared-[\w-]{32}$/);
  assert.equal(await sharePlaylist("owner", key), id);
  assert.equal(Playlist.updateOne.mock.callCount(), 1);
});

test("public playlists include only catalogue songs, in order, and omit account data and untrusted URLs", async t => {
  const row = library(t, [
    song,
    { ...song, id: "local:device", title: "Local file" },
    { ...song, id: "malicious", streamUrl: "https://saavncdn.com.evil.example/secret" },
    { ...song, id: "private", streamUrl: "https://me:pwd@aac.saavncdn.com/secret" },
    { ...song, id: "a456", title: "Reprise" },
  ]);
  const id = await sharePlaylist("owner", key);
  const shared = await readSharedPlaylist(row.shareToken);
  assert.equal(shared.id, id);
  assert.equal(shared.songCount, 2);
  assert.deepEqual(shared.songs.map(track => track.id), ["a123", "a456"]);
  assert.equal(shared.image, song.image);
  assert.equal(shared.songs[0].streamUrl, "https://aac.saavncdn.com/path/song.mp4");
  assert.doesNotMatch(JSON.stringify(shared), /owner|database-id|private|local:|unrelated|secret|evil/);
});

test("later additions stay private, and re-sharing a changed list replaces the old link", async t => {
  const row = library(t, [song]);
  const id = await sharePlaylist("owner", key);
  const previous = row.shareToken;
  row.songs.push({ ...song, id: "a789" });
  assert.equal((await readSharedPlaylist(previous)).songCount, 1);
  assert.notEqual(await sharePlaylist("owner", key), id);
  await assert.rejects(readSharedPlaylist(previous), { status: 404 });
  assert.equal((await readSharedPlaylist(row.shareToken)).songCount, 2);
});

test("a device-only playlist gets no public link", async t => {
  const row = library(t, [{ ...song, id: "local:device", streamUrl: "" }]);
  await assert.rejects(sharePlaylist("owner", key), { status: 422 });
  assert.equal(row.shareToken, undefined);
});
