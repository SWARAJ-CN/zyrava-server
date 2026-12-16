import mongoose from "mongoose";
import { listSessionDevices, recordSessionActivity, revokeSessionDevice } from "../services/sessionDevices.js";
import { asyncHandler } from "../utils/http.js";
import { clearRefreshCookie } from "../utils/cookies.js";
import { Router } from "express";
import { issueCsrf, verifyCsrf } from "../middleware/csrf.js";
import { requireAuth } from "../middleware/auth.js";
import { authLimiter, refreshLimiter, registerLimiter, resetEmailLimiters, resetNetworkLimiter, signInLimiter } from "../middleware/rateLimit.js";
import { validate } from "../middleware/validate.js";
import { completeResetSchema, loginSchema, registerSchema, requestResetSchema, socialLoginSchema, verifyResetSchema } from "../validators/auth.js";
import { completePasswordReset, requestPasswordReset, verifyPasswordReset } from "../services/passwordReset.js";
import * as authController from "../controllers/authController.js";

export const authRoutes = Router();

// Bootstrap: the SPA calls this once, receives a token and keeps its cookie.
authRoutes.get("/csrf", issueCsrf);

authRoutes.post(
  "/register",
  verifyCsrf,
  registerLimiter,
  validate(registerSchema),
  authController.register
);
authRoutes.post("/login", verifyCsrf, authLimiter, validate(loginSchema), signInLimiter("identifier"), authController.login);
authRoutes.post("/social", verifyCsrf, authLimiter, validate(socialLoginSchema), authController.social);
authRoutes.post("/refresh", verifyCsrf, refreshLimiter, authController.refresh);
authRoutes.post("/logout", verifyCsrf, authController.logout);
authRoutes.get("/me", requireAuth, authController.me);

authRoutes.post("/forgot-password/request", verifyCsrf, resetNetworkLimiter,
  validate(requestResetSchema), ...resetEmailLimiters, asyncHandler(async (req, res) => {
    const challenge = await requestPasswordReset(req.valid.body.email);
    res.status(202).set("Cache-Control", "no-store").json(challenge);
  }));
authRoutes.post("/forgot-password/verify", verifyCsrf, resetNetworkLimiter,
  validate(verifyResetSchema), asyncHandler(async (req, res) => {
    res.set("Cache-Control", "no-store").json(await verifyPasswordReset(req.valid.body));
  }));
authRoutes.post("/forgot-password/complete", verifyCsrf, resetNetworkLimiter,
  validate(completeResetSchema), asyncHandler(async (req, res) => {
    await completePasswordReset(req.valid.body);
    res.set("Cache-Control", "no-store").status(204).end();
  }));

authRoutes.get("/devices", requireAuth, asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store").json({ devices: await listSessionDevices(req.userId, req.sessionId, req.authVersion) });
}));

authRoutes.post("/devices/current/activity", requireAuth, verifyCsrf, asyncHandler(async (req, res) => {
  const activity = await recordSessionActivity(req.userId, req.sessionId, authController.requestMeta(req), req.body);
  res.set("Cache-Control", "private, no-store").json(activity);
}));

authRoutes.post("/devices/:id/logout", requireAuth, verifyCsrf, asyncHandler(async (req, res) => {
  const id = req.params.id;
  if (!mongoose.isObjectIdOrHexString(id)) return res.status(400).json({ error: "Invalid device session." });
  await revokeSessionDevice(req.userId, id);
  if (id === req.sessionId) clearRefreshCookie(res);
  res.sendStatus(204);
}));
