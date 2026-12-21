import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { moveLikeSchema } from "../src/validators/library.js";

const move = { songId: "c", targetId: "a", position: "after" };

test("a move accepts two distinct song IDs and a relative position only", () => {
  const valid = body => moveLikeSchema.safeParse({ body, params: {}, query: {} }).success;
  assert.ok(valid(move));
  for (const fields of [{ user: "other" }, { targetId: " c " }, { position: "on" }, { songId: "" }, { targetId: { $gt: "" } }]) {
    assert.equal(valid({ ...move, ...fields }), false);
  }
});

const port = process.env.TEST_MONGO_PORT;
test("liked order is per account, preserves timestamps and survives new likes, removals and retries", {
  skip: !port && "Set TEST_MONGO_PORT to run against a local mongod",
}, async t => {
  Object.assign(process.env, {
    DOTENV_CONFIG_PATH: "/dev/null", NODE_ENV: "test",
    JWT_ACCESS_SECRET: randomUUID(), JWT_REFRESH_SECRET: randomUUID(),
    MONGO_URI: "mongodb://127.0.0.1:" + Number(port) + "/liked_" + randomUUID().replaceAll("-", ""),
  });
  const { connectDb, disconnectDb } = await import("../src/config/db.js");
  const { addLikes, moveLike, readLibrary, removeLike } = await import("../src/services/libraryService.js");
  const { LikedSong } = await import("../src/models/LikedSong.js");
  const db = await connectDb();
  t.after(async () => { await db.dropDatabase(); await disconnectDb(); });
  const user = "000000000000000000000001", other = "000000000000000000000002";
  const like = (id, ...ids) => addLikes(id, ids.map(song => ({ id: song, title: song })));
  const order = async (id = user) => (await readLibrary(id)).liked.map(song => song.id);
  const records = () => LikedSong.find({ user }).sort({ _id: 1 }).lean();
  await like(user, "a", "b", "c");
  await like(other, "a", "z", "c");
  const before = await records();
  assert.deepEqual(await order(), ["c", "b", "a"]);
  await moveLike(user, move);
  await moveLike(user, move);
  assert.deepEqual(await order(), ["b", "a", "c"]);
  assert.deepEqual(await records(), before);
  assert.deepEqual(await order(other), ["c", "z", "a"]);
  await assert.rejects(moveLike(user, { ...move, targetId: "z" }), { status: 409 });
  await like(user, "d");
  assert.deepEqual(await order(), ["d", "b", "a", "c"]);
  await moveLike(user, { songId: "a", targetId: "d", position: "before" });
  assert.deepEqual(await order(), ["a", "d", "b", "c"]);
  await removeLike(user, "b");
  assert.deepEqual(await order(), ["a", "d", "c"]);
  await like(user, "b");
  assert.deepEqual(await order(), ["b", "a", "d", "c"]);
});
