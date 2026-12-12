import mongoose from "mongoose";
import { appliedCustomizationSchema } from "./customizationFields.js";

const userSchema = new mongoose.Schema(
  {
    name: { type: String, trim: true, maxlength: 80 },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      maxlength: 254,
      index: { unique: true, sparse: true },
    },
    phone: {
      type: String,
      trim: true,
      maxlength: 16,
      index: { unique: true, sparse: true },
    },
    avatar: { type: mongoose.Schema.Types.Mixed, default: null },
    googlePhotoDisabled: { type: Boolean, default: false },
    hidePublicProfile: { type: Boolean, default: false },
    hideFromChat: { type: Boolean, default: false },
    personalAccount: { type: Boolean, default: false },
    authVersion: { type: Number, default: 0 },
    firebaseUid: { type: String, index: { unique: true, sparse: true }, select: false },
    passwordHash: { type: String, required() { return !this.firebaseUid; }, select: false },
    customization: { type: appliedCustomizationSchema, default: null },
    lastLoginAt: { type: Date },
    /** Updated by the realtime layer, so offline profiles still show a pulse. */
    lastSeenAt: { type: Date, index: true },
  },
  { timestamps: true }
);

userSchema.set("toJSON", {
  transform(_document, value) {
    delete value.passwordHash;
    delete value.firebaseUid;
    delete value.__v;
    return value;
  },
});

export const User = mongoose.model("User", userSchema);
