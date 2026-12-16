import { z } from "zod";
import rateLimit from "express-rate-limit";
import { emailField } from "../../validators/auth.js";
import { validate } from "../../middleware/validate.js";
import { readPaymentHistory } from "../../services/paymentHistoryService.js";
import { Router } from "express";
import { asyncHandler } from "../lib/async.js";
import { requireDeleteEnabled } from "../lib/guards.js";
import * as usersService from "../services/usersService.js";
import { sendWelcomeEmail, verifyWelcomeEmail } from "../services/welcomeEmailService.js";
import { WelcomeDeliveryError } from "../services/welcomeMail.js";

export const usersRoutes = Router();

function welcomeResponse(action) {
  return asyncHandler(async (req, res) => {
    try {
      res.json(await action(req.valid));
    } catch (error) {
      if (!(error instanceof WelcomeDeliveryError)) throw error;
      // Only authenticated email endpoints receive the allowlisted issue code.
      res.status(error.status).json({ error: error.message, mailIssue: error.issue });
    }
  });
}

usersRoutes.get(
  "/",
  asyncHandler(async (req, res) => {
    res.json(
      await usersService.listUsers({
        page: req.query.page,
        limit: req.query.limit,
        q: req.query.q,
        sort: req.query.sort,
        type: req.query.type,
      }),
    );
  }),
);

usersRoutes.get(
  "/:id",
  asyncHandler(async (req, res) => {
    res.json(await usersService.getUser(req.params.id));
  }),
);

usersRoutes.post(
  "/welcome-email/check",
  rateLimit({ windowMs: 60_000, limit: 5, standardHeaders: "draft-7", legacyHeaders: false }),
  validate(z.object({ body: z.object({}).strict(), query: z.object({}).strict() })),
  welcomeResponse(verifyWelcomeEmail),
);

usersRoutes.post(
  "/:id/welcome-email",
  rateLimit({
    windowMs: 60_000,
    limit: 20,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Please wait before sending more emails." },
  }),
  validate(z.object({
    params: z.object({ id: z.string().regex(/^[a-f0-9]{24}$/i) }).strict(),
    body: z.object({ confirm: z.literal("SEND"), expectedEmail: emailField }).strict(),
    query: z.object({}).strict(),
  })),
  welcomeResponse(({ params, body }) => sendWelcomeEmail(params.id, body.expectedEmail)),
);

usersRoutes.delete(
  "/:id/sessions",
  requireDeleteEnabled,
  asyncHandler(async (req, res) => {
    res.json(
      await usersService.revokeUserSessions(req.params.id, req.body?.confirm),
    );
  }),
);

usersRoutes.delete(
  "/:id",
  requireDeleteEnabled,
  asyncHandler(async (req, res) => {
    res.json(await usersService.deleteUser(req.params.id, req.body?.confirm));
  }),
);

usersRoutes.get(
  "/:id/payments",
  validate(
    z.object({
      body: z.unknown(),
      params: z.object({ id: z.string().regex(/^[a-f0-9]{24}$/i) }).strict(),
      query: z
        .object({
          page: z.coerce.number().int().min(1).max(100000).default(1),
          limit: z.coerce.number().int().min(1).max(50).default(10),
        })
        .strict(),
    }),
  ),
  asyncHandler(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await readPaymentHistory(req.valid.params.id, req.valid.query));
  }),
);
