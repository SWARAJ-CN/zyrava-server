import { Router } from "express";
import { z } from "zod";
import { resetPolicy } from "../../config/passwordReset.js";
import { validate } from "../../middleware/validate.js";
import { PasswordReset } from "../../models/PasswordReset.js";
import { mailIssueCodes } from "../../services/mailTransport.js";
import { verifyResetEmailConnection } from "../../services/passwordReset.js";
import { asyncHandler } from "../lib/async.js";
import { escapeRegex } from "../lib/collections.js";
import { mailConnectionCheck } from "../lib/mail.js";

const schema = z.object({
  query: z.object({
    page: z.coerce.number().int().min(1).max(100000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    status: z.enum(["all", "pending", "verified", "success", "failed", "expired", "superseded"]).default("all"),
    q: z.string().trim().max(254).default(""),
  }).strict(),
});

export const otpRequestRoutes = Router();

otpRequestRoutes.post("/check", mailConnectionCheck(verifyResetEmailConnection));

otpRequestRoutes.get("/", validate(schema), asyncHandler(async (req, res) => {
  const { page, limit, q, status } = req.valid.query;
  const now = new Date();
  const search = new RegExp(escapeRegex(q), "i");
  const [result] = await PasswordReset.aggregate([
    { $match: { createdAt: { $gte: new Date(+now - resetPolicy.historyDays * 86_400_000) } } },
    { $sort: { createdAt: -1, _id: -1 } },
    // Explicit allowlist. The short reference matches the footer in the
    // recipient's email and cannot be used to verify or redeem a reset.
    { $project: {
      _id: 0, reference: { $toUpper: { $substrBytes: ["$_id", 0, 8] } },
      user: { id: { $toString: "$user" }, email: "$email", name: "$name" },
      createdAt: 1, sentAt: 1, verifiedAt: 1, finishedAt: 1, expiresAt: 1,
      sender: 1, delivery: 1, attempts: 1, failure: 1,
      deliveryChannel: { $cond: [{ $in: ["$deliveryChannel", ["smtp", "relay"]] }, "$deliveryChannel", "$$REMOVE"] },
      deliveryIssue: { $cond: [{ $in: ["$deliveryIssue", mailIssueCodes] }, "$deliveryIssue", "$$REMOVE"] },
      status: { $switch: {
        branches: [
          { case: { $and: [{ $in: ["$status", ["pending", "verified", "saving"]] }, { $lte: ["$expiresAt", now] }] }, then: "expired" },
          { case: { $eq: ["$status", "saving"] }, then: "verified" },
        ],
        default: "$status",
      } },
    } },
    ...(q ? [{ $match: { $or: ["user.email", "user.name", "sender", "reference"].map(key => ({ [key]: search })) } }] : []),
    ...(status !== "all" ? [{ $match: { status } }] : []),
    { $facet: {
      items: [{ $skip: (page - 1) * limit }, { $limit: limit }],
      counts: [{ $group: {
        _id: null, total: { $sum: 1 },
        sent: { $sum: { $cond: [{ $eq: ["$delivery", "sent"] }, 1, 0] } },
        success: { $sum: { $cond: [{ $eq: ["$status", "success"] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] } },
      } }],
    } },
  ]);
  const { total = 0, sent = 0, success = 0, failed = 0 } = result.counts[0] ?? {};
  res.set("Cache-Control", "private, no-store").json({
    items: result.items, total, sent, success, failed, page, limit, pages: Math.max(1, Math.ceil(total / limit)),
  });
}));
