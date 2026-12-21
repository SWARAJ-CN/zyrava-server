import { asyncHandler } from "../utils/http.js";
import * as community from "../services/communityService.js";
import * as actions from "../services/chatActions.js";
import { emitToUsers, emitToUser } from "../realtime/rooms.js";
import * as push from "../realtime/emit.js";

/**
 * Reads answer from the token's own account, exactly like the library router.
 * Writes are REST on purpose — they keep the CSRF header, the validators and
 * the rate limits — and each one ends with a socket push so every live tab of
 * the pair learns about it without polling.
 */

export const summary = asyncHandler(async (req, res) => {
  res.json(await community.summary(req.userId));
});

// One authenticated read on connect instead of three separate handshakes
// with the API. Keep the individual reads available to existing clients.
export const inbox = asyncHandler(async (req, res) => {
  const [conversations, requests, summary] = await Promise.all([
    community.listConversations(req.userId),
    community.listRequests(req.userId),
    community.summary(req.userId),
  ]);
  res.json({ conversations, requests, summary });
});

export const people = asyncHandler(async (req, res) => {
  res.json({ people: await community.listPeople(req.userId, req.valid.query.q) });
});

export const requests = asyncHandler(async (req, res) => {
  res.json(await community.listRequests(req.userId));
});

export const conversations = asyncHandler(async (req, res) => {
  res.json({ conversations: await community.listConversations(req.userId) });
});

export const messages = asyncHandler(async (req, res) => {
  const { conversationId, before } = req.valid.query;
  res.json({ messages: await community.listMessages(req.userId, conversationId, before) });
});

export const sendRequest = asyncHandler(async (req, res) => {
  const targetId = req.valid.body.userId;
  const result = await community.sendRequest(req.userId, targetId);

  if (result.status === "pending") {
    await push.requestReceived(
      targetId,
      { _id: result.request.id, createdAt: result.request.createdAt },
      req.userId, result.newlyRequested
    );
  } else if (result.conversation) {
    // Mutual ask: both sides gain the thread at the same moment.
    await push.conversationOpened([req.userId, targetId], result.conversation.id);
  }

  res.status(result.status === "accepted" ? 200 : 201).json(result);
});

export const cancelRequest = asyncHandler(async (req, res) => {
  const { requestId } = req.valid.body;
  const request = await community.cancelRequest(req.userId, requestId);
  if (request) {
    emitToUsers([req.userId, request.to], "request:canceled", { requestId, recipientId: String(request.to) });
  }
  res.json({ canceled: Boolean(request) });
});

export const respondRequest = asyncHandler(async (req, res) => {
  const { requestId, accept } = req.valid.body;
  const result = await community.respondRequest(req.userId, requestId, accept);

  if (result.from) {
    await push.requestResolved(result.from, requestId, accept);
    if (accept && result.conversation) {
      const requesterId = result.from;
      await push.conversationOpened([req.userId, requesterId], result.conversation.id);
    }
  }

  res.json(result);
});

export const sendMessage = asyncHandler(async (req, res) => {
  const { conversationId, text, clientId, attachmentId, replyTo, viewOnce } = req.valid.body;
  const result = await community.sendMessage(req.userId, conversationId, text, clientId, attachmentId, replyTo, viewOnce);

  if (!result.duplicate) {
    await push.messageDelivered(req.userId, result.memberIds, result.message, result.senderName);
    await push.conversationUpdated(result.memberIds, result.conversationId);
  }

  res.status(result.duplicate ? 200 : 201).json({ message: result.message });
});

export const markRead = asyncHandler(async (req, res) => {
  const { conversationId, messageIds } = req.valid.body;
  const result = await community.markRead(req.userId, conversationId, messageIds);
  const memberIds = await community.conversationAudience(conversationId);
  push.conversationRead(memberIds, conversationId, req.userId, result);
  res.json(result);
});

const messageAction = handler => asyncHandler(async (req, res) => {
  const result = await handler(req.userId, req.valid.body);
  if (result.removed) emitToUser(req.userId, "message:removed", { conversationId: result.conversationId, messageId: result.messageId });
  else for (const memberId of result.memberIds) {
    const message = await community.messageViewFor(memberId, result.conversationId, result.message.id);
    if (message) emitToUser(memberId, "message:changed", { message });
  }
  await push.conversationUpdated(result.memberIds, result.conversationId);
  res.json(result.removed ? { removed: true, messageId: result.messageId } : { message: result.message });
});
export const editMessage = messageAction(actions.editMessage);
export const deleteMessage = messageAction(actions.deleteMessage);
export const reactToMessage = messageAction(actions.reactToMessage);
export const clearChat = asyncHandler(async (req, res) => {
  const result = await actions.clearChat(req.userId, req.valid.body.conversationId);
  emitToUser(req.userId, "conversation:cleared", result);
  await push.conversationUpdated([req.userId], result.conversationId);
  res.json(result);
});
export const removeContact = asyncHandler(async (req, res) => {
  const result = await actions.removeContact(req.userId, req.valid.body.conversationId);
  emitToUser(req.userId, "contact:removed", result);
  res.json(result);
});
export const blockChat = asyncHandler(async (req, res) => {
  const result = await actions.blockChat(req.userId, req.valid.body.conversationId, req.valid.body.blocked);
  emitToUsers(result.memberIds, "typing", { conversationId: result.conversationId, userId: req.userId, isTyping: false });
  await push.conversationUpdated(result.memberIds, result.conversationId);
  res.json({ conversation: await community.conversationSummaryFor(req.userId, result.conversationId) });
});
