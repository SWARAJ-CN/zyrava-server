import mongoose from "mongoose";

export const LINK_SOURCES = ["youtube", "instagram", "spotify"];
export const LINK_OUTCOMES = ["identified", "no_match", "unavailable"];

// Guest searches have no identifier. Resolve account details when an admin
// views the history so a copy of the listener's contact info is never stored.
const schema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
  source: { type: String, enum: LINK_SOURCES, required: true },
  url: { type: String, required: true, maxlength: 2048 },
  outcome: { type: String, enum: LINK_OUTCOMES, required: true },
  query: { type: String, maxlength: 200 },
}, { timestamps: { createdAt: true, updatedAt: false } });

schema.index({ createdAt: -1, _id: -1 });
schema.index({ source: 1, createdAt: -1, _id: -1 });
schema.index({ createdAt: 1 }, { expireAfterSeconds: 365 * 86400 });

export const LinkSearch = mongoose.model("LinkSearch", schema, "link_searches");
