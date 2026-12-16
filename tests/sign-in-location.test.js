import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { lookupIp } from "../src/admin/lib/geo.js";
import { readSessionIp } from "../src/utils/sessionIp.js";
import { lookupLocation } from "../src/utils/locationDatabase.js";

test("bounded location pages preserve the bundled IPv4 and IPv6 results across evictions", async () => {
  const { default: reference } = await import("geoip-lite");
  const fields = row => row?.country
    ? [row.country, row.region, row.city, row.timezone, row.ll, row.area]
    : null;
  const check = value => assert.deepEqual(fields(lookupLocation(value)), fields(reference.lookup(value)));
  check("::ffff:81.2.69.160");
  // Only local table lookups, including more unique locations than the cache.
  for (let n = 0; n < 512; n++) {
    check([1 + n % 220, n % 253, (n * 31) % 256, 1].join("."));
    check((0x2000 + n).toString(16) + ":4860::1");
  }
  check("81.2.69.160");
  check("2001:4860:4860::8888");
});

test("private, reserved, missing, and invalid IPs have no map point", () => {
  for (const ip of ["10.199.108.123", "::ffff:a00:1", "fd00::1", "fe90::1", "192.0.2.8", "100.64.0.1", "127.0.0.1"]) {
    const location = lookupIp(ip);
    assert.equal(location.addressType, "non-public", ip);
    assert.equal(location.coordinates, null);
  }
  assert.equal(lookupIp().addressType, "missing");
  assert.equal(lookupIp("not an address").addressType, "invalid");
});

test("public map coordinates and country come from the local IP database", () => {
  const location = lookupIp("::ffff:81.2.69.160");
  assert.equal(location.ip, "81.2.69.160");
  assert.equal(location.addressType, "public");
  assert.ok(location.country);
  assert.ok(Number.isFinite(location.coordinates.lat));
  assert.ok(Number.isFinite(location.coordinates.lon));
});

test("the account API only accepts fresh, authenticated IP handoffs", () => {
  const ip = "81.2.69.160";
  const secret = "local-test-key";
  function signed(time) {
    const payload = time + "|" + ip;
    return payload + "|" + createHmac("sha256", secret).update(payload).digest("hex");
  }
  const req = header => ({ ip: "10.199.108.123", get: () => header });
  const valid = signed(Date.now());
  assert.equal(readSessionIp(req(valid), secret), ip);
  for (const header of [undefined, valid.replace(ip, "8.8.8.8"), signed(Date.now() - 120000), valid + "|x", "123"]) {
    assert.equal(readSessionIp(req(header), secret), "10.199.108.123");
  }
  assert.equal(readSessionIp(req(valid), ""), "10.199.108.123");
});
