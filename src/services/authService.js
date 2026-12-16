import mongoose from "mongoose";
import { endSessionConnections, deviceContext } from "./sessionDevices.js";
import bcrypt from "bcryptjs";
import { User } from "../models/User.js";
import { Session } from "../models/Session.js";
import { AppError } from "../utils/http.js";
import {
  hashToken,
  newRefreshToken,
  refreshExpiry,
  signAccessToken,
} from "../utils/tokens.js";
import { normalizePhone } from "../validators/auth.js";
import { accountExperience, PERSONAL_ACCOUNT_EMAIL } from "./accountExperience.js";

import { publicCustomization } from "../models/customizationFields.js";

const BCRYPT_ROUNDS = 10;
/** A real hash so a missing account costs the same compare as a wrong password. */
const DUMMY_HASH = bcrypt.hashSync("zyrava-invalid-password", BCRYPT_ROUNDS);

// Only the account and address that received the email can be changed. The
// version check makes even two independently verified grants single-use across
// devices. Updating it with the password invalidates access and refresh tokens.
export async function replaceForgottenPassword({ user, email, authVersion }, password) {
  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  const result = await User.updateOne({
    _id: user, email,
    passwordHash: mongoose.trusted({ $type: "string" }),
    authVersion: authVersion || mongoose.trusted({ $in: [0, null] }),
  }, { $set: { passwordHash }, $inc: { authVersion: 1 } });
  return result.modifiedCount === 1;
}

function publicUser(user) {
  return {
    id: String(user._id),
    name: user.name ?? null,
    hidePublicProfile: user.hidePublicProfile === true,
    hideFromChat: user.hideFromChat === true,
    avatarUrl: user.avatar?.url ?? null,
    email: user.email ?? null,
    phone: user.phone ?? null,
    createdAt: user.createdAt,
    experience: accountExperience(user),
    customization: accountExperience(user) === "standard" ? publicCustomization(user.customization) : null,
  };
}

async function issueSession(user, remember, meta) {
  const refreshToken = newRefreshToken();
  const expiresAt = refreshExpiry(remember);

  const sessionId = new mongoose.Types.ObjectId();
  await Session.create({
    _id: sessionId, signedInAt: new Date(), model: meta.model,
    user: user._id,
    tokenHash: hashToken(refreshToken),
    remember,
    authVersion: user.authVersion ?? 0,
    expiresAt,
    userAgent: meta.userAgent,
    ip: meta.ip,
  });

  return {
    user: publicUser(user),
    accessToken: signAccessToken(user, sessionId),
    refreshToken,
    expiresAt,
  };
}

export async function registerAccount(input, meta) {
  const email = input.email;
  const phone = input.phone;

  if (email === PERSONAL_ACCOUNT_EMAIL) {
    throw new AppError(409, "This email address is reserved.");
  }
  const existing = await User.exists({
    $or: [...(email ? [{ email }] : []), ...(phone ? [{ phone }] : [])],
  });
  if (existing) {
    throw new AppError(409, "An account with that email or phone already exists.");
  }

  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);
  const user = await User.create({
    name: input.name,
    email,
    phone,
    passwordHash,
  });

  const result = await issueSession(user, input.remember, meta);
  return result;
}

export async function loginAccount(input, meta) {
  const identifier = input.identifier.includes("@")
    ? input.identifier.toLowerCase()
    : normalizePhone(input.identifier);

  const query = input.identifier.includes("@") ? { email: identifier } : { phone: identifier };
  const user = await User.findOne(query).select("+passwordHash");

  const passwordMatches = await bcrypt.compare(
    input.password,
    user?.passwordHash ?? DUMMY_HASH
  );

  if (!user?.passwordHash || !passwordMatches) {
    throw new AppError(401, "Invalid email, phone number or password.");
  }

  const result = await issueSession(user, input.remember, meta);
  await User.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date() } });
  return result;
}

function googleAvatar(picture) {
  if (typeof picture !== "string" || !URL.canParse(picture)) return null;
  const url = new URL(picture);
  if (url.protocol !== "https:" || !url.hostname.endsWith(".googleusercontent.com") || url.username || url.password || url.port) return null;
  return { source: "google", url: url.href };
}

