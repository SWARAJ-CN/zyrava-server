import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import mongoose from "mongoose";
import { Message } from "../models/Message.js";
import { authorizeConversation, messageViewFor } from "../services/communityService.js";
import { emitToUser } from "../realtime/rooms.js";
import { AppError, asyncHandler } from "../utils/http.js";

const cookieName = "zy_media_view";
const digest = (nonce, secret) => createHash("sha256").update(nonce + secret).digest("hex");
const mediaPath = (id, nonce) => `/api/community/view-once/${id}/${nonce}`;
const unavailable = () => new AppError(410, "This media is no longer available.");

export const openOnce = asyncHandler(async (req, res) => {
  const { conversationId, messageId } = req.valid.body;
  const conversation = await authorizeConversation(req.userId, conversationId, false);
  const nonce = randomBytes(16).toString("hex");
  const secret = randomBytes(32).toString("hex");
  const lifetime = 4 * 60 * 60 * 1000;
  const now = new Date();
  const message = await Message.findOneAndUpdate({
    _id: messageId, conversation: conversationId, viewOnce: true, openedAt: null, deletedAt: null,
    from: mongoose.trusted({ $ne: req.userId }), hiddenFor: mongoose.trusted({ $ne: req.userId }),
  }, { $set: { openedAt: now, viewSessionHash: digest(nonce, secret), viewSessionExpires: new Date(+now + lifetime) },
    $inc: { revision: 1 } }, { new: true }).lean();
  if (!message) throw unavailable();
  const url = mediaPath(messageId, nonce);
  res.cookie(cookieName, secret, { path: url, httpOnly: true, secure: req.secure, sameSite: "strict", maxAge: lifetime });
  res.set("Cache-Control", "private, no-store").json({ url });
  for (const member of conversation.members) {
    const id = String(member);
    void messageViewFor(id, conversationId, messageId).then(view => {
      if (view) emitToUser(id, "message:changed", { message: view });
    }).catch(() => {});
  }
});

function sessionFilter(req) {
  const { id, nonce } = req.params;
  const secret = req.cookies[cookieName];
  if (!/^[a-f0-9]{24}$/i.test(id) || !/^[a-f0-9]{32}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(secret ?? "")) throw unavailable();
  return { _id: id, viewOnce: true, deletedAt: null, viewSessionHash: digest(nonce, secret), viewSessionExpires: mongoose.trusted({ $gt: new Date() }) };
}

export const closeOnce = asyncHandler(async (req, res) => {
  await Message.updateOne(sessionFilter(req), { $unset: { viewSessionHash: 1, viewSessionExpires: 1 } });
  res.clearCookie(cookieName, { path: mediaPath(req.params.id, req.params.nonce) });
  res.set("Cache-Control", "no-store").sendStatus(204);
});

export const streamOnce = asyncHandler(async (req, res) => {
  const message = await Message.findOne(sessionFilter(req)).select("attachment").lean();
  if (!message?.attachment?.url) throw unavailable();
  // The stored URL was generated from verified upload metadata. Keep it server-side.
  const abort = new AbortController();
  res.on("close", () => abort.abort());
  try {
    const upstream = await fetch(message.attachment.url, { signal: abort.signal, method: req.method === "HEAD" ? "HEAD" : "GET",
      headers: { "Accept-Encoding": "identity", ...(req.headers.range ? { Range: req.headers.range } : {}) } });
    if (!upstream.ok && upstream.status !== 416) {
      await upstream.body?.cancel();
      throw new AppError(502, "Could not load this media.");
    }
    res.status(upstream.status).set({ "Cache-Control": "private, no-store, no-transform", "Cross-Origin-Resource-Policy": "same-origin" });
    for (const name of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      const value = upstream.headers.get(name);
      if (value) res.set(name, value);
    }
    if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
    else res.end();
  } catch (error) {
    if (!abort.signal.aborted) throw error;
  }
});
