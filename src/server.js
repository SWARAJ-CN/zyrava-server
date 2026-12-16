import { stopScanner } from "./moderation/media.js";
import { startReputationUpdates } from "./moderation/reputation.js";
import { startPushWorker } from "./services/pushService.js";
import { startWelcomeEmailWorker } from "./admin/services/welcomeEmailService.js";
import { createServer } from "node:http";
import { app } from "./app.js";
import { env } from "./config/env.js";
import { connectDb, disconnectDb } from "./config/db.js";
import { cleanupUploads } from "./services/mediaService.js";
import { attachRealtime } from "./realtime/io.js";


async function start() {
  await connectDb();

  // One HTTP server for both halves of the app: the REST API and, riding on
  // the same port, the Socket.IO endpoint the community live-updates.
  const stopReputationUpdates = startReputationUpdates();
  const stopPushWorker = startPushWorker();
  const stopWelcomeEmails = startWelcomeEmailWorker();
  const server = createServer(app);
  const io = attachRealtime(server);
  let cleaningMedia = false;
  const cleanMedia = async () => {
    if (cleaningMedia || !process.env.CLOUDINARY_URL) return;
    cleaningMedia = true;
    try { await cleanupUploads(); } catch { console.warn("[zyrava] media cleanup will retry later"); }
    finally { cleaningMedia = false; }
  };
  // Also runs on each wake-up of a sleeping Render instance.
  void cleanMedia();
  const mediaTimer = setInterval(() => void cleanMedia(), 60 * 60 * 1000);
  mediaTimer.unref();

  // Leave room for reconnects while the app accepts a burst of handshakes.
  server.listen({ port: env.port, backlog: 2048 });

  // Keep idle keep-alive sockets shorter than the platform's proxy timeout.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  const shutdown = async () => {
    stopReputationUpdates();
    stopScanner();
    stopPushWorker();
    const finishingEmails = stopWelcomeEmails();
    clearInterval(mediaTimer);
    server.close(async () => {
      // Last, so the websocket only goes away once HTTP has stopped accepting.
      io.close();
      await finishingEmails;
      await disconnectDb();
      process.exit(0);
    });
    // Do not hang Render's 30 s kill window.
    setTimeout(() => process.exit(1), 20_000).unref();
  };

  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  process.on("unhandledRejection", () => {
    console.error("[zyrava] unhandled rejection");
  });
  process.on("uncaughtException", () => {
    console.error("[zyrava] uncaught exception");
    void shutdown();
  });
}

start().catch(() => {
  console.error("[zyrava] failed to start");
  process.exit(1);
});