export async function loginSocialAccount(claims, { currentPassword, remember }, meta) {
  const firebaseUid = claims.uid;
  const photo = googleAvatar(claims.picture);
  let user = await User.findOne({ firebaseUid });
  if (!user) {
    const email = claims.email?.trim().toLowerCase();
    const existing = email && await User.findOne({ email }).select("+passwordHash +firebaseUid");
    if (existing) {
      if (existing.firebaseUid === firebaseUid) {
        user = existing;
      } else {
        if (!existing.passwordHash || existing.firebaseUid) throw new AppError(409, "Use the sign-in method already linked to this account.");
        if (!currentPassword) throw new AppError(428, "Enter your existing Zyrava password to link this sign-in.");
        if (!await bcrypt.compare(currentPassword, existing.passwordHash)) throw new AppError(401, "Incorrect Zyrava password.");
        user = await User.findOneAndUpdate(
          { _id: existing._id, email, passwordHash: existing.passwordHash, firebaseUid: null },
          { $set: { firebaseUid } }, { new: true }
        );
        if (!user) user = await User.findOne({ firebaseUid });
        if (!user) throw new AppError(409, "Account details changed. Please sign in again.");
      }
    } else {
      if (email === PERSONAL_ACCOUNT_EMAIL) throw new AppError(409, "This email address is reserved.");
      try {
        user = await User.create({
          firebaseUid,
          avatar: photo,
          name: claims.name?.trim().slice(0, 80) || undefined,
          email: claims.email_verified === true ? email : undefined,
        });
      } catch (error) {
        if (error.code !== 11000) throw error;
        user = await User.findOne({ firebaseUid });
        if (!user) throw new AppError(409, "This email is already in use. Please sign in again.");
      }
    }
  }
  if (photo && !user.googlePhotoDisabled && (!user.avatar || user.avatar.source === "google") && user.avatar?.url !== photo.url) {
    // Match the observed photo so a concurrent upload or removal takes precedence.
    user = await User.findOneAndUpdate(
      { _id: user._id, avatar: user.avatar ?? null, googlePhotoDisabled: { $ne: true } },
      { $set: { avatar: photo } }, { new: true }
    ) ?? await User.findOne({ firebaseUid });
    if (!user) throw new AppError(404, "Account not found.");
  }
  await User.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date() } });
  return issueSession(user, remember, meta);
}

export async function rotateSession(refreshToken, meta) {
  if (!refreshToken) throw new AppError(401, "Your session has expired. Sign in again.");

  const oldHash = hashToken(refreshToken);
  const session = await Session.findOne({ tokenHash: oldHash }).lean();
  if (!session || session.expiresAt.getTime() <= Date.now()) {
    throw new AppError(401, "Your session has expired. Sign in again.");
  }

  const user = await User.findById(session.user);
  if (!user) throw new AppError(401, "This account no longer exists.");

  if ((session.authVersion ?? 0) !== (user.authVersion ?? 0)) {
    throw new AppError(401, "Your session has expired. Sign in again.");
  }
  const nextToken = newRefreshToken();
  const expiresAt = refreshExpiry(session.remember);
  const updates = { tokenHash: hashToken(nextToken), expiresAt, ...deviceContext(meta) };
  // Compare and rotate in place. A concurrent revoke or replay cannot recreate the session.
  const result = await Session.updateOne({ _id: session._id, tokenHash: oldHash,
    expiresAt: mongoose.trusted({ $gt: new Date() }) }, { $set: updates });
  if (!result.matchedCount) throw new AppError(401, "Your session has expired. Sign in again.");
  return { user: publicUser(user), accessToken: signAccessToken(user, session._id), refreshToken: nextToken, expiresAt };
}

export async function revokeSession(refreshToken) {
  if (!refreshToken) return;
  const removed = await Session.findOneAndDelete({ tokenHash: hashToken(refreshToken) });
  if (removed) await endSessionConnections(removed.user, removed._id);
}

export async function findUser(userId) {
  const user = await User.findById(userId).select("name avatar email phone createdAt customization hidePublicProfile hideFromChat personalAccount").lean();
  if (!user) throw new AppError(404, "Account not found.");
  return publicUser(user);
}

export async function updateAccountSettings(userId, { currentPassword, ...changes }) {
  if (changes.email !== undefined) {
    const user = await User.findById(userId).select("+passwordHash email personalAccount");
    if (!user) throw new AppError(404, "Account not found.");
    if (!user.passwordHash || !currentPassword || !await bcrypt.compare(currentPassword, user.passwordHash)) {
      throw new AppError(422, "Enter your current password to change your email.");
    }
    if (accountExperience(user) === "brown-burgundy") changes.personalAccount = true;
    else if (changes.email === PERSONAL_ACCOUNT_EMAIL) throw new AppError(409, "This email address is reserved.");
  }
  await User.updateOne({ _id: userId }, { $set: changes }, { runValidators: true });
  return findUser(userId);
}
