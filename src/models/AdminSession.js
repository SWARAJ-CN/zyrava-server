import mongoose from "mongoose";

// Only a random identifier and its expiry are needed to revoke an admin session.
const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
}, { versionKey: false });

export const AdminSession = mongoose.model("AdminSession", schema);
