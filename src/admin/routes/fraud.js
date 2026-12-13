import mongoose from "mongoose";
import { Router } from "express";
import { z } from "zod";
import { ChatReport } from "../../models/ChatReport.js";
import { validate } from "../../middleware/validate.js";
import { asyncHandler, AppError } from "../../utils/http.js";
import { reputationStatus } from "../../moderation/reputation.js";
import { mediaStatus } from "../../moderation/media.js";

export const fraudRoutes = Router();
const filter = validate(z.object({ query: z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  status: z.enum(["open", "reviewed", "all"]).default("all"),
}).strict() }));
fraudRoutes.get("/", filter, asyncHandler(async (req, res) => {
  const { page, status } = req.valid.query;
  const limit = 15;
  const where = status === "all" ? {} : { reviewedAt: status === "open" ? null : mongoose.trusted({ $ne: null }) };
  const [rows, total, open, count] = await Promise.all([
    ChatReport.find(where).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit)
      .select("sender category signal source conversation createdAt reviewedAt")
      .populate("sender", "name email").lean(),
    ChatReport.countDocuments(where), ChatReport.countDocuments({ reviewedAt: null }), ChatReport.countDocuments(),
  ]);
  res.json({ rows, open, count, total, limit, pages: Math.ceil(total / limit),
    links: reputationStatus(), media: mediaStatus() });
}));

fraudRoutes.post("/:id/review", validate(z.object({
  params: z.object({ id: z.string().regex(/^[a-f0-9]{24}$/i) }),
  body: z.object({ reviewed: z.boolean() }).strict(),
})), asyncHandler(async (req, res) => {
  const result = await ChatReport.updateOne({ _id: req.valid.params.id },
    { $set: { reviewedAt: req.valid.body.reviewed ? new Date() : null } });
  if (!result.matchedCount) throw new AppError(404, "Report no longer available.");
  res.sendStatus(204);
}));
