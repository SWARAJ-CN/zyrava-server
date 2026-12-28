import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../lib/async.js";
import { validate } from "../../middleware/validate.js";
import {
  readAppearance,
  updateAppearance,
} from "../../services/appearanceService.js";

export const appearanceAdminRoutes = Router();
// The parent admin router enforces administrator authentication for both verbs.
appearanceAdminRoutes.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
appearanceAdminRoutes.get(
  "/",
  asyncHandler(async (req, res) => res.json(await readAppearance())),
);
appearanceAdminRoutes.post(
  "/",
  validate(
    z.object({
      body: z.object({
        vimithaThemeEnabled: z.boolean().optional(),
        showXmasUi: z.boolean().optional(),
        showNewYearUi: z.boolean().optional(),
      }).strict()
        .refine((body) => Object.keys(body).length > 0, "Choose an appearance setting")
        .refine((body) => !(body.showXmasUi && body.showNewYearUi), "Choose one seasonal theme"),
      params: z.object({}).strict(),
      query: z.object({}).strict(),
    }),
  ),
  asyncHandler(async (req, res) => {
    res.json(
      await updateAppearance(
        req.valid.body,
        req.admin.email,
      ),
    );
  }),
);
