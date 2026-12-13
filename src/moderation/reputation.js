import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { LinkifyIt } from "linkify-it";
import tlds from "tlds" with { type: "json" };

// Only this fixed feed is fetched. No listener URL or host is sent to a resolver.
const source = "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/tif.medium-onlydomains.txt";
const folder = new URL("../../.moderation-cache/", import.meta.url);
const file = new URL("domains.txt", folder);
const interval = 6 * 3600000;
const maxAge = 36 * 3600000;
const detector = new LinkifyIt({ fuzzyLink: true }).tlds(tlds).set({ fuzzyEmail: false, fuzzyIP: true });
let current;
let updating;

export function riskHosts(text) {
  const hosts = new Set();
  for (const match of detector.match(text) ?? []) {
    try {
      const url = new URL(match.url, "https://placeholder.invalid");
      if (["http:", "https:", "ftp:"].includes(url.protocol)) {
        hosts.add(url.hostname.toLowerCase().replace(/\.+$/, ""));
      }
    } catch { /* Unparseable text isn't evidence of phishing. */ }
  }
  return hosts;
}

export function listedHost(host, domains) {
  for (let part = host; part.includes("."); part = part.slice(part.indexOf(".") + 1)) {
    if (domains.has(part)) return true;
  }
  return false;
}

async function parseFeed(text, timestamp) {
  const domains = new Set();
  let count = 0;
  for (const row of text.split("\n")) {
    if (++count % 5000 === 0) await yieldTurn();
    const host = row.trim().toLowerCase();
    if (host.length <= 253 && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)) domains.add(host);
  }
  if (domains.size < 1000) throw new Error("Incomplete domain list");
  return { domains, timestamp };
}

async function refresh() {
  if (!current) {
    try {
      const { mtimeMs } = await stat(file);
      if (Date.now() - mtimeMs < maxAge) current = await parseFeed(await readFile(file, "utf8"), mtimeMs);
    } catch { /* First installation or interrupted cache write. */ }
  }
  if (current && Date.now() - current.timestamp < interval) return;
  const response = await fetch(source, { redirect: "error", signal: AbortSignal.timeout(45000) });
  if (!response.ok || !response.body) return;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 24 * 1024 ** 2) return;
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  current = await parseFeed(text, Date.now());
  await mkdir(folder, { recursive: true });
  const tmp = new URL("domains-" + process.pid + ".tmp", folder);
  await writeFile(tmp, text);
  await rename(tmp, file);
}

export function startReputationUpdates() {
  const update = () => updating ??= refresh().catch(() => {
    console.warn("[moderation] Domain list refresh delayed.");
  }).finally(() => { updating = null; });
  void update();
  const timer = setInterval(update, 15 * 60000);
  timer.unref();
  return () => clearInterval(timer);
}

export function reputationStatus() {
  return {
    ready: !!current && Date.now() - current.timestamp < maxAge,
    updatedAt: current?.timestamp ?? null,
  };
}

export function checkLinks(text) {
  const hosts = riskHosts(text);
  if (!hosts.size) return null;
  if (!reputationStatus().ready) return "scan_unavailable";
  for (const host of hosts) if (listedHost(host, current.domains)) return "listed_link";
  return null;
}
