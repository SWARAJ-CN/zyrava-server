import { execFileSync } from "node:child_process";

// Render runs npm install in a fresh checkout. Verify the scanner before
// promoting a release. Local npm installs stay independent of Python.
if (process.env.RENDER === "true") {
  execFileSync("sh", ["moderation/install.sh"], { stdio: "inherit" });
  execFileSync(".moderation-venv/bin/python", ["-I", "moderation/check.py"], { stdio: "inherit" });
}
