import { notifyUser, notifyOnline } from "../services/pushService.js";
import { broadcastAll, emitToUser, emitToUsers } from "./rooms.js";
import {
  conversationSummaryFor, messageViewFor,
  personView, publiclyVisible, visibleOnlineIds,
} from "../services/communityService.js";
import { isOnline } from "./presence.js";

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

/** What is already online when this tab opens, so the lists start truthful. */
export async function presenceSnapshot(socket) {
  socket.emit("presence:init", { online: await visibleOnlineIds() });
}

/** Tell the room that a listener came or went. */
export async function presenceChanged(userId, lastSeenAt) {
  if (!await publiclyVisible(userId)) return;
  const online = isOnline(userId);
  if (online) void notifyOnline(userId).catch(() => console.warn("[push] Presence notice unavailable."));
  broadcastAll("presence:update", {
    userId: asId(userId),
    online,
    lastSeenAt: lastSeenAt ? new Date(lastSeenAt).toISOString() : null,
  });
}

/** The request as its target reads it: incoming, and showing the sender. */
export async function requestReceived(targetId, request, senderId, newlyRequested) {
  const sender = await personView(senderId);
  if (!sender) return;
  if (newlyRequested) {
    void notifyUser(targetId, { kind: "request", body: "You have a new chat request.", tag: "request-" + request._id })
      .catch(() => console.warn("[push] Chat request notice unavailable."));
  }
  emitToUser(targetId, "request:received", {
    request: {
      id: asId(request?._id ?? request?.id),
      direction: "incoming",
      status: "pending",
      createdAt: request?.createdAt,
      user: sender,
    },
  });
}

export function requestResolved(targetId, requestId, accepted) {
  if (accepted) {
    void notifyUser(targetId, { kind: "request", body: "Your chat request was accepted.", tag: "request-" + requestId })
      .catch(() => console.warn("[push] Chat request notice unavailable."));
  }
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

export async function messageDelivered(senderId, memberIds, message) {
  for (const memberId of memberIds) {
    const view = message.reply ? await messageViewFor(memberId, message.conversationId, message.id) : { ...message, mine: asId(memberId) === asId(senderId) };
    if (view) {
      emitToUser(memberId, "message:new", { message: view });
      if (asId(memberId) !== asId(senderId)) {
        void notifyUser(memberId, { kind: "message", body: "You have a new chat message.", tag: "chat-" + message.conversationId })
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
