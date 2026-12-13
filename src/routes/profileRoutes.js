import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { verifyCsrf } from "../middleware/csrf.js";
import { validate } from "../middleware/validate.js";
import { chatRequestLimiter } from "../middleware/rateLimit.js";
import { asyncHandler, AppError } from "../utils/http.js";
import { User } from "../models/User.js";
import { MediaUpload } from "../models/MediaUpload.js";
import { claimUpload } from "../services/mediaService.js";
import { nameField, emailField } from "../validators/auth.js";
import { broadcastAll } from "../realtime/rooms.js";
import { visibleOnlineIds } from "../services/communityService.js";
import { findUser, updateAccountSettings } from "../services/authService.js";
const settingsSchema = z.object({
  body: z
    .object({
      name: nameField.optional(),
      email: emailField.optional(),
      currentPassword: z.string().min(1).max(72).optional(),
      hidePublicProfile: z.boolean().optional(),
      hideFromChat: z.boolean().optional(),
    })
    .strict()
    .refine(
      (body) => Object.keys(body).some((key) => key !== "currentPassword"),
      "Choose a setting to update.",
    ),
  query: z.object({}).strict(),
  params: z.object({}).strict(),
});
const schema = z.object({
  body: z
    .object({
      uploadId: z
        .string()
        .regex(/^[a-f\d]{24}$/i)
        .nullable(),
    })
    .strict(),
  query: z.object({}).strict(),
  params: z.object({}).strict(),
});
export const profileRoutes = Router();
profileRoutes.post(
  "/settings",
  requireAuth,
  verifyCsrf,
  chatRequestLimiter,
  validate(settingsSchema),
  asyncHandler(async (req, res) => {
    const changes = req.valid.body;
    const user = await updateAccountSettings(req.userId, changes);
    if (
      changes.hidePublicProfile !== undefined ||
      changes.hideFromChat !== undefined
    ) {
      void visibleOnlineIds()
        .then((online) => broadcastAll("presence:init", { online }))
        .catch(() => {});
    }
    broadcastAll("people:changed", {});
    res.json({ user });
  }),
);

profileRoutes.post(
  "/avatar",
  requireAuth,
  verifyCsrf,
  chatRequestLimiter,
  validate(schema),
  asyncHandler(async (req, res) => {
    const { uploadId } = req.valid.body;
    if (
      uploadId &&
      (await User.findById(req.userId).select("avatar").lean())?.avatar?.id ===
        uploadId
    ) {
      res.json({ user: await findUser(req.userId) });
      return;
    }
    const upload = uploadId
      ? await claimUpload(req.userId, uploadId, "avatar", req.userId)
      : null;
    let previous;
    try {
      previous = await User.findByIdAndUpdate(req.userId, {
        $set: {
          avatar: upload?.attachment ?? null,
          googlePhotoDisabled: !upload,
        },
      });
      if (!previous) throw new AppError(404, "Account not found.");
    } catch (error) {
      if (upload)
        await MediaUpload.updateOne(
          { _id: upload._id, usedBy: upload.usedBy },
          { $set: { usedBy: null } },
        );
      throw error;
    }
    if (previous.avatar?.id)
      await MediaUpload.updateOne(
        { _id: previous.avatar.id, owner: req.userId },
        { $set: { usedBy: null, expiresAt: new Date() } },
      );
    broadcastAll("people:changed", {});
    res.json({ user: await findUser(req.userId) });
  }),
);
