import { Router } from "express";
import rateLimit from "express-rate-limit";
import { adminEnv } from "../env.js";
import { asyncHandler } from "../lib/async.js";
import { adminCookie, adminCookieOptions, requireAdmin, usesAdminCookie } from "../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import { signInLimiter } from "../../middleware/rateLimit.js";
import { adminLoginSchema } from "../../validators/auth.js";
import * as authService from "../services/authService.js";

export const authRoutes = Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { error: "Too many admin sign-in attempts. Try again in a few minutes." },
});

authRoutes.post(
  "/login",
  loginLimiter,
  validate(adminLoginSchema),
  signInLimiter("email"),
  asyncHandler(async (req, res) => {
    const { email, password } = req.valid.body;
    const result = await authService.login({ email, password });
    if (usesAdminCookie(req)) {
      const { token, ...info } = result;
      res.cookie(adminCookie, token, { ...adminCookieOptions, expires: result.expiresAt });
      return res.json(info);
    }
    res.json(result);
  })
);

authRoutes.get(
  "/me",
  requireAdmin,
  asyncHandler(async (req, res) => {
    res.json({
      admin: req.admin,
      expiresAt: req.adminSession.expiresAt,
      config: { allowDelete: adminEnv.allowDelete, apiUrl: adminEnv.apiUrl },
    });
  })
);

authRoutes.post("/logout", requireAdmin, asyncHandler(async (req, res) => {
  await authService.logout(req.adminSession.id);
  if (usesAdminCookie(req)) res.clearCookie(adminCookie, adminCookieOptions);
  res.status(204).end();
}));
