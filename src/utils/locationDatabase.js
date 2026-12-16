import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";

const require = createRequire(import.meta.url);

// The bundled geoip-lite 2.0.3 tables use about 104 MiB when loaded in full.
// Keep at most 5 MiB of data pages across the three tables, leaving memory
// for the chat scanner. Pages contain public database rows, never user keys.
const pageRows = 128;
const pageLimit = 256;

function table(name, width, files) {
  const fd = openSync(require.resolve("geoip-lite/data/" + name + ".dat"), "r");
  files.push(fd);
  const size = fstatSync(fd).size;
  if (!size || size % width) throw new Error("Invalid location data");
  const pages = new Map();
  const pageBytes = width * pageRows;
  return {
    count: size / width,
    row(index) {
      const page = Math.floor(index / pageRows);
      let buffer = pages.get(page);
      if (buffer) {
        pages.delete(page); // Reinsert below as the most recently used page.
      } else {
        const start = page * pageBytes;
        if (pages.size === pageLimit) {
          const oldest = pages.keys().next().value;
          buffer = pages.get(oldest);
          pages.delete(oldest);
        } else buffer = Buffer.alloc(pageBytes);
        const length = Math.min(pageBytes, size - start);
        if (readSync(fd, buffer, 0, length, start) !== length) throw new Error("Incomplete location data");
      }
      pages.set(page, buffer);
      const offset = (index % pageRows) * width;
      return buffer.subarray(offset, offset + width);
    },
  };
}

function cityFields(row, offset, names) {
  const index = row.readUInt32BE(offset);
  if (index >= names.count) return null;
  const name = names.row(index);
  const field = (from, to) => name.toString("utf8", from, to).split("\0", 1)[0];
  return {
    country: field(0, 2), region: field(2, 5), timezone: field(10, 42), city: field(42, 88),
    ll: [row.readInt32BE(offset + 4) / 10000, row.readInt32BE(offset + 8) / 10000],
    area: row.readUInt32BE(offset + 12),
  };
}

function openDatabase() {
  // Other versions and custom datasets may have a different record layout.
  if (require("geoip-lite/package.json").version !== "2.0.3" || process.env.GEODATADIR || globalThis.geodatadir) {
    return require("geoip-lite").lookup;
  }
  let v4, v6, names;
  const files = [];
  try {
    v4 = table("geoip-city", 24, files);
    v6 = table("geoip-city6", 48, files);
    names = table("geoip-city-names", 88, files);
  } catch {
    for (const fd of files) closeSync(fd);
    console.warn("[location] Local city database unavailable.");
    return () => null;
  }
  return ip => {
    if (!isIP(ip)) return null;
    const address = ipaddr.process(ip);
    if (address.range() === "private") return null;
    const bytes = Buffer.from(address.toByteArray());
    const ranges = bytes.length === 4 ? v4 : v6;
    // Big-endian start and end addresses. The IPv6 table is indexed by /64.
    const key = bytes.subarray(0, 8);
    let low = 0, high = ranges.count - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const row = ranges.row(middle);
      if (key.compare(row, 0, key.length) < 0) high = middle - 1;
      else if (key.compare(row, bytes.length, bytes.length + key.length) > 0) low = middle + 1;
      else return cityFields(row, bytes.length * 2, names);
    }
    return null;
  };
}

const readLocation = openDatabase();
export function lookupLocation(ip) {
  try { return readLocation(ip); }
  catch { return null; } // An unavailable location must never block sign-in.
}
