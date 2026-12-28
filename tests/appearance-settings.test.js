import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { adminSession } from "./helpers/adminSession.js";
import { AppearanceSettings } from "../src/models/AppearanceSettings.js";
import {
  readAppearance,
  updateAppearance,
} from "../src/services/appearanceService.js";
import { appearanceRoutes } from "../src/routes/appearanceRoutes.js";
import { adminRoutes } from "../src/admin/routes/index.js";
import { signAccessToken } from "../src/utils/tokens.js";
import { database } from "./helpers/customizationDatabase.js";
import {
  accountExperience,
  assertCommunityUser,
  PERSONAL_ACCOUNT_EMAIL,
} from "../src/services/accountExperience.js";
import { assertCustomizer } from "../src/services/customizationService.js";

function fixture(t, record = null) {
  t.mock.method(AppearanceSettings, "findById", (id) => {
    assert.equal(id, "appearance");
    return { lean: async () => record };
  });
  t.mock.method(
    AppearanceSettings,
    "findOneAndUpdate",
    (filter, update, options) => {
      assert.deepEqual(filter, { _id: "appearance" });
      assert.equal(options.upsert, true);
      assert.equal(options.returnDocument, "after");
      assert.equal(options.runValidators, true);
      record = { ...record, ...update.$set, updatedAt: new Date() };
      return { lean: async () => record };
    },
  );
}

test("appearance defaults to current theme and stores the administrator's choice separately from restrictions", async (t) => {
  fixture(t);
  database(t);
  assert.equal((await readAppearance()).vimithaThemeEnabled, true);
  for (const enabled of [false, true, false]) {
    await updateAppearance({ vimithaThemeEnabled: enabled }, "admin@example.com");
    const saved = await readAppearance();
    assert.equal(saved.vimithaThemeEnabled, enabled);
    assert.equal(saved.updatedBy, "admin@example.com");
    assert.equal(
      accountExperience({ email: PERSONAL_ACCOUNT_EMAIL }),
      "brown-burgundy",
    );
    assert.equal(accountExperience({ email: "other@example.com" }), "standard");
    await assert.rejects(assertCommunityUser("000000000000000000000003"), {
      status: 403,
    });
    await assert.rejects(assertCustomizer("000000000000000000000003"), {
      status: 403,
    });
  }
});

test("New Year takes precedence on older records and disabling it returns to standard appearance", async t => {
  fixture(t, { showXmasUi: true, vimithaThemeEnabled: false });
  const legacy = await readAppearance();
  assert.equal(legacy.showNewYearUi, true);
  assert.equal(legacy.showXmasUi, false);
  await updateAppearance({ showNewYearUi: false }, "admin@example.com");
  const restored = await readAppearance();
  assert.equal(restored.showNewYearUi, false);
  assert.equal(restored.showXmasUi, false);
  assert.equal(restored.vimithaThemeEnabled, false);
});

test("appearance reads are public without audit details; only administrators can set a strict boolean", async (t) => {
  fixture(t);
  const token = await adminSession(t);
  const app = express();
  app.use(express.json());
  app.use("/api/appearance", appearanceRoutes);
  app.use("/api/admin", adminRoutes);
  app.use((err, req, res, next) =>
    res.status(err.status ?? 500).json({ error: err.message }),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const adminPath = base + "/api/admin/appearance";
  assert.equal((await fetch(adminPath)).status, 401);
  const userHeaders = {
    Authorization: `Bearer ${signAccessToken({ _id: "000000000000000000000003" }, "000000000000000000000003")}`,
    "Content-Type": "application/json",
  };
  assert.equal(
    (
      await fetch(adminPath, {
        method: "POST",
        headers: userHeaders,
        body: JSON.stringify({ vimithaThemeEnabled: false }),
      })
    ).status,
    401,
  );
  assert.equal((await readAppearance()).vimithaThemeEnabled, true);
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  for (const body of [
    { sidebarBlurEnabled: false },
    { showXmasUi: "false" },
    { showNewYearUi: "false" },
    { showNewYearUi: 1 },
    { showNewYearUi: null },
    { showNewYearUi: true, showXmasUi: true },
    { vimithaThemeEnabled: "false" },
    { vimithaThemeEnabled: 0 },
    {},
    { vimithaThemeEnabled: false, hiddenMenus: false },
    { vimithaThemeEnabled: false, updatedBy: "spoof@example.com" },
  ]) {
    assert.equal(
      (
        await fetch(adminPath, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        })
      ).status,
      422,
    );
  }
  for (const enabled of [false, true]) {
    const saved = await fetch(adminPath, {
      method: "POST",
      headers,
      body: JSON.stringify({ vimithaThemeEnabled: enabled }),
    });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).updatedBy, "admin@example.com");
    const publicResult = await fetch(base + "/api/appearance");
    assert.equal(publicResult.headers.get("cache-control"), "no-store");
    assert.deepEqual(await publicResult.json(), {
      vimithaThemeEnabled: enabled,
      showXmasUi: false,
      showNewYearUi: true,
    });
    assert.equal(
      (await (await fetch(adminPath, { headers })).json()).vimithaThemeEnabled,
      enabled,
    );
  }
  for (const [setting, value, expected] of [
    ["showNewYearUi", false, { vimithaThemeEnabled: true, showXmasUi: false, showNewYearUi: false }],
    ["showXmasUi", true, { vimithaThemeEnabled: true, showXmasUi: true, showNewYearUi: false }],
    ["vimithaThemeEnabled", false, { vimithaThemeEnabled: false, showXmasUi: true, showNewYearUi: false }],
    ["showNewYearUi", true, { vimithaThemeEnabled: false, showXmasUi: false, showNewYearUi: true }],
    ["showXmasUi", false, { vimithaThemeEnabled: false, showXmasUi: false, showNewYearUi: true }],
    ["showXmasUi", true, { vimithaThemeEnabled: false, showXmasUi: true, showNewYearUi: false }],
  ]) {
    const response = await fetch(adminPath, {
      method: "POST", headers, body: JSON.stringify({ [setting]: value }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await (await fetch(base + "/api/appearance")).json(), expected);
  }
});
