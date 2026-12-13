import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import express from "express";
import { communityRoutes } from "../src/routes/communityRoutes.js";
import { errorHandler } from "../src/middleware/errorHandler.js";
import { registerRealtimeHandlers } from "../src/realtime/handlers.js";
import { setIo } from "../src/realtime/rooms.js";
import { ChatReport } from "../src/models/ChatReport.js";
import { Conversation } from "../src/models/Conversation.js";
import { User } from "../src/models/User.js";
import { Message } from "../src/models/Message.js";
import { MediaUpload } from "../src/models/MediaUpload.js";
import { PushDevice } from "../src/models/PushDevice.js";

const sender = "1".repeat(24), peer = "2".repeat(24), conversationId = "3".repeat(24), messageId = "4".repeat(24);
const query = value => ({ select() { return this; }, sort() { return this; }, lean: async () => value });

function setup(t) {
  const events = [];
  setIo({ to: rooms => ({ emit: (type, data) => events.push({ rooms, type, data }) }) });
  t.after(() => setIo(null));
  t.mock.method(Conversation, "findById", () => query({ _id: conversationId, members: [sender, peer] }));
  t.mock.method(User, "find", () => query([{ _id: sender }, { _id: peer }]));
  return events;
}

test("direct REST sends, retries, captions and edits are checked before persistence or fan-out", async t => {
  const events = setup(t);
  const reports = t.mock.method(ChatReport, "create", async () => ({}));
  const write = t.mock.method(Message, "create", async value => ({ ...value, _id: messageId, createdAt: new Date() }));
  const update = t.mock.method(Message, "findOneAndUpdate", assert.fail);
  const preview = t.mock.method(Conversation, "updateOne", async () => ({}));
  const claim = t.mock.method(MediaUpload, "findOneAndUpdate", assert.fail);
  const push = t.mock.method(PushDevice, "find", () => query([]));
  t.mock.method(Message, "countDocuments", async () => 0);
  t.mock.method(Message, "findOne", () => query({ _id: messageId, from: sender, createdAt: new Date() }));

  // Mount the actual registered validation + controller stack behind a
  // fixture account. This exercises HTTP parsing, response codes and errors.
  const app = express();
  app.use(express.json(), (req, _res, next) => { req.userId = sender; next(); });
  for (const path of ["/message", "/message/edit"]) {
    const { route } = communityRoutes.stack.find(layer => layer.route?.path === path);
    app.post(path, ...route.stack.slice(-2).map(layer => layer.handle));
  }
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const post = body => fetch("http://127.0.0.1:" + server.address().port + (body.messageId ? "/message/edit" : "/message"), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ conversationId, ...body }),
  });

  for (const body of [
    { text: "F@ck" }, { text: "തായോളി", clientId: "already-used" },
    { text: "तुझे जान से मार दूंगा", attachmentId: messageId, viewOnce: true },
    { text: "술 개새끼", replyTo: messageId }, { text: "sh!t", messageId },
    { text: "I will kill you", messageId },
  ]) {
    const response = await post(body);
    assert.equal(response.status, 422);
    const result = await response.json();
    assert.equal(result.safety, "abuse");
    assert.ok(!JSON.stringify(result).includes(body.text));
  }
  for (const invalid of [{ text: "F@ck", safe: true }, { text: ["ignored"] }, { text: "    " }, { text: "  ", messageId }, { text: "a".repeat(2001) }]) {
    assert.equal((await post(invalid)).status, 422);
  }
  assert.equal(reports.mock.callCount(), 6);
  for (const method of [write, update, preview, claim, push]) assert.equal(method.mock.callCount(), 0);
  assert.deepEqual(events, []);

  const text = "  🎸 Hello — പാട്ട് കേൾക്കാം  ＡＢＣ  ";
  assert.equal(new Message({ text }).text, text);
  const ok = await post({ text });
  assert.equal(ok.status, 201);
  assert.equal((await ok.json()).message.text, text);
  assert.equal(write.mock.calls[0].arguments[0].text, text);
  assert.deepEqual(events.filter(e => e.type === "message:new").map(e => e.data.message.text), [text, text]);
});

test("Socket.IO has no client write handler and typing accepts only the thread id", async t => {
  const events = setup(t);
  const create = t.mock.method(Message, "create", assert.fail);
  const socket = Object.assign(new EventEmitter(), { data: { userId: sender } });
  registerRealtimeHandlers(socket);
  assert.deepEqual(socket.eventNames().sort(), ["typing:start", "typing:stop"]);
  for (const type of ["message", "message:send", "message:new", "message:edit", "typing:start", "typing:stop"]) {
    socket.emit(type, { conversationId, text: "sh!t" });
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, []);
  assert.equal(create.mock.callCount(), 0);
  socket.emit("typing:start", { conversationId });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, [{ rooms: ["user:" + peer], type: "typing", data: { conversationId, userId: sender, isTyping: true } }]);
});
