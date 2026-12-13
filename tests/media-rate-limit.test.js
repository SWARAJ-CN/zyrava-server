import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { mediaRoutes } from "../src/routes/mediaRoutes.js";

test("pending video checks, grants and cancellations use separate per-account limits", async t => {
  // Mount the actual route limits and validators with a fixture user and
  // pending responses. No files, Cloudinary calls or account writes.
  const app = express();
  let owner = "a".repeat(24);
  app.use(express.json(), (req, _res, next) => { req.userId = owner; next(); });
  for (const { route } of mediaRoutes.stack) {
    if (!route) continue;
    app.post(route.path, ...route.stack.slice(0, -1).map(layer => layer.handle), (_req, res) => {
      res.sendStatus(route.path === "/complete" ? 202 : 200);
    });
  }
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");

  const video = { purpose: "chat", kind: "video", conversation: "c".repeat(24), name: "concert.mp4", size: 40000000 };
  const post = async (path, expected, index = 1) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/${path}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(path === "sign" ? video : { uploadId: String(index).padStart(24, "0") }),
    });
    await response.text();
    assert.equal(response.status, expected, path);
    if (expected === 429) assert.ok(Number(response.headers.get("Retry-After")) > 0, path);
  };

  for (let i = 0; i < 4; i++) await post("sign", 200);
  for (let round = 0; round < 7; round++) {
    for (let i = 0; i < 4; i++) await post("complete", 202, i);
  }
  await post("renew", 200);
  for (let i = 5; i < 30; i++) await post("sign", 200);
  await post("sign", 429);
  await post("renew", 429);
  for (let i = 28; i < 90; i++) await post("complete", 202);
  await post("complete", 429);
  for (let i = 0; i < 30; i++) await post("discard", 200, i);
  await post("discard", 429);

  owner = "b".repeat(24);
  await post("sign", 200);
  await post("complete", 202);
  await post("discard", 200);
});
