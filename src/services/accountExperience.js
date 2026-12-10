import mongoose from "mongoose";
import { User } from "../models/User.js";
import { AppError } from "../utils/http.js";

// Match the verified existing account only; do not include lookalike addresses.
export const PERSONAL_ACCOUNT_EMAIL = "vimitharadottukaya@gmail.com";

// The existing Swaraj account keeps this permission across email edits.
export function canStartDirectChat(userId) {
  return String(userId) === "6adc942c86b6f5103537ecf8";
}

export function accountExperience(user) {
  return user?.personalAccount || user?.email?.trim().toLowerCase() === PERSONAL_ACCOUNT_EMAIL
    ? "brown-burgundy"
    : "standard";
}

export function communityUserFilter() {
  return { personalAccount: mongoose.trusted({ $ne: true }), email: mongoose.trusted({ $ne: PERSONAL_ACCOUNT_EMAIL }) };
}

export async function assertCommunityUser(userId) {
  const user = await User.findById(userId).select("email personalAccount").lean();
  if (!user || accountExperience(user) !== "standard") {
    throw new AppError(403, "Community is unavailable for this account.");
  }
}

export async function hiddenCommunityIds() {
  const users = await User.find({ $or: [{ email: PERSONAL_ACCOUNT_EMAIL }, { personalAccount: true }] }).select("_id").lean();
  return users.map((user) => user._id);
}
