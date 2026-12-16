import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import mongoose from "mongoose";
import { resetPolicy } from "../config/passwordReset.js";
import { PasswordReset } from "../models/PasswordReset.js";
import { User } from "../models/User.js";
import { AppError } from "../utils/http.js";
import { hashToken } from "../utils/tokens.js";
import { replaceForgottenPassword } from "./authService.js";
import { endPreviousSessions } from "./sessionDevices.js";
import { deliveryFailure, MailDeliveryError, mailTransport } from "./mailTransport.js";

const { codeMinutes, grantMinutes, maxAttempts, resendSeconds, emailsPerHour } = resetPolicy;
const token = () => randomBytes(32).toString("base64url");
const requestKey = requestId => hashToken("reset:request:" + requestId);
const codeKey = (id, code) => hashToken("reset:code:" + id + ":" + code);
const grantKey = (id, grant) => hashToken("reset:grant:" + id + ":" + grant);
const expired = () => new AppError(410, "This reset has expired. Request a new code.");

function resetMail(code, reference) {
  const instructions = "Enter this code in Zyrava within " + codeMinutes + " minutes. It works once, only for resetting your password.";
  const caution = "Never share this code. If you didn’t request it, you can ignore this email. Your password hasn’t changed.";
  return {
    subject: "Your Zyrava password reset code",
    text: ["Reset your Zyrava password", code, instructions, caution, "Request " + reference].join("\n\n"),
    html: `<!doctype html><html lang="en"><body style="margin:0;background:#f6f5fb;color:#211f30">
      <div style="max-width:480px;margin:24px auto;padding:32px 24px;background:#fff;border-radius:18px;font:16px/1.6 Arial,sans-serif">
        <strong style="color:#6041bc;letter-spacing:2px">ZYRAVA</strong>
        <h1 style="font-size:24px;line-height:1.3">Reset your password</h1>
        <p>${instructions}</p>
        <div style="font:bold 34px monospace;letter-spacing:6px;text-align:center;border-radius:12px;padding:18px;background:#f1edff;color:#482b9c">${code}</div>
        <p style="font-size:14px;color:#534f64">${caution}</p>
        <small style="color:#696378">Request ${reference}</small>
      </div></body></html>`,
  };
}

async function deliverCode(deliver, id, to, code) {
  let receipt;
  try {
    receipt = await deliver({ to, deliveryId: randomUUID(), mail: resetMail(code, id.slice(0, 8).toUpperCase()) });
  } catch (error) {
    // Store only a known category. SMTP messages can contain recipient details.
    const { issue } = deliveryFailure(error);
    await PasswordReset.updateOne({ _id: id, status: "pending" }, {
      $set: { delivery: "failed", deliveryIssue: issue, status: "failed", failure: "delivery", finishedAt: new Date() },
      $unset: { codeHash: 1 },
    });
    return;
  }
  await PasswordReset.updateOne({ _id: id }, {
    $set: { delivery: "sent", sentAt: new Date(), sender: receipt?.sender ?? null },
  });
}

async function prepareCode(email, id, { deliver, channel }) {
  const user = await User.findOne({ email, passwordHash: mongoose.trusted({ $type: "string" }) })
    .select("name email authVersion").lean();
  if (!user) return;

  const now = new Date();
  const recent = await PasswordReset.find({ user: user._id,
    createdAt: mongoose.trusted({ $gt: new Date(+now - 3_600_000) }),
  }).select("createdAt").sort({ createdAt: -1 }).limit(emailsPerHour).lean();
  if (recent.length >= emailsPerHour || (recent.length && now - recent[0].createdAt < resendSeconds * 1000)) return;
  const prior = await PasswordReset.findOne({ user: user._id, status: "pending" }).select("expiresAt createdAt").lean();
  if (prior) {
    // The unique pending index also guards simultaneous requests from two instances.
    if (now - prior.createdAt < resendSeconds * 1000) return;
    await PasswordReset.updateOne({ _id: prior._id, status: "pending" }, {
      $set: { status: prior.expiresAt > now ? "superseded" : "expired", finishedAt: now },
      $unset: { codeHash: 1 },
    });
  }
  const code = String(randomInt(1_000_000)).padStart(6, "0");
  try {
    await PasswordReset.create({
      _id: id, user: user._id, name: user.name, email: user.email, authVersion: user.authVersion ?? 0,
      deliveryChannel: channel,
      createdAt: now, expiresAt: new Date(+now + codeMinutes * 60_000), codeHash: codeKey(id, code),
    });
  } catch (error) {
    if (error.code === 11000) return;
    throw error;
  }
  // SMTP latency and delivery errors must not disclose whether an email exists.
  // The long-running Express process records the result for the admin history.
  void deliverCode(deliver, id, user.email, code).catch(() => {
    console.error("[reset] Could not update the email delivery record.");
  });
}

