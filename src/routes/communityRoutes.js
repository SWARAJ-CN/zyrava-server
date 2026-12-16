import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { openOnce, streamOnce, closeOnce } from "../controllers/viewOnceController.js";
import { verifyCsrf } from "../middleware/csrf.js";
import { chatReadLimiter, chatRequestLimiter, chatSendLimiter } from "../middleware/rateLimit.js";
import { validate } from "../middleware/validate.js";
import {
  openMediaSchema, conversationActionSchema, blockSchema, editMessageSchema, deleteMessageSchema, reactMessageSchema,
  conversationsSchema,
  cancelRequestSchema,
  markReadSchema,
  messagesSchema,
  peopleSchema,
  requestsSchema,
  respondSchema,
  sendMessageSchema,
  sendRequestSchema,
  summarySchema,
} from "../validators/community.js";
import * as communityController from "../controllers/communityController.js";
import { assertCommunityUser } from "../services/accountExperience.js";
import { asyncHandler } from "../utils/http.js";

export const communityRoutes = Router();

/** Chat belongs to a signed-in listener; there is no public thread. */
// Native media elements present the short-lived cookie issued by the authenticated open.
communityRoutes.get("/view-once/:id/:nonce", streamOnce);
communityRoutes.post("/view-once/:id/:nonce/end", closeOnce);
communityRoutes.use(requireAuth);
communityRoutes.use(asyncHandler(async (req, _res, next) => {
  await assertCommunityUser(req.userId);
  next();
}));

// Writes are POST-only with the verb in the path, the same contract the library
// router uses, so no CORS method widening and no preflight is needed.
communityRoutes.get("/summary", validate(summarySchema), communityController.summary);
communityRoutes.get("/inbox", chatReadLimiter, validate(conversationsSchema), communityController.inbox);
communityRoutes.get("/people", validate(peopleSchema), communityController.people);
communityRoutes.get("/requests", validate(requestsSchema), communityController.requests);
communityRoutes.get(
  "/conversations",
  validate(conversationsSchema),
  communityController.conversations
);
communityRoutes.get("/messages", validate(messagesSchema), communityController.messages);

communityRoutes.post(
  "/request",
  verifyCsrf,
  chatRequestLimiter,
  validate(sendRequestSchema),
  communityController.sendRequest
);
communityRoutes.post(
  "/request/cancel",
  verifyCsrf,
  chatRequestLimiter,
  validate(cancelRequestSchema),
  communityController.cancelRequest
);
communityRoutes.post(
  "/respond",
  verifyCsrf,
  chatRequestLimiter,
  validate(respondSchema),
  communityController.respondRequest
);
communityRoutes.post(
  "/message",
  verifyCsrf,
  chatSendLimiter,
  validate(sendMessageSchema),
  communityController.sendMessage
);
communityRoutes.post(
  "/read",
  verifyCsrf,
  chatReadLimiter,
  validate(markReadSchema),
  communityController.markRead
);

for (const [path, schema, handler] of [
  ["/message/open", openMediaSchema, openOnce],
  ["/message/edit", editMessageSchema, communityController.editMessage],
  ["/message/delete", deleteMessageSchema, communityController.deleteMessage],
  ["/message/react", reactMessageSchema, communityController.reactToMessage],
  ["/contact/remove", conversationActionSchema, communityController.removeContact],
  ["/clear", conversationActionSchema, communityController.clearChat],
  ["/block", blockSchema, communityController.blockChat],
]) communityRoutes.post(path, verifyCsrf, chatSendLimiter, validate(schema), handler);
