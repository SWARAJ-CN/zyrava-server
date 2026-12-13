import "dotenv/config";
import { execFileSync, spawnSync } from "node:child_process";

const python = ".moderation-venv/bin/python";
const checkStartup = process.argv.includes("--if-missing");

// Render verifies every build. On a fresh local checkout, also prepare the
// managed runtime before accepting uploads. Leave custom interpreters alone.
const prepare = checkStartup
  ? !process.env.MODERATION_PYTHON && spawnSync(python, ["-I", "moderation/setup.py", "--check"], {
      stdio: "ignore", timeout: 15000,
    }).status !== 0
  : process.env.RENDER === "true";

if (prepare) {
  console.log("[moderation] Preparing the chat media scanner.");
  execFileSync("sh", ["moderation/install.sh"], { stdio: "inherit" });
  execFileSync(python, ["-I", "moderation/check.py"], { stdio: "inherit" });
}
