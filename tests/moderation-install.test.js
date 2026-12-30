import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

// Run the real npm hook and installer without network access or changing the
// developer's venv. Render's uv shim is discoverable but exits 127.
function build(t, native) {
  const cwd = mkdtempSync(join(tmpdir(), "zyrava-install-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "moderation"));
  copyFileSync("moderation/install.sh", join(cwd, "moderation/install.sh"));
  const tool = (name, body) => writeFileSync(join(cwd, name), "#!/bin/sh\nset -eu\n" + body, { mode: 0o755 });
  tool("uv", "touch called-wrapper; exit 127");
  tool("python3.12", "exit 127");
  tool("python3", `
    case "$*" in
      "-I -c "*) exit ${native ? 0 : 1} ;;
      "-I -m venv .moderation-venv") mkdir .moderation-venv; mkdir .moderation-venv/bin; cp runtime .moderation-venv/bin/python ;;
      "-m pip install "*)
        mkdir -p .moderation-cache/tools/bin
        cp private-uv .moderation-cache/tools/bin/uv ;;
      *) exit 2 ;;
    esac`);
  tool("private-uv", `
    # The host defaults previously made uv exit 2 before creating the venv.
    test "$UV_PYTHON_DOWNLOADS" = automatic
    test "$UV_PYTHON_PREFERENCE" = only-managed
    test -z "\${UV_SYSTEM_PYTHON:-}"
    test -z "\${UV_NO_MANAGED_PYTHON:-}"
    case "$1" in
      --version) exit 0 ;;
      venv)
        test "$UV_PYTHON_INSTALL_DIR" = "$PWD/.moderation-cache/python"
        mkdir -p .moderation-venv/bin
        cp runtime .moderation-venv/bin/python ;;
      pip) touch dependencies ;;
      *) exit 2 ;;
    esac`);
  tool("runtime", `
    case "$*" in
      "-I -m pip install "*) touch dependencies ;;
      "-I moderation/setup.py") test -f dependencies; touch models ;;
      "-I moderation/check.py") test -f models; echo checked >> checks ;;
      "-I moderation/setup.py --check") test -f models ;;
    esac`);
  const run = (...args) => execFileSync(process.execPath, [resolve("moderation/postinstall.js"), ...args], {
    cwd,
    env: {
      PATH: cwd + ":" + process.env.PATH,
      RENDER: args.length ? "false" : "true",
      UV_SYSTEM_PYTHON: "true",
      UV_PYTHON_PREFERENCE: "only-system",
      UV_NO_MANAGED_PYTHON: "1",
      UV_PYTHON_DOWNLOADS: "never",
    },
    timeout: 10000,
  });
  const present = file => existsSync(join(cwd, file));
  run();
  assert.equal(present("called-wrapper"), false);
  assert.equal(present(".moderation-cache/tools/bin/uv"), !native);
  assert.ok(present("models"));
  run("--if-missing");
  assert.equal(readFileSync(join(cwd, "checks"), "utf8"), "checked\n");

  // A local checkout with an incomplete model cache repairs it at startup.
  rmSync(join(cwd, "models"));
  run("--if-missing");
  assert.ok(present("models"));
  assert.equal(readFileSync(join(cwd, "checks"), "utf8"), "checked\nchecked\n");
}

test("Render pins the supported Python minor version", () => {
  assert.equal(readFileSync(".python-version", "utf8").trim(), "3.12");
});

for (const native of [true, false]) {
  test("scanner bootstraps with a broken Render uv shim and " + (native ? "Python 3.12" : "another Python"), {
    skip: process.platform === "win32",
  }, t => build(t, native));
}
