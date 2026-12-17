// Optional standalone deployment. Importing the account app here would also
// require MongoDB, JWT secrets and the background jobs on the image worker.
import express from "express";
import helmet from "helmet";
import { recognitionRoutes } from "./routes/musicRecognition.js";

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(helmet());
app.get("/health", (_req, res) => res.json({ ok: true }));
app.use("/api/music/recognize", (req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  if (req.method !== "POST" || !["/image", "/artwork"].includes(req.path)) return res.sendStatus(404);
  next();
}, recognitionRoutes());
app.use((error, _req, res, next) => {
  if (res.headersSent) return next(error);
  const status = [400, 413, 415, 422, 429, 504].includes(error.status) ? error.status : 503;
  res.status(status).json({ error: "Image search could not finish." });
});

app.listen(Number(process.env.PORT || 5001));
