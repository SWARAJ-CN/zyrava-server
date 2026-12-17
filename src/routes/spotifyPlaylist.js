import { Router } from "express";
import rateLimit from "express-rate-limit";
import { playlistReader } from "../services/spotifyPlaylist.js";
import { asyncHandler } from "../utils/http.js";

export const spotifyPlaylistRoutes = Router();
const readPlaylist = playlistReader();
const limit = rateLimit({ windowMs: 60000, limit: 12, standardHeaders: "draft-7", legacyHeaders: false });

spotifyPlaylistRoutes.get("/:kind(playlist|album)/:id", limit, asyncHandler(async (req, res) => {
  const playlist = await readPlaylist(req.params.id, req.params.kind);
  if (!playlist) return res.status(204).end();
  res.json(playlist);
}));
