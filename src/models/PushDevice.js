import mongoose from "mongoose";

const schema = new mongoose.Schema({
  // The endpoint hash makes one browser subscription one device, even across tabs.
  _id: String,
  user: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
  sessionId: { type: mongoose.Schema.Types.ObjectId, index: true },
  endpoint: { type: String, required: true },
  keys: { p256dh: String, auth: String },
  lastActive: Date,
  nextIdle: { type: Date, index: true },
  idleCount: { type: Number, default: 0 },
  lastPresence: Date,
}, { timestamps: true });
export const PushDevice = mongoose.model("PushDevice", schema);

export const PushIdentity = mongoose.model("PushIdentity", new mongoose.Schema({
  _id: String, publicKey: String, privateKey: String,
}));

export const PushBroadcast = mongoose.model("PushBroadcast", new mongoose.Schema({
  _id: String, started: Date, cursor: String, running: Boolean, lease: Date,
  accepted: Number, expired: Number, failed: Number,
}));
