import express from "express";
import helmet from "helmet";
import cors from "cors";
import compression from "compression";
import cookieParser from "cookie-parser";
import { existsSync } from "node:fs";
import path from "node:path";
import { env } from "./config/env.js";
import { dbStatus } from "./config/db.js";
import { routes } from "./routes/index.js";
import { globalLimiter } from "./middleware/rateLimit.js";
import { errorHandler, notFound } from "./middleware/errorHandler.js";
import { AppError, asyncHandler } from "./utils/http.js";
import { receiveWebhook } from "./services/customizationPaymentService.js";
import { welcomeUnsubscribe } from "./admin/routes/welcomeUnsubscribe.js";

export const app = express();

// Render / any reverse proxy terminates TLS; trust it for rate-limit IPs.
app.set("trust proxy", 1);
app.disable("x-powered-by");

app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    // The API answers JSON only; the SPA's CSP belongs to Next.
    contentSecurityPolicy: false,
  })
);

// Signed email preferences use a same-origin HTML form or a mail client's
// one-click POST. Neither goes through the SPA's cross-origin API.
app.route("/api/admin/welcome-back/unsubscribe/:token")
  .get(globalLimiter, welcomeUnsubscribe)
  .post(globalLimiter, welcomeUnsubscribe);

// Razorpay WebView redirect: acknowledgement only. It never marks a payment paid.
// The mobile app checks its own purchase through the authenticated /payments/check API.
app.post("/api/customization/payments/mobile-return", (req, res) => {
  res.set({ "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'" });
  res.type("html").send("<!doctype html><html><meta name=viewport content='width=device-width,initial-scale=1'><title>Return to ZYRAVA</title><body><h1>Return to ZYRAVA</h1><p>Close checkout to check your payment status securely in the app.</p></body></html>");
});

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || env.clientOrigins.includes(origin.replace(/\/$/, ""))) {
        return callback(null, true);
      }
      return callback(new AppError(403, "Origin not allowed."));
    },
    credentials: true,
    methods: ["GET", "POST", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-CSRF-Token"],
    maxAge: 86_400,
  })
);

// Signature verification requires the exact raw bytes, before express.json().
app.post("/api/customization/payments/webhook", express.raw({ type: "application/json", limit: "64kb" }),
  asyncHandler(async (req, res) => {
    await receiveWebhook(req.body, req.get("X-Razorpay-Signature"));
    res.json({ received: true });
  }));
app.use(compression());
// A library write carries whole song snapshots, so that router gets a higher
// body ceiling than the auth endpoints; its routes still cap tracks per call.
app.use("/api/library", express.json({ limit: "64kb", strict: true }));
app.post(["/api/admin/quick-options/ads", "/api/admin/quick-options/share/artwork"], express.json({ limit: "710kb", strict: true }));
app.use(express.json({ limit: "16kb", strict: true }));
app.use(cookieParser());

// Render's service URL is browsable, so `/` answers like `/api` rather than
// falling through to notFound and looking like a crashed deployment.
app.get("/", (req, res) => {
  res.json({ name: "ZYRAVA API", version: 1, status: "ok" });
});

// Health checks stay outside the limiter for uptime monitors.
app.get("/health", (req, res) => {
  const db = dbStatus();
  res.status(db === "up" ? 200 : 503).json({
    ok: db === "up",
    db,
    uptime: Math.round(process.uptime()),
  });
});

app.use(globalLimiter);
app.use("/api", routes);

// Optional single-deployment mode: build the admin SPA with
// VITE_BASE=/admin/ and point ADMIN_CLIENT_DIST at its dist folder.
const adminDist = process.env.ADMIN_CLIENT_DIST?.trim();
if (adminDist && existsSync(path.join(adminDist, "index.html"))) {
  app.use("/admin", express.static(adminDist, { index: false, maxAge: "1h" }));
  app.get(["/admin", "/admin/*"], (req, res) => {
    res.sendFile(path.join(adminDist, "index.html"));
  });
}

app.use(notFound);
app.use(errorHandler);
