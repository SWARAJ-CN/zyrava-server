import { notifyUser, notifyOnline } from "../services/pushService.js";
import { broadcastAll, emitToUser, emitToUsers } from "./rooms.js";
import {
  conversationSummaryFor, messageViewFor,
  personView, publiclyVisibleIds,
} from "../services/communityService.js";
import { isOnline, onlineUserIds } from "./presence.js";

const asId = (value) => String(value ?? "");

/**
 * The named pushes the REST controllers fire after a successful write, so a
 * route never has to know about rooms or socket ids — and a failed emit can
 * never turn a saved message into a failed request.
 *
 * Every payload is built per viewer rather than shared: `person()` and the
 * `mine` flag are both point-of-view facts, and sending the sender's version to
 * the receiver would label the wrong messages as theirs.
 */

// Reconnects often arrive together. Combine their visibility lookup and, for
// bursts, broadcast one ordinary snapshot instead of one event per listener.
// Serialize reads so a slow earlier snapshot cannot overwrite a newer one.
const opening = new Set();
const changes = new Map();
let scheduled = false;

function schedulePresence() {
  if (scheduled) return;
  scheduled = true;
  setTimeout(() => {
    flushPresence().catch(() => console.warn("[community] Presence refresh unavailable.")).finally(() => {
      scheduled = false;
      if (opening.size || changes.size) schedulePresence();
    });
  }, 120).unref();
}

export function presenceSnapshot(socket) {
  opening.add(socket);
  schedulePresence();
}

export function presenceChanged(userId, lastSeenAt) {
  changes.set(asId(userId), lastSeenAt?.toISOString() ?? null);
  schedulePresence();
}

async function flushPresence() {
  const tabs = [...opening];
  const pending = new Map(changes);
  opening.clear();
  changes.clear();
  const bulk = pending.size > 8;
  const ids = new Set(pending.keys());
  if (tabs.length || bulk) for (const id of onlineUserIds()) ids.add(id);
  // Use the same profile visibility rules for snapshots, arrivals and departures.
  const visible = await publiclyVisibleIds([...ids]);
  const changed = visible.filter(id => pending.has(id));
  const arrivals = changed.filter(isOnline);
  if (arrivals.length) void notifyOnline(arrivals).catch(() => console.warn("[push] Presence notice unavailable."));
  if (bulk && changed.length) {
    const left = Object.fromEntries(changed.filter(id => !isOnline(id)).map(id => [id, pending.get(id)]));
    broadcastAll("presence:init", { online: visible.filter(isOnline), left });
    return;
  }
  if (tabs.length) {
    const online = visible.filter(isOnline);
    for (const socket of tabs) if (socket.connected) socket.emit("presence:init", { online });
  }
  for (const userId of changed) {
    broadcastAll("presence:update", { userId, online: isOnline(userId), lastSeenAt: pending.get(userId) });
  }
}

/** The request as its target reads it: incoming, and showing the sender. */
export async function requestReceived(targetId, request, senderId, newlyRequested) {
  if (!newlyRequested) return;
  const sender = await personView(senderId);
  if (!sender) return;
  const id = asId(request._id ?? request.id);
  void notifyUser(targetId, { kind: "request", title: sender.name, body: "New chat request", tag: "request-" + id })
    .catch(() => console.warn("[push] Chat request notice unavailable."));
  emitToUser(targetId, "request:received", {
    request: {
      id,
      direction: "incoming",
      status: "pending",
      createdAt: request?.createdAt,
      user: sender,
    },
  });
}

export function requestResolved(targetId, requestId, accepted) {
  emitToUser(targetId, "request:resolved", {
    requestId: asId(requestId),
    status: accepted ? "accepted" : "declined",
  });
}

/** Each side of a brand-new thread gets its own view of it. */
export async function conversationOpened(memberIds, conversationId) {
  for (const memberId of memberIds) {
    const conversation = await conversationSummaryFor(memberId, conversationId);
    if (conversation) emitToUser(memberId, "conversation:new", { conversation });
  }
}

function messagePreview(message) {
  if (message.viewOnce) return "View-once message";
  const text = message.text?.trim();
  // Stickers are stored as a label and a source URL for legacy clients.
  if (/^[^\n]+ sticker\nhttps:\/\/(?:ttstickers\.pro|mssgs-stickers\.com|raw\.githubusercontent\.com|fonts\.gstatic\.com)\/\S+$/.test(text)) return "Sticker";
  if (text) return Array.from(text).slice(0, 120).join("");
  return { image: "Sent a photo", video: "Sent a video", audio: "Sent audio" }[message.attachment?.kind] ?? "New message";
}

export async function messageDelivered(senderId, memberIds, message, senderName) {
  for (const memberId of memberIds) {
    const view = message.reply ? await messageViewFor(memberId, message.conversationId, message.id) : { ...message, mine: asId(memberId) === asId(senderId) };
    if (view) {
      emitToUser(memberId, "message:new", { message: view, senderName });
      if (asId(memberId) !== asId(senderId)) {
        void notifyUser(memberId, {
          kind: "message", title: senderName || "A listener",
          body: messagePreview(view), tag: "chat-" + message.conversationId,
        })
          .catch(() => console.warn("[push] Message notice unavailable."));
      }
    }
  }
}

export async function conversationUpdated(memberIds, conversationId) {
  for (const memberId of memberIds) {
    const conversation = await conversationSummaryFor(memberId, conversationId);
    if (conversation) emitToUser(memberId, "conversation:update", { conversation });
  }
}

export function conversationRead(memberIds, conversationId, readerId, receipt) {
  emitToUsers(memberIds, "conversation:read", {
    conversationId: asId(conversationId),
    readerId: asId(readerId),
    messageIds: receipt.messageIds,
    unread: receipt.unread,
  });
}
