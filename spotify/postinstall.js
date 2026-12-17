import { execFileSync } from "node:child_process";

// Optional on hosts without Chromium support. The account API can still
// start and the web app can display Spotify's own playlist player.
if (process.env.RENDER === "true") {
  try {
    execFileSync("sh", ["spotify/install.sh"], { stdio: "inherit", timeout: 180000 });
  } catch {
    console.warn("[spotify] Browser setup unavailable. Run npm run spotify:setup to retry.");
  }
}
