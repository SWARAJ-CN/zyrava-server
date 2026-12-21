import { Router } from "express";
import { validate } from "../middleware/validate.js";
import { visitLimiter } from "../middleware/rateLimit.js";
import { captureVisitSchema, regionalMixSchema } from "../validators/visit.js";
import { RegionalMix } from "../models/Visit.js";
import { asyncHandler } from "../utils/http.js";
import * as visitController from "../controllers/visitController.js";

export const visitRoutes = Router();

/**
 * Public on purpose: the click being measured happens before any account
 * exists. It carries no session and needs no CSRF token — the address and the
 * user agent are read from the request, and the limiter is what a stranger gets.
 */
visitRoutes.post("/", visitLimiter, validate(captureVisitSchema), visitController.capture);

// The regional feed server shares a network address across listeners. This route
// has its own global limiter bucket and never writes a visitor or session record.
visitRoutes.post("/regional-mix", validate(regionalMixSchema), asyncHandler(async (req, res) => {
  const { code } = req.valid.body;
  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  await RegionalMix.updateOne(
    { _id: day.toISOString().slice(0, 10) + ":" + code },
    { $setOnInsert: { day, code }, $inc: { count: 1 } },
    { upsert: true },
  );
  res.sendStatus(204);
}));
