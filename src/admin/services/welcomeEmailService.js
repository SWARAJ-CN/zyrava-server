import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { adminEnv } from "../env.js";
import { users, welcomeEmails, toObjectId } from "../lib/collections.js";
import { AppError } from "../lib/async.js";
import { userActivity } from "./userActivity.js";
import { welcomeMailerSetup, deliveryFailure, validAddress, welcomePreview, WelcomeDeliveryError } from "./welcomeMail.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAYS = 10;
const INACTIVE_MS = DAYS * 24 * HOUR;
const projection = { email: 1, createdAt: 1, lastLoginAt: 1, lastSeenAt: 1 };
const { deliver, issue: setupIssue } = welcomeMailerSetup();

export function welcomeSettings() {
  const configured = Boolean(deliver && adminEnv.configured);
  return {
    configured, setupIssue: adminEnv.configured ? setupIssue ?? null : "admin_setup",
    automatic: configured && adminEnv.welcomeEmailAuto, days: DAYS, ...welcomePreview,
  };
}

function requireMailSetup() {
  const settings = welcomeSettings();
  if (!settings.configured) throw new WelcomeDeliveryError(settings.setupIssue);
}

export async function verifyWelcomeEmail() {
  requireMailSetup();
  try {
    await deliver({ verifyOnly: true, deliveryId: randomUUID() });
    return { verified: true };
  } catch (error) {
    throw deliveryFailure(error);
  }
}

export async function emailStates(ids) {
  if (!ids.length) return new Map();
  const rows = await welcomeEmails().find({ _id: { $in: ids } }).toArray();
  return new Map(rows.map((row) => [String(row._id), row]));
}

export function welcomeStatus(user, state, now) {
  let status = "ready";
  if (!validAddress(user.email)) status = "no_email";
  else if (state?.unsubscribedAt) status = "unsubscribed";
  else if (state?.leaseUntil > now) status = "sending";
  else if (state?.sentAt && now - state.sentAt <= MINUTE) status = "sent";
  else if (state?.unconfirmedAt && now - state.unconfirmedAt <= MINUTE) status = "checking";
  else if (state?.failedAt) status = "failed";
  return {
    status, sentAt: state?.sentAt ?? null, source: state?.source ?? null,
    issue: status === "failed" || status === "checking" ? state?.issue ?? null : null,
  };
}

export function dueForWelcome(lastSeenAt, state, now) {
  return lastSeenAt instanceof Date && now - lastSeenAt > INACTIVE_MS &&
    !state?.unsubscribedAt && !(state?.leaseUntil > now) && !(state?.retryAt > now) &&
    (!state?.sentAt || state.sentAt < lastSeenAt) &&
    (!state?.unconfirmedAt || state.unconfirmedAt < lastSeenAt);
}

// One document per account. The unique _id makes this a single atomic claim
// even for first sends, simultaneous manual clicks and multiple server replicas.
async function reserve(uid, lease, now, automaticSince) {
  const before = automaticSince ?? new Date(now.getTime() - MINUTE);
  try {
    const result = await welcomeEmails().updateOne({
      _id: uid,
      unsubscribedAt: null,
      leaseUntil: { $not: { $gt: now } },
      sentAt: { $not: { $gte: before } },
      unconfirmedAt: { $not: { $gte: before } },
      ...(automaticSince && { retryAt: { $not: { $gt: now } } }),
    }, {
      $set: { lease, leaseUntil: new Date(now.getTime() + 5 * MINUTE) },
    }, { upsert: true });
    return Boolean(result.matchedCount || result.upsertedCount);
  } catch (error) {
    if (error.code === 11000) return false;
    throw error;
  }
}

