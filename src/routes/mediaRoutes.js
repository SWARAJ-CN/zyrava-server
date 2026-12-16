import { cancelChatCheck, chatCheckProgress, completeChatCheck } from "../moderation/jobs.js";
import { Router } from "express";
import { z } from "zod";
import rateLimit from "express-rate-limit";
import { requireAuth } from "../middleware/auth.js";
import { verifyCsrf } from "../middleware/csrf.js";
import { validate } from "../middleware/validate.js";
import { asyncHandler, AppError } from "../utils/http.js";
import { assertCommunityUser } from "../services/accountExperience.js";
import { authorizeConversation } from "../services/communityService.js";
import * as media from "../services/mediaService.js";
const id = z.string().regex(/^[a-f\d]{24}$/i);
const envelope = (body) =>
  z.object({
    body,
    query: z.object({}).strict(),
    params: z.object({}).strict(),
  });
export const uploadSchema = envelope(
  z
    .object({
      purpose: z.enum(["chat", "avatar"]),
      kind: z.enum(["image", "video", "audio"]),
      conversation: id.optional(),
      name: z.string().trim().min(1).max(120),
      size: z.number().int().positive().max(media.CHAT_MEDIA_MAX_BYTES),
    })
    .strict()
    .refine(
      (v) =>
        v.purpose === "avatar"
          ? v.kind === "image" && !v.conversation
          : !!v.conversation,
      "Choose a conversation or profile photo.",
    ),
);
const reference = envelope(z.object({ uploadId: id }).strict());
export const mediaRoutes = Router();
mediaRoutes.use(requireAuth, verifyCsrf);

// A long video may take several 8-second completion polls. Give those
// requests their own budget, keeping the grant and cleanup paths available.
const perAccount = (limit) =>
  rateLimit({
    windowMs: 60000,
    limit,
    keyGenerator: (req) => req.userId,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many uploads. Please wait a minute." },
  });
const grants = perAccount(30);
const completions = perAccount(90);
const discards = perAccount(30);

mediaRoutes.post(
  "/sign",
  grants,
  validate(uploadSchema),
  asyncHandler(async (req, res) => {
    if (req.valid.body.purpose === "chat") {
      await assertCommunityUser(req.userId);
      await authorizeConversation(req.userId, req.valid.body.conversation);
    }
    res.json(await media.beginUpload(req.userId, req.valid.body));
  }),
);
mediaRoutes.post(
  "/renew",
  grants,
  validate(reference),
  asyncHandler(async (req, res) => {
    const row = await media.ownedUpload(req.userId, req.valid.body.uploadId);
    if (row.purpose !== "chat" || row.usedBy || row.attachment)
      throw new AppError(409, "This upload is no longer pending.");
    await assertCommunityUser(req.userId);
    await authorizeConversation(req.userId, row.conversation);
    res.json(media.signedGrant(row));
  }),
);
mediaRoutes.post(
  "/complete",
  completions,
  validate(reference),
  asyncHandler(async (req, res) => {
    const row = await media.ownedUpload(req.userId, req.valid.body.uploadId);
    if (row.purpose === "chat") {
      await assertCommunityUser(req.userId);
      await authorizeConversation(req.userId, row.conversation);
    }
    if (row.usedBy)
      throw new AppError(409, "This upload has already been used.");
    const owner = req.userId;
    const uploadId = String(row._id);
    // A suspended tab can miss the short-lived queue result. The database
    // approval is authoritative and was just checked for this sender/thread.
    const completed = media.completedAttachment(row);
    if (completed) return res.json({ attachment: completed });
    const finish = () => media.finishUpload(owner, uploadId);
    const attachment =
      row.purpose === "chat"
        ? await completeChatCheck(uploadId, finish, owner)
        : await finish();
    if (!attachment) return res.status(202).json(chatCheckProgress(uploadId, owner));
    res.json({ attachment });
  }),
);
mediaRoutes.post(
  "/discard",
  discards,
  validate(reference),
  asyncHandler(async (req, res) => {
    cancelChatCheck(req.valid.body.uploadId.toLowerCase(), req.userId);
    await media.discardUpload(req.userId, req.valid.body.uploadId);
    res.json({ ok: true });
  }),
);
