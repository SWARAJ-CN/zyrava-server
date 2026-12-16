import mongoose from "mongoose";
import { resetPolicy } from "../config/passwordReset.js";

// The request ID, the six digits and the one-use grant never appear in clear
// text here. The audit history outlives their much shorter validity windows.
const schema = new mongoose.Schema({
  _id: String,
  user: { type: mongoose.Schema.Types.ObjectId, required: true, ref: "User" },
  email: { type: String, required: true },
  name: String,
  authVersion: { type: Number, required: true, select: false },
  codeHash: { type: String, select: false },
  grantHash: { type: String, select: false },
  attempts: { type: Number, default: 0 },
  delivery: { type: String, enum: ["sending", "sent", "failed"], default: "sending" },
  deliveryChannel: { type: String, enum: ["smtp", "relay"] },
  deliveryIssue: String,
  sender: String,
  status: {
    type: String,
    enum: ["pending", "verified", "saving", "success", "failed", "superseded", "expired"],
    default: "pending",
  },
  failure: { type: String, enum: ["delivery", "attempts", "account", "save"] },
  createdAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
  sentAt: Date,
  verifiedAt: Date,
  finishedAt: Date,
}, { collection: "password_reset_requests", versionKey: false });

schema.index({ user: 1 }, { unique: true, partialFilterExpression: { status: "pending" } });
schema.index({ user: 1, createdAt: -1 });
schema.index({ createdAt: -1, _id: -1 });
schema.index({ createdAt: 1 }, { expireAfterSeconds: resetPolicy.historyDays * 86_400 });

export const PasswordReset = mongoose.model("PasswordReset", schema);
