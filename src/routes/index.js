import { homeFeed } from "./homeFeed.js";
import { pushRoutes } from "./pushRoutes.js";
import { Router } from "express";
import { appearanceRoutes } from "./appearanceRoutes.js";
import { authRoutes } from "./authRoutes.js";
import { spotifyPlaylistRoutes } from "./spotifyPlaylist.js";
import { recognitionRoutes } from "./musicRecognition.js";
import { libraryRoutes } from "./libraryRoutes.js";
import { readSharedPlaylist } from "../controllers/libraryController.js";
import { visitRoutes } from "./visitRoutes.js";
import { communityRoutes } from "./communityRoutes.js";
import { adminRoutes } from "../admin/routes/index.js";

import { customizationRoutes } from "./customizationRoutes.js";

import { mediaRoutes } from "./mediaRoutes.js";
import { profileRoutes } from "./profileRoutes.js";

export const routes = Router();
routes.use("/home-feed", homeFeed);
routes.use("/push", pushRoutes);
routes.use("/media", mediaRoutes);
routes.use("/profile", profileRoutes);

routes.use("/appearance", appearanceRoutes);
routes.use("/auth", authRoutes);
routes.use("/library", libraryRoutes);
routes.get("/music/shared-playlists/:token", readSharedPlaylist);
routes.use("/music/spotify", spotifyPlaylistRoutes);
routes.use("/music/recognize", recognitionRoutes());
routes.use("/visits", visitRoutes);
routes.use("/community", communityRoutes);
routes.use("/customization", customizationRoutes);
routes.use("/admin", adminRoutes);

routes.get("/", (req, res) => {
  res.json({ name: "ZYRAVA API", version: 1, status: "ok" });
});
