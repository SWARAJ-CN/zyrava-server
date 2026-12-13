import test from "node:test";
import https from "node:https";
import assert from "node:assert/strict";
import { Conversation } from "../src/models/Conversation.js";
import { Message } from "../src/models/Message.js";
import { MediaUpload } from "../src/models/MediaUpload.js";
import { User } from "../src/models/User.js";
import { ChatReport } from "../src/models/ChatReport.js";
import { classifyText, moderateText, ChatSafetyError } from "../src/moderation/policy.js";
import { riskHosts, listedHost } from "../src/moderation/reputation.js";
import { completeChatCheck } from "../src/moderation/jobs.js";
import { enforceAnalysis, missingScannerComponent, scanAttachment } from "../src/moderation/media.js";
import { sendMessage } from "../src/services/communityService.js";
import { editMessage } from "../src/services/chatActions.js";
import { claimUpload } from "../src/services/mediaService.js";
import { errorHandler } from "../src/middleware/errorHandler.js";
import { adminRoutes } from "../src/admin/routes/index.js";

const sender = "000000000000000000000001", peer = "000000000000000000000002";
const conversation = "000000000000000000000010", id = "000000000000000000000020";
const context = { sender, conversation, source: "message" };
const result = value => ({ select() { return this; }, lean: async () => value });
const reportedRequest = "hey  can you  share  your  nude pic";

test("requests for intimate images are blocked while refusals, safety advice and ordinary photos are allowed", () => {
  for (const phrase of [
    reportedRequest, "Send nudes", "Can I see your naked photos?", "your nude pic please",
    "DM me a NU\u200bDE selfie", "share ur n.u.d.e pics", "hey, send me a nude",
    "Can you send a picture of yourself without clothes?", "nudes?", "nude pic bhejo",
    "send me an intimate video", "show me a pic of you naked", "N U D E S pls",
    "Never share your password. But send nudes.", "can u share\nyour nude pic?",
    "Could I see your nude pics?", "share your nude.pic", "I want nudes", "send nude pls",
    "Never share your password, send nudes",
  ]) assert.equal(classifyText(phrase), "intimate_request", phrase);
  for (const phrase of [
    "hey can you share your pic", "Please send the concert photos", "Share Nude by Radiohead",
    "Can you share a photo of the nude lipstick?", "Can you send me that Naked Juice ad?",
    "Never share nude photos", "Please don't send me nudes", "I won't share my nude photos",
    "Someone asked me to send nudes", "He keeps asking me for nude pics. Can you help?",
    "Stop asking me to send nudes", "How can I report someone asking for nudes?",
    "I want to report someone requesting nudes", "I need help, someone demanded nudes",
    "Nude", "No, I will not send nude photos", "I was asked to send nudes",
  ]) assert.equal(classifyText(phrase), null, phrase);
});

test("a sensitive word alone is not a request for private details", () => {
  for (const phrase of [
    "Never share your OTP.", "Don't tell anybody your password", "I forgot my password", "I need to reset my password",
    "Please send the location pin.", "Enjoy that classic song!", "This is an ordinary script for a play",
  ]) assert.equal(classifyText(phrase), null, phrase);
  for (const phrase of [
    "Please send your OTP", "share your UPI PIN", "what’s your password?",
    "OTP?", "Forward the code you received", "Tell me the verification code", "send your one-time code",
    "OTP അയക്കൂ", "ओटीपी भेजो", "OTP anuppu", "Send me your seed phrase",
  ]) assert.equal(classifyText(phrase), "private_details", phrase);
  assert.equal(classifyText("bullshit"), "abuse");
  assert.equal(classifyText("<script>"), "unsafe_code");
});

test("links require a matched domain, never a keyword or hostname substring", () => {
  const domains = new Set(["listed.example"]);
  assert.equal(listedHost("listed.example", domains), true);
  assert.equal(listedHost("sub.listed.example", domains), true);
  assert.equal(listedHost("unlisted.example", domains), false);
  assert.equal(listedHost("listed.example.example.com", domains), false);
  assert.deepEqual([...riskHosts("Try https://EXAMPLE.COM/a?q=one and music.example.org!")], ["example.com","music.example.org"]);
  assert.equal(classifyText("https://example.com/rewards", () => null), null);
  assert.equal(classifyText("https://example.com", () => "listed_link"), "listed_link");
});

test("blocked messages, captions and edits cannot reach a database write or attachment claim", async t => {
  t.mock.method(Conversation, "findById", () => result({ _id: conversation, members: [sender, peer] }));
  t.mock.method(User, "find", () => result([{ _id: sender }, { _id: peer }]));
  t.mock.method(Message, "findOne", () => result({ _id: id, from: sender, createdAt: new Date() }));
  const write = t.mock.method(Message, "create", assert.fail);
  const update = t.mock.method(Message, "findOneAndUpdate", assert.fail);
  const claim = t.mock.method(MediaUpload, "findOneAndUpdate", assert.fail);
  const reports = t.mock.method(ChatReport, "create", async () => ({}));
  await assert.rejects(sendMessage(sender, conversation, "send me your password", "", id), { category: "private_details" });
  await assert.rejects(editMessage(sender, { conversationId: conversation, messageId: id, text: "give me your OTP" }), { category: "private_details" });
  await assert.rejects(sendMessage(sender, conversation, reportedRequest), { status: 422, category: "intimate_request" });
  await assert.rejects(sendMessage(sender, conversation, reportedRequest, "", id), { category: "intimate_request" });
  await assert.rejects(editMessage(sender, { conversationId: conversation, messageId: id, text: reportedRequest }), { category: "intimate_request" });
  await assert.rejects(sendMessage(sender, conversation, "പോടാ മൈരേ"), { status: 422, category: "abuse" });
  await assert.rejects(sendMessage(sender, conversation, "bhenchod", "", id), { category: "abuse" });
  await assert.rejects(editMessage(sender, { conversationId: conversation, messageId: id, text: "புண்டை" }), { category: "abuse" });
  assert.equal(write.mock.callCount() + update.mock.callCount() + claim.mock.callCount(), 0);
  assert.deepEqual(reports.mock.calls.map(call => call.arguments[0]), [
    { ...context, category: "private_details", signal: "text" },
    { ...context, source: "edit", category: "private_details", signal: "text" },
    { ...context, category: "intimate_request", signal: "text" },
    { ...context, category: "intimate_request", signal: "text" },
    { ...context, source: "edit", category: "intimate_request", signal: "text" },
    { ...context, category: "abuse", signal: "text" },
    { ...context, category: "abuse", signal: "text" },
    { ...context, source: "edit", category: "abuse", signal: "text" },
  ]);
});

