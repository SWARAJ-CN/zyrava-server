import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { verifyCsrf } from "../middleware/csrf.js";
import { historyLimiter, linkSearchLimiter, visitLimiter } from "../middleware/rateLimit.js";
import { validate } from "../middleware/validate.js";
import { asyncHandler, AppError } from "../utils/http.js";
import { LinkSearch } from "../models/LinkSearch.js";
import { recordLinkSearchSchema } from "../validators/linkSearch.js";
import {
  AdView,
  FeedAd,
  FeedbackPrompt,
  SharePrompt,
  ListenerFeedback,
} from "../models/HomeEngagement.js";

export const homeFeed = Router();
const objectId = z.string().regex(/^[a-f0-9]{24}$/);
const feedback = z.object({
  body: z
    .object({
      round: z.string().uuid(),
      rating: z.number().int().min(1).max(5),
      message: z.string().trim().max(1500).default(""),
    })
    .strict(),
});
const view = z.object({
  body: z.object({ ad: objectId, impression: z.string().uuid() }).strict(),
});
const identifyListener = (req, res, next) =>
  req.get("authorization") ? requireAuth(req, res, next) : next();

homeFeed.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
homeFeed.get(
  "/",
  identifyListener,
  asyncHandler(async (req, res) => {
    const [ad, prompt, sharePrompt] = await Promise.all([
      FeedAd.findOne().sort({ _id: -1 }).lean(),
      req.userId ? FeedbackPrompt.findById("home").lean() : null,
      SharePrompt.findById("home").lean(),
    ]);
    const round =
      prompt?.enabled &&
      !(await ListenerFeedback.exists({ user: req.userId }))
        ? prompt.round
        : null;
    const share = sharePrompt?.enabled
      ? {
          round: sharePrompt.round,
          artworkVersion: sharePrompt.artworkVersion ?? null,
        }
      : null;
    res.json({
      share,
      ad: ad?.enabled
        ? {
            id: ad._id,
            message: ad.message,
            button: ad.button ?? null,
            impression: randomUUID(),
          }
        : null,
      round,
    });
  }),
);

homeFeed.get(
  "/share-artwork/:version",
  asyncHandler(async (req, res) => {
    // Chat apps fetch this public image when they turn the pasted homepage URL into a card.
    const current = req.params.version === "current";
    const row = await SharePrompt.findOne({
      _id: "home",
      enabled: true,
      ...(!current && { artworkVersion: req.params.version }),
    }).select("+artwork");
    if (current && !row?.artwork)
      return res.redirect(
        302,
        "https://zyrava.vercel.app/share-with-friends.png",
      );
    if (!row?.artwork) throw new AppError(404, "Share artwork unavailable.");
    res.type("image/jpeg").send(row.artwork);
  }),
);

homeFeed.get(
  "/thumbnail/:id",
  asyncHandler(async (req, res) => {
    if (!objectId.safeParse(req.params.id).success)
      throw new AppError(404, "Thumbnail unavailable.");
    const ad = await FeedAd.findById(req.params.id).select("+thumbnail");
    if (!ad?.enabled) throw new AppError(404, "Thumbnail unavailable.");
    res.type("image/jpeg").send(ad.thumbnail);
  }),
);

homeFeed.post(
  "/link-searches",
  verifyCsrf,
  identifyListener,
  linkSearchLimiter,
  validate(recordLinkSearchSchema),
  asyncHandler(async (req, res) => {
    await LinkSearch.create({ ...req.valid.body, user: req.userId ?? null });
    res.sendStatus(204);
  }),
);

homeFeed.post(
  "/view",
  visitLimiter,
  verifyCsrf,
  validate(view),
  asyncHandler(async (req, res) => {
    const { ad, impression } = req.valid.body;
    const current = await FeedAd.findOne()
      .sort({ _id: -1 })
      .select("enabled")
      .lean();
    if (current?.enabled && String(current._id) === ad) {
      try {
        await AdView.updateOne(
          { _id: ad + ":" + impression },
          { $setOnInsert: { ad } },
          { upsert: true },
        );
      } catch (err) {
        if (err.code !== 11000) throw err;
      }
    }
    res.sendStatus(204);
  }),
);

homeFeed.post(
  "/feedback",
  requireAuth,
  historyLimiter,
  verifyCsrf,
  validate(feedback),
  asyncHandler(async (req, res) => {
    const { round, rating, message } = req.valid.body;
    if (!(await FeedbackPrompt.exists({ _id: "home", enabled: true, round })))
      throw new AppError(409, "This feedback request has ended.");
    try {
      // Match older round-based IDs too. The stable ID protects concurrent first submissions.
      await ListenerFeedback.updateOne(
        { user: req.userId },
        { $setOnInsert: { _id: req.userId, rating, message } },
        { upsert: true },
      );
    } catch (err) {
      if (err.code !== 11000) throw err;
    }
    res.sendStatus(204);
  }),
);
