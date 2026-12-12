import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import cookieParser from "cookie-parser";
import { openOnce, streamOnce, closeOnce } from "../src/controllers/viewOnceController.js";
import { errorHandler } from "../src/middleware/errorHandler.js";
import { Message } from "../src/models/Message.js";
import { Conversation } from "../src/models/Conversation.js";
import { User } from "../src/models/User.js";
import { toMessageItem } from "../src/services/communityService.js";

test("only the recipient can claim one viewing session across devices, and closing revokes range access", async t => {
  const sender = "aaaaaaaaaaaaaaaaaaaaaaaa", recipient = "bbbbbbbbbbbbbbbbbbbbbbbb";
  const conversation = "cccccccccccccccccccccccc", id = "dddddddddddddddddddddddd";
  const record = { _id: id, conversation, from: sender, viewOnce: true, text: "", openedAt: null };
  const members = [sender, recipient];
  const query = value => ({ select() { return this; }, async lean() { return value; } });
  t.mock.method(Conversation, "findById", () => query({ _id: conversation, members }));
  t.mock.method(User, "find", () => query(members.map(_id => ({ _id }))));
  t.mock.method(Message, "findOneAndUpdate", (filter, update) => {
    assert.equal(filter._id, id); assert.equal(filter.conversation, conversation);
    assert.equal(filter.viewOnce, true); assert.equal(filter.deletedAt, null);
    assert.equal(filter.hiddenFor.$ne, filter.from.$ne);
    if (filter.from.$ne === sender || record.openedAt !== filter.openedAt) return query(null);
    Object.assign(record, update.$set);
    return query(record);
  });
  t.mock.method(Message, "findOne", filter => {
    if (!filter.viewSessionHash) return query(record);
    return query(filter.viewSessionHash === record.viewSessionHash && record.viewSessionExpires > filter.viewSessionExpires.$gt ? record : null);
  });
  t.mock.method(Message, "updateOne", async filter => {
    assert.equal(filter.viewSessionHash, record.viewSessionHash);
    delete record.viewSessionHash;
  });
  const app = express();
  app.use(cookieParser());
  app.post("/open", (req, _res, next) => {
    req.valid = { body: { conversationId: conversation, messageId: id } };
    req.userId = req.get("user"); next();
  }, openOnce);
  app.get("/api/community/view-once/:id/:nonce", streamOnce);
  app.post("/api/community/view-once/:id/:nonce/end", closeOnce);
  app.get("/storage", (req, res) => {
    assert.equal(req.headers.range, "bytes=0-2");
    res.status(206).set({ "Content-Range": "bytes 0-2/9", "Content-Type": "audio/mpeg" }).send(Buffer.from("abc"));
  });
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  record.attachment = { url: base + "/storage", kind: "audio", name: "note.mp3" };
  const open = user => fetch(base + "/open", { method: "POST", headers: { user } });
  assert.equal(toMessageItem(record, recipient).attachment.url, "");
  assert.equal((await open(sender)).status, 410);
  assert.equal((await open("outsider")).status, 403);
  const attempts = await Promise.all([open(recipient), open(recipient)]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 410]);
  const winner = attempts.find(r => r.ok);
  const cookie = winner.headers.get("set-cookie").split(";")[0];
  const { url } = await winner.json();
  assert.equal((await fetch(base + url)).status, 410);
  const media = await fetch(base + url, { headers: { cookie, range: "bytes=0-2" } });
  assert.equal(media.status, 206); assert.equal(await media.text(), "abc");
  assert.match(media.headers.get("cache-control"), /no-store/);
  assert.equal((await fetch(base + url + "/end", { method: "POST", headers: { cookie } })).status, 204);
  assert.equal((await fetch(base + url, { headers: { cookie } })).status, 410);
  assert.equal((await open(recipient)).status, 410);
  assert.equal(toMessageItem(record, sender).attachment.url, "");
  assert.ok(toMessageItem(record, recipient).openedAt);
});
