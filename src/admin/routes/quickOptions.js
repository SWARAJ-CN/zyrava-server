import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { validate } from "../../middleware/validate.js";
import { asyncHandler, AppError } from "../../utils/http.js";
import { AdView, FeedAd, FeedbackPrompt, SharePrompt, ListenerFeedback } from "../../models/HomeEngagement.js";

export const quickOptions = Router();
quickOptions.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
const toggle = validate(z.object({ body: z.object({ enabled: z.boolean() }).strict() }));
const pages = validate(z.object({ query: z.object({ page: z.coerce.number().int().min(1).max(1000000).default(1) }) }));
const limit = 10;

quickOptions.get("/", asyncHandler(async (_req, res) => {
  const [prompt, share, ad] = await Promise.all([FeedbackPrompt.findById("home").lean(), SharePrompt.findById("home").lean(), FeedAd.findOne().sort({ _id: -1 }).lean()]);
  res.json({ shareEnabled: !!share?.enabled, shareArtworkVersion: share?.artworkVersion ?? null, feedbackEnabled: !!prompt?.enabled, ad: ad ? { id: ad._id, message: ad.message, button: ad.button ?? null, enabled: ad.enabled, views: await AdView.countDocuments({ ad: ad._id }) } : null });
}));

for (const [path, model] of [["/prompt", FeedbackPrompt], ["/share", SharePrompt]]) {
  quickOptions.post(path, toggle, asyncHandler(async (req, res) => {
    const { enabled } = req.valid.body;
    // Retried enables preserve the current round.
    await model.updateOne({ _id: "home" }, [{ $set: { enabled, round: enabled ? { $cond: ["$enabled", "$round", randomUUID()] } : "$round" } }], { upsert: true, updatePipeline: true });
    res.sendStatus(204);
  }));
}

quickOptions.get("/feedback", pages, asyncHandler(async (req, res) => {
  const { page } = req.valid.query;
  const [rows, total] = await Promise.all([
    ListenerFeedback.find().sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).populate("user", "name email").lean(),
    ListenerFeedback.countDocuments(),
  ]);
  res.json({ rows, total, limit, pages: Math.ceil(total / limit) });
}));

const thumbnailSchema = z.string().min(8).max(700000).regex(/^[A-Za-z0-9+/]+=*$/);
function decodeThumbnail(thumbnail) {
  const image = Buffer.from(thumbnail, "base64");
  if (image.length > 512000 || !image.subarray(0, 3).equals(Buffer.from([255, 216, 255])) || !image.subarray(-2).equals(Buffer.from([255, 217]))) {
    throw new AppError(400, "Choose a JPEG thumbnail under 500 KB.");
  }
  return image;
}

quickOptions.post("/share/artwork", validate(z.object({ body: z.object({ thumbnail: thumbnailSchema }).strict() })), asyncHandler(async (req, res) => {
  const artwork = decodeThumbnail(req.valid.body.thumbnail);
  await SharePrompt.updateOne({ _id: "home" }, { $set: { artwork, artworkVersion: randomUUID() } }, { upsert: true });
  res.sendStatus(204);
}));

const adButton = z.object({
  label: z.string().trim().min(1).max(60),
  url: z.string().trim().max(2048).url().regex(/^https?:\/\/[^\s]+$/i, "Enter an http or https link."),
}).strict().nullable();

const publish = validate(z.object({ body: z.object({
  message: z.string().trim().min(1).max(500),
  thumbnail: thumbnailSchema,
  button: adButton.optional(),
}).strict() }));

quickOptions.post("/ads", publish, asyncHandler(async (req, res) => {
  const { thumbnail, message, button } = req.valid.body;
  const image = decodeThumbnail(thumbnail);
  const ad = await FeedAd.create({ thumbnail: image, message, button });
  res.status(201).json({ id: ad._id });
}));

const updateAd = validate(z.object({ body: z.object({
  enabled: z.boolean().optional(),
  button: adButton.optional(),
}).strict().refine(body => Object.keys(body).length > 0, "Choose an ad setting to update.") }));

quickOptions.post("/ads/:id", updateAd, asyncHandler(async (req, res) => {
  if (!/^[a-f0-9]{24}$/.test(req.params.id)) throw new AppError(400, "Invalid ad.");
  const ad = await FeedAd.findOne().sort({ _id: -1 }).select("_id").lean();
  if (String(ad?._id) !== req.params.id) throw new AppError(409, "A new ad has been published. Refresh the page.");
  await FeedAd.updateOne({ _id: ad._id }, { $set: req.valid.body });
  res.sendStatus(204);
}));

quickOptions.get("/ads", pages, asyncHandler(async (req, res) => {
  const { page } = req.valid.query;
  const [ads, total] = await Promise.all([FeedAd.find().sort({ _id: -1 }).skip((page - 1) * limit).limit(limit).lean(), FeedAd.countDocuments()]);
  const rows = await Promise.all(ads.map(async ad => ({ id: ad._id, message: ad.message, createdAt: ad.createdAt, views: await AdView.countDocuments({ ad: ad._id }) })));
  res.json({ rows, total, limit, pages: Math.ceil(total / limit) });
}));
