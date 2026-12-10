import assert from "node:assert/strict";
import test from "node:test";
import { cancelRequest } from "../src/controllers/communityController.js";
import { ChatRequest } from "../src/models/ChatRequest.js";
import { User } from "../src/models/User.js";
import { setIo } from "../src/realtime/rooms.js";
import { respondRequest } from "../src/services/communityService.js";

test("only the sender can withdraw a pending request and both listeners receive the update once", async t => {
  const rows = [
    { _id: "pending-id", from: "sender", to: "recipient", status: "pending" },
    { _id: "accepted-id", from: "sender", to: "recipient", status: "accepted" },
  ];
  t.mock.method(ChatRequest, "findOneAndDelete", filter => ({
    select: () => ({ lean: async () => {
      const index = rows.findIndex(row => Object.entries(filter).every(([key, value]) => row[key] === value));
      return index < 0 ? null : rows.splice(index, 1)[0];
    } }),
  }));
  const events = [];
  setIo({ to: rooms => ({ emit: (name, payload) => events.push({ rooms, name, payload }) }) });
  t.after(() => setIo(null));
  const cancel = (userId, requestId) => new Promise((resolve, reject) =>
    cancelRequest({ userId, valid: { body: { requestId } } }, { json: resolve }, reject));
  assert.deepEqual(await cancel("recipient", "pending-id"), { canceled: false });
  assert.deepEqual(await cancel("sender", "accepted-id"), { canceled: false });
  assert.deepEqual(await cancel("sender", "pending-id"), { canceled: true });
  assert.deepEqual(await cancel("sender", "pending-id"), { canceled: false });
  assert.deepEqual(rows.map(row => row._id), ["accepted-id"]);
  assert.deepEqual(events, [{
    rooms: ["user:sender", "user:recipient"],
    name: "request:canceled",
    payload: { requestId: "pending-id", recipientId: "recipient" },
  }]);
});

test("accepting a request withdrawn during the response does not create a conversation", async t => {
  t.mock.method(ChatRequest, "findOne", async () => ({ from: "sender" }));
  t.mock.method(User, "findOne", () => ({ select: () => ({ lean: async () => ({ name: "Listener" }) }) }));
  t.mock.method(ChatRequest, "updateOne", async filter => {
    assert.deepEqual(filter, { _id: "request-id", to: "recipient", status: "pending" });
    return { matchedCount: 0 };
  });
  await assert.rejects(respondRequest("recipient", "request-id", true), { status: 404 });
});
