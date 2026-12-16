import { database } from "../../config/db.js";
import { isOnline } from "../../realtime/presence.js";
import { historyEvents, likedSongs, playlists, sessions } from "../lib/collections.js";

function latest(...times) {
  const stamps = times.filter((value) => value instanceof Date && Number.isFinite(value.getTime()));
  return stamps.length ? new Date(Math.max(...stamps)) : null;
}

// The Users table and the reminder job must agree. An unexpired refresh token
// alone doesn't mean a listener used the app. Ignore anonymous visits and
// background writes such as push delivery, read receipts and our own emails.
export async function userActivity(rows, now = new Date()) {
  const result = new Map();
  if (!rows.length) return result;
  const ids = rows.map((user) => user._id);
  for (const user of rows) {
    result.set(String(user._id), {
      lastSeenAt: latest(user.createdAt, user.lastLoginAt, user.lastSeenAt),
      sessionCount: 0, activeSessions: 0, likedCount: 0, playlistCount: 0, eventCount: 0,
    });
  }

  // One indexed match per collection for the whole page. Combine freshness
  // and counts in the same pass, without fetching any songs or chat content.
  async function collect(collection, date, countKey, owner = "user") {
    const sessionStats = countKey === "sessionCount";
    const stats = await collection.aggregate([
      { $match: { [owner]: { $in: ids } } },
      ...(sessionStats ? [{ $sort: { updatedAt: -1, createdAt: -1 } }] : []),
      { $group: {
        _id: "$" + owner,
        last: { $max: date },
        ...(countKey && { [countKey]: { $sum: 1 } }),
        ...(sessionStats && {
          ip: { $first: "$ip" },
          userAgent: { $first: "$userAgent" },
          activeSessions: { $sum: { $cond: [{ $gt: ["$expiresAt", now] }, 1, 0] } },
        }),
      } },
    ]).toArray();
    for (const { _id, last, ...counts } of stats) {
      const item = result.get(String(_id));
      Object.assign(item, counts);
      item.lastSeenAt = latest(item.lastSeenAt, last);
    }
  }

  const updated = { $ifNull: ["$updatedAt", "$createdAt"] };
  await Promise.all([
    collect(sessions(), { $max: ["$updatedAt", "$signedInAt", "$createdAt"] }, "sessionCount"),
    collect(historyEvents(), "$at", "eventCount"),
    collect(likedSongs(), updated, "likedCount"),
    collect(playlists(), updated, "playlistCount"),
    collect(database().collection("link_searches"), "$createdAt"),
    collect(database().collection("messages"), "$createdAt", null, "from"),
    collect(database().collection("pushdevices"), "$lastActive"),
  ]);
  for (const [id, stats] of result) {
    if (isOnline(id)) stats.lastSeenAt = now;
  }
  return result;
}
