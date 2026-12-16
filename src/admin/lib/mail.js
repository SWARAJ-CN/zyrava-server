import rateLimit from "express-rate-limit";
import { z } from "zod";
import { validate } from "../../middleware/validate.js";
import { MailDeliveryError } from "../../services/mailTransport.js";
import { asyncHandler } from "./async.js";

// Only authenticated admin endpoints may return the allowlisted delivery issue.
export function mailResponse(action) {
  return asyncHandler(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try {
      res.json(await action(req.valid));
    } catch (error) {
      if (!(error instanceof MailDeliveryError)) throw error;
      res.status(error.status).json({ error: error.message, mailIssue: error.issue });
    }
  });
}

export function mailConnectionCheck(action) {
  return [
    rateLimit({ windowMs: 60_000, limit: 5, standardHeaders: "draft-7", legacyHeaders: false }),
    validate(z.object({ body: z.object({}).strict(), query: z.object({}).strict() })),
    mailResponse(action),
  ];
}
