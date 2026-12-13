import mongoose from "mongoose";

const schema = new mongoose.Schema({
  sender: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  conversation: { type: mongoose.Schema.Types.ObjectId, required: true },
  category: { type: String, enum: ["private_details", "intimate_request", "listed_link", "abuse", "unsafe_code", "explicit_media"], required: true },
  source: { type: String, enum: ["message", "edit", "image", "video", "audio", "filename"], required: true },
  signal: { type: String, enum: ["text", "domain", "visual", "speech", "ocr", "qr"], required: true },
  reviewedAt: { type: Date, default: null },
}, { timestamps: true });
schema.index({ createdAt: -1, _id: -1 });
schema.index({ reviewedAt: 1, createdAt: -1 });
schema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 86400 });

export const ChatReport = mongoose.model("ChatReport", schema);