// Admin-only. Check the same signature and SMTP account without issuing a code.
export async function verifyResetEmailConnection() {
  const { deliver, channel, issue } = mailTransport(process.env, "password-reset");
  if (!deliver) throw new MailDeliveryError(issue);
  try {
    await deliver({ verifyOnly: true, deliveryId: randomUUID() });
    return { verified: true, channel };
  } catch (error) {
    throw deliveryFailure(error);
  }
}

export async function requestPasswordReset(email) {
  const transport = mailTransport(process.env, "password-reset");
  if (!transport.deliver) throw new AppError(503, "Password reset email is unavailable.");
  const requestId = token();
  // Give unknown and social-only accounts the same acknowledgement and timing.
  await Promise.all([prepareCode(email, requestKey(requestId), transport), delay(300)]);
  return { requestId, expiresIn: codeMinutes * 60, retryAfter: resendSeconds, maxAttempts };
}

export async function verifyPasswordReset({ requestId, code }) {
  const id = requestKey(requestId);
  const now = new Date();
  const resetToken = token();
  const filter = {
    _id: id, status: "pending", delivery: "sent", expiresAt: { $gt: now }, attempts: { $lt: maxAttempts },
  };
  // Both branches are conditional writes. Parallel attempts cannot exceed the
  // budget or convert one code into two usable grants.
  const verified = await PasswordReset.collection.updateOne({ ...filter, codeHash: codeKey(id, code) }, {
    $set: {
      status: "verified", verifiedAt: now, grantHash: grantKey(id, resetToken),
      expiresAt: new Date(+now + grantMinutes * 60_000),
    },
    $unset: { codeHash: 1 },
  });
  if (!verified.modifiedCount) {
    const exhausted = { $gte: ["$attempts", maxAttempts] };
    await PasswordReset.collection.updateOne(filter, [
      { $set: { attempts: { $add: ["$attempts", 1] } } },
      { $set: {
        status: { $cond: [exhausted, "failed", "pending"] },
        failure: { $cond: [exhausted, "attempts", "$$REMOVE"] },
        finishedAt: { $cond: [exhausted, now, "$$REMOVE"] },
        codeHash: { $cond: [exhausted, "$$REMOVE", "$codeHash"] },
      } },
    ]);
    throw new AppError(422, "This code is incorrect or has expired.");
  }
  return { resetToken, expiresIn: grantMinutes * 60 };
}

export async function completePasswordReset({ requestId, resetToken, password }) {
  const id = requestKey(requestId);
  const request = await PasswordReset.findOneAndUpdate({
    _id: id, status: "verified", grantHash: grantKey(id, resetToken),
    expiresAt: mongoose.trusted({ $gt: new Date() }),
  }, { $set: { status: "saving" }, $unset: { grantHash: 1 } }, { returnDocument: "after" })
    .select("+authVersion").lean();
  if (!request) throw expired();

  try {
    const saved = await replaceForgottenPassword(request, password);
    if (!saved) throw expired();
  } catch (error) {
    await PasswordReset.updateOne({ _id: id }, {
      $set: { status: "failed", failure: error.status === 410 ? "account" : "save", finishedAt: new Date() },
    });
    throw error;
  }
  // The password and session version already changed atomically. A cleanup
  // failure must not tell someone to submit their new password a second time.
  const finishedAt = new Date();
  const results = await Promise.allSettled([
    PasswordReset.updateOne({ _id: id }, { $set: { status: "success", finishedAt } }),
    PasswordReset.updateMany({
      user: request.user, authVersion: request.authVersion, status: mongoose.trusted({ $in: ["pending", "verified"] }),
    }, { $set: { status: "superseded", finishedAt }, $unset: { codeHash: 1, grantHash: 1 } }),
    endPreviousSessions(request.user, request.authVersion),
  ]);
  if (results.some(result => result.status === "rejected")) console.error("[reset] Post-reset cleanup incomplete.");
}