async function sendTo(uid, expectedEmail, automaticSince = null) {
  const source = automaticSince ? "automatic" : "manual";
  const lease = randomUUID();
  const now = new Date();
  if (!await reserve(uid, lease, now, automaticSince)) return null;
  const filter = { _id: uid, lease };
  const release = { lease: "", leaseUntil: "" };
  let started = false;
  try {
    // A long scan or an open confirmation dialog can be stale. Resolve the
    // address from MongoDB again, and never mail a changed or deleted account.
    const user = await users().findOne({ _id: uid }, { projection });
    const to = validAddress(user?.email);
    if (!to || to !== expectedEmail) return null;
    if (automaticSince) {
      const activity = await userActivity([user]);
      const current = activity.get(String(uid)).lastSeenAt;
      if (!dueForWelcome(current, null, now) || +current !== +automaticSince) return null;
    }
    const claimed = await welcomeEmails().findOne({ ...filter, unsubscribedAt: null, leaseUntil: { $gt: new Date() } });
    if (!claimed) return null;
    const deliveryId = automaticSince
      ? createHash("sha256").update(`welcome/${uid}/${to}/${+automaticSince}`).digest("hex")
      : lease;

    started = true;
    try {
      await deliver({ id: String(uid), to, deliveryId });
    } catch (error) {
      const failure = deliveryFailure(error);
      const failedAt = new Date();
      // An interrupted acknowledgement can follow a successful SMTP send.
      // Require manual review instead of automatically mailing that absence twice.
      await welcomeEmails().updateOne(filter, {
        $set: {
          failedAt, issue: failure.issue, retryAt: new Date(+failedAt + 6 * HOUR),
          ...(failure.issue === "unconfirmed" && { unconfirmedAt: failedAt }),
        },
        $unset: release,
      });
      console.warn(`[admin] Welcome email (${source}): ${failure.issue}`);
      throw failure;
    }
    const sentAt = new Date();
    const result = await welcomeEmails().updateOne(filter, {
      $set: { sentAt, source },
      $unset: { ...release, failedAt: "", retryAt: "", issue: "", unconfirmedAt: "" },
    });
    if (!result.matchedCount) throw new AppError(503, "Could not save the sending status.");
    return { sentAt, source };
  } finally {
    // A cancelled send can release its claim immediately. If delivery already
    // started and the status write failed, leave the lease in place.
    if (!started) await welcomeEmails().updateOne(filter, { $unset: release });
  }
}

export async function sendWelcomeEmail(id, expectedEmail) {
  const uid = toObjectId(id, "user id");
  requireMailSetup();
  const user = await users().findOne({ _id: uid }, { projection });
  if (!user) throw new AppError(404, "That account no longer exists.");
  const address = validAddress(user.email);
  if (!address) throw new AppError(422, "This account has no email address.");
  if (address !== expectedEmail) throw new AppError(409, "The address has changed.");
  const result = await sendTo(uid, expectedEmail);
  if (!result) throw new AppError(409, "Check the latest email status before sending.");
  return result;
}

export async function sendDueWelcomeEmails(signal) {
  if (!welcomeSettings().automatic) return;
  const cutoff = new Date(Date.now() - INACTIVE_MS);
  let after;
  while (!signal?.aborted) {
    const rows = await users().find({
      ...(after && { _id: { $gt: after } }),
      email: { $type: "string" },
      // Older accounts may only have a login or a listening timestamp.
      // The final eligibility check still requires a real activity date.
      createdAt: { $not: { $gte: cutoff } },
      lastLoginAt: { $not: { $gte: cutoff } },
      lastSeenAt: { $not: { $gte: cutoff } },
    }, { projection }).sort({ _id: 1 }).limit(80).toArray();
    if (!rows.length) return;
    after = rows.at(-1)._id;
    const states = await emailStates(rows.map((user) => user._id));
    const now = new Date();
    const candidates = rows.filter((user) => {
      const state = states.get(String(user._id));
      return validAddress(user.email) && !state?.unsubscribedAt && !(state?.sentAt >= cutoff) &&
        !(state?.leaseUntil > now) && !(state?.retryAt > now);
    });
    const activity = await userActivity(candidates, now);
    for (const user of candidates) {
      if (signal?.aborted) return;
      const id = String(user._id);
      const last = activity.get(id).lastSeenAt;
      if (!dueForWelcome(last, states.get(id), now)) continue;
      try {
        await sendTo(user._id, validAddress(user.email), last);
      } catch (error) {
        if (!(error instanceof WelcomeDeliveryError)) throw error;
        // Do not try the entire contact list during a provider outage.
        if (error.issue !== "smtp_recipient") return;
      }
      await delay(1000, undefined, { signal });
    }
  }
}

export function startWelcomeEmailWorker() {
  if (!welcomeSettings().automatic) return () => {};
  const controller = new AbortController();
  let running;
  function tick() {
    if (running || controller.signal.aborted) return;
    running = sendDueWelcomeEmails(controller.signal)
      .catch(() => {
        if (!controller.signal.aborted) console.warn("[admin] Welcome emails will retry on the next check.");
      })
      .finally(() => { running = null; });
  }
  tick(); // Catch up on startup, including when a sleeping service wakes up.
  const timer = setInterval(tick, HOUR);
  timer.unref();
  return () => {
    controller.abort();
    clearInterval(timer);
    // Let a provider response finish recording before MongoDB disconnects.
    return running;
  };
}