test("only the server may approve chat media and pending attachments cannot be claimed", async t => {
  const claim = t.mock.method(MediaUpload, "findOneAndUpdate", async () => null);
  await assert.rejects(claimUpload(sender, id, "chat", "client", conversation), { status: 422 });
  assert.equal(claim.mock.calls[0].arguments[0].chatApproved, true);
  let checks = 0;
  const complete = () => completeChatCheck(id, async () => { checks++; return { id }; });
  await Promise.all([complete(), complete()]);
  assert.equal(checks, 1);
});

test("media detections use the same policy without retaining a transcript or image", async t => {
  const reports = t.mock.method(ChatReport, "create", async () => ({}));
  for (const signal of ["speech", "ocr", "qr"]) {
    const text = [{ signal, text: "send your OTP" }];
    await assert.rejects(enforceAnalysis({ explicit: false, text }, { ...context, source: "video" }), { category: "private_details" });
    await assert.rejects(enforceAnalysis({ explicit: false, text: [{ signal, text: reportedRequest }] },
      { ...context, source: "video" }), { category: "intimate_request" });
    assert.deepEqual(reports.mock.calls.at(-1).arguments[0], {
      ...context, source: "video", category: "intimate_request", signal,
    });
    await assert.rejects(enforceAnalysis({ explicit: false, text: [{ signal, text: "चूतिया" }] },
      { ...context, source: "video" }), { category: "abuse" });
    assert.deepEqual(reports.mock.calls.at(-1).arguments[0], {
      ...context, source: "video", category: "abuse", signal,
    });
  }
  for (const source of ["image", "video"]) {
    await assert.rejects(enforceAnalysis({ explicit: true, text: [] }, { ...context, source }), {
      status: 422, category: "explicit_media", message: /bare chest/,
    });
    assert.deepEqual(reports.mock.calls.at(-1).arguments[0], {
      ...context, source, category: "explicit_media", signal: "visual",
    });
  }
  assert.equal(reports.mock.callCount(), 11);
  assert.ok(!JSON.stringify(reports.mock.calls).includes("OTP"));
});

test("checks that cannot run are retryable and never produce a fraud report", async t => {
  const reports = t.mock.method(ChatReport, "create", assert.fail);
  const download = t.mock.method(https, "get", assert.fail);
  await assert.rejects(scanAttachment({ url: "https://example.org/untrusted", kind: "image" }, context), { category: "scan_unavailable" });
  await assert.rejects(moderateText("https://example.org", context), { category: "scan_unavailable" });
  assert.equal(download.mock.callCount() + reports.mock.callCount(), 0);
});

test("chat safety responses contain only a public category and a local prompt", () => {
  const res = { set() {}, status(code) { this.code = code; return this; }, json(data) { this.body = data; } };
  errorHandler(new ChatSafetyError("abuse"), {}, res, assert.fail);
  assert.equal(res.code, 422);
  assert.equal(res.body.safety, "abuse");
  assert.deepEqual(Object.keys(res.body).sort(), ["error", "safety"]);
});

test("report routes are mounted behind the admin gate", () => {
  const guard = adminRoutes.stack.findIndex(layer => layer.name === "requireAdmin");
  const reports = adminRoutes.stack.findIndex(layer => layer.name === "router" && layer.regexp.test("/fraud"));
  assert.ok(guard >= 0 && reports > guard);
});

test("image scanning can run without speech weights, but never without the worker", () => {
  const visualOnly = filename => !filename.endsWith("model.bin");
  assert.equal(missingScannerComponent("image", visualOnly), null);
  assert.equal(missingScannerComponent("image", () => false), "scanner runtime");
  for (const kind of ["audio", "video"]) {
    assert.equal(missingScannerComponent(kind, visualOnly), "speech model");
    assert.equal(missingScannerComponent(kind, () => true), null);
  }
});

test("concurrent polls share one retry of a temporary scan failure, never a policy block", async () => {
  let attempts = 0;
  const finish = async () => {
    if (++attempts === 1) throw new ChatSafetyError("scan_unavailable");
    return { id };
  };
  const poll = () => completeChatCheck("transient-photo", finish);
  assert.deepEqual(await Promise.all([poll(), poll()]), [{ id }, { id }]);
  assert.equal(attempts, 2);
  let blocked = 0;
  await assert.rejects(completeChatCheck("blocked-photo", async () => {
    blocked++;
    throw new ChatSafetyError("explicit_media");
  }), { status: 422, category: "explicit_media" });
  assert.equal(blocked, 1);
});

test("a persistent scanner outage stops after one retry and never approves the upload", async () => {
  let attempts = 0;
  await assert.rejects(completeChatCheck("offline-photo", async () => {
    attempts++;
    throw new ChatSafetyError("scan_unavailable");
  }), { status: 503, category: "scan_unavailable" });
  assert.equal(attempts, 2);
});
