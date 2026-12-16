import mongoose from "mongoose";
import { Session } from "../models/Session.js";
import { PushDevice } from "../models/PushDevice.js";
import { getIo } from "../realtime/rooms.js";
import { lookupIp } from "../admin/lib/geo.js";
import { parseUserAgent } from "../admin/lib/ua.js";

export function deviceContext({ userAgent, ip, model }) {
  return { ...(userAgent && { userAgent }), ...(ip && { ip }), ...(model && { model }) };
}

export async function recordSessionActivity(user, id, meta, report) {
  const observed = lookupIp(meta.ip);
  const updates = deviceContext(meta);
  if (!observed.coordinates && report?.sessionId === String(id) &&
      typeof report.publicIp === "string" && report.publicIp.length <= 45) {
    const candidate = lookupIp(report.publicIp);
    if (candidate.addressType === "public") {
      updates.displayNetwork = { publicIp: candidate.ip, observedIp: observed.ip, checkedAt: new Date() };
    }
  }
  const row = await Session.findOneAndUpdate({ user, _id: id }, { $set: updates }, { returnDocument: "after" })
    .select("displayNetwork").lean();
  const recent = row?.displayNetwork;
  const needsPublicIp = Boolean(row && !observed.coordinates && !(recent?.checkedAt &&
    recent.observedIp === observed.ip && Date.now() - recent.checkedAt.getTime() < 15 * 60_000));
  return { sessionId: String(id), needsPublicIp };
}

export async function listSessionDevices(user, currentId, authVersion) {
  const rows = await Session.find({ user,
    authVersion: authVersion || mongoose.trusted({ $in: [0, null] }),
    expiresAt: mongoose.trusted({ $gt: new Date() }),
  }).select("userAgent model ip displayNetwork signedInAt createdAt updatedAt").sort({ updatedAt: -1, _id: -1 }).lean();
  return rows.map(row => {
    const ua = parseUserAgent(row.userAgent);
    const observed = lookupIp(row.ip);
    const fallback = !observed.coordinates && row.displayNetwork?.publicIp &&
      row.displayNetwork.observedIp === observed.ip ? lookupIp(row.displayNetwork.publicIp) : null;
    const geo = fallback?.coordinates || (!observed.country && fallback?.country) ? fallback : observed;
    const firstRecordedAt = row.createdAt ?? row._id.getTimestamp?.();

    const model = row.model || ua.model;
    return {
      id: String(row._id), current: String(row._id) === currentId,
      device: ua.device, model: model && model !== "K" ? model : null,
      browser: ua.browser, browserVersion: ua.browserVersion, os: ua.os,
      signedInAt: row.signedInAt ?? null, firstRecordedAt, lastActiveAt: row.updatedAt ?? firstRecordedAt,
      coordinates: geo.coordinates, accuracyKm: geo.accuracyKm,
      ip: geo.ip, location: [geo.city, geo.region, geo.countryName].filter(Boolean).join(", ") || null,
    };
  });
}

export async function endSessionConnections(user, id) {
  const room = getIo()?.in(`session:${user}:${id}`);
  room?.emit("session:revoked");
  room?.disconnectSockets(true);
  await PushDevice.deleteMany({ user, sessionId: id });
}

export async function revokeSessionDevice(user, id) {
  // Keep retries idempotent and scope both operations to this account.
  await Session.deleteOne({ _id: id, user });
  await endSessionConnections(user, id);
}

export async function endPreviousSessions(user, previousVersion) {
  // A fresh login may already exist. Only clean up the old sessions.
  const filter = { user, $or: [{ authVersion: mongoose.trusted({ $lte: previousVersion }) }, { authVersion: null }] };
  const sessions = await Session.find(filter).select("_id").lean();
  await Session.deleteMany(filter);
  await Promise.all(sessions.map(({ _id }) => endSessionConnections(user, _id)));
}
