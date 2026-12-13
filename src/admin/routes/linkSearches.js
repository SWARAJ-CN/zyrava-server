import { Router } from "express";
import { validate } from "../../middleware/validate.js";
import { listLinkSearchesSchema } from "../../validators/linkSearch.js";
import { asyncHandler } from "../lib/async.js";
import { listLinkSearches } from "../services/linkSearchesService.js";

export const linkSearchRoutes = Router();

linkSearchRoutes.get("/", validate(listLinkSearchesSchema), asyncHandler(async (req, res) => {
  res.json(await listLinkSearches(req.valid.query));
}));
