import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { lookupLocation } from "../../utils/locationDatabase.js";

const regionNames =
  typeof Intl.DisplayNames === "function"
    ? new Intl.DisplayNames(["en"], { type: "region" })
    : null;

export function cleanIp(value) {
  const text = String(value ?? "").trim();
  return isIP(text) ? ipaddr.process(text).toString() : null;
}

export function lookupIp(value) {
  const ip = cleanIp(value);
  const publicIp = ip && ipaddr.parse(ip).range() === "unicast";
  const found = publicIp ? lookupLocation(ip) : null;
  const [lat, lon] = found?.ll ?? [];
  const hasPoint = Number.isFinite(lat) && Math.abs(lat) <= 90 &&
    Number.isFinite(lon) && Math.abs(lon) <= 180 && (lat !== 0 || lon !== 0);
  const addressType = !value ? "missing" : !ip ? "invalid" : publicIp ? "public" : "non-public";
  return {
    ip,
    addressType,
    country: found?.country || null,
    countryName: countryName(found?.country),
    region: found?.region || null,
    city: found?.city || null,
    timezone: found?.timezone || null,
    coordinates: hasPoint ? { lat, lon } : null,
    accuracyKm: hasPoint && found.area > 0 ? found.area : null,
  };
}

export function countryName(code) {
  if (!code) return null;
  try {
    return regionNames?.of(code) ?? code;
  } catch {
    return code;
  }
}
