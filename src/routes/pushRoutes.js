import { Router } from "express";
import { z } from "zod";
import { verifyCsrf } from "../middleware/csrf.js";
import { requireAuth } from "../middleware/auth.js";
import { chatReadLimiter, visitLimiter } from "../middleware/rateLimit.js";
import { validate } from "../middleware/validate.js";
import { identity, registerDevice, removeDevice } from "../services/pushService.js";
import { asyncHandler } from "../utils/http.js";

export const pushRoutes = Router();
pushRoutes.get("/key", asyncHandler(async (_req, res) => {
  res.json({ publicKey: (await identity()).publicKey });
}));

const endpoint = z.string().min(1).max(2048);
const keys = z.object({ auth: z.string().max(32), p256dh: z.string().max(100) });
const bodySchema = body => z.object({ body, params: z.object({}), query: z.object({}) });
// Guests can opt into idle reminders. Only signed-in accounts receive community or admin pushes.
pushRoutes.post("/guest/subscribe", visitLimiter, verifyCsrf, validate(bodySchema(z.object({ endpoint, keys }))), asyncHandler(async (req, res) => {
  await registerDevice(null, req.valid.body);
  res.sendStatus(204);
}));
pushRoutes.post("/guest/unsubscribe", visitLimiter, verifyCsrf, validate(bodySchema(z.object({ endpoint, keys }))), asyncHandler(async (req, res) => {
  await removeDevice(null, req.valid.body.endpoint, req.valid.body.keys);
  res.sendStatus(204);
}));
pushRoutes.use(requireAuth, chatReadLimiter);
pushRoutes.post("/subscribe", verifyCsrf, validate(bodySchema(z.object({ endpoint, keys }))), asyncHandler(async (req, res) => {
  await registerDevice(req.userId, req.valid.body, req.sessionId);
  res.sendStatus(204);
}));
pushRoutes.post("/unsubscribe", verifyCsrf, validate(bodySchema(z.object({ endpoint }))), asyncHandler(async (req, res) => {
  await removeDevice(req.userId, req.valid.body.endpoint);
  res.sendStatus(204);
}));
