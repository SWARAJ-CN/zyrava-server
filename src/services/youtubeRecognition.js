import { AppError } from "../utils/http.js";

function sameRecording(a, b) {
  if (a.isrc && b.isrc) return a.isrc === b.isrc;
  if (a.key && b.key) return a.key === b.key;
  return a.title === b.title && a.artist === b.artist;
}

// A shared sample can cause a spurious top hit. If another fingerprint
// candidate advances by the same amount as the video, the two excerpts
// may still belong to one continuous recording.
function aligned(a, b) {
  return a.matches.some(first => first.id && Number.isFinite(first.offset) &&
    b.matches.some(second => first.id === second.id && Number.isFinite(second.offset) &&
      Math.abs((second.offset - first.offset) - (b.start - a.start)) < 0.5));
}

// Keep excerpts private to the server. Only fingerprints leave the recognizer,
// and only the resolved credits are passed back to the catalogue search.
export async function recognizeVideo(sample, signal, recognizer) {
  const { videoTitle, clips } = JSON.parse(sample.toString("utf8"));
  const { Shazam, NoMatchesFoundError, ShazamNetworkError } = await import("shazamio-api");
  const client = recognizer ?? new Shazam({ timezone: "UTC" });
  async function match(clip) {
    try {
      const { track, matches } = await client.recognize(Buffer.from(clip.wav, "base64"), {
        seconds: 12, signal: AbortSignal.any([signal, AbortSignal.timeout(7500)]),
      });
      if (!Array.isArray(matches) || !matches.length || typeof track?.title !== "string" || !track.title.trim() ||
          typeof track.subtitle !== "string" || !track.subtitle.trim()) return null;
      const rows = track.sections?.[0]?.metadata;
      const album = Array.isArray(rows) && rows.find(row => row?.title === "Album")?.text;
      return {
        start: clip.start, matches, key: track.key, isrc: track.isrc, title: track.title.trim(), artist: track.subtitle.trim(),
        album: typeof album === "string" ? album.trim() : undefined,
      };
    } catch (error) {
      if (error instanceof NoMatchesFoundError) return null;
      throw error;
    }
  }
  const results = await Promise.allSettled(clips.slice(0, 2).map(match));
  signal.throwIfAborted();
  // Retry a single transient failure before deciding whether the sections
  // agree. A genuine no-match or provider rate limit is never retried.
  const retry = results.findIndex(r => r.status === "rejected" && r.reason instanceof ShazamNetworkError &&
    (r.reason.status == null || r.reason.status >= 500));
  if (retry !== -1) {
    [results[retry]] = await Promise.allSettled([match(clips[retry])]);
    signal.throwIfAborted();
  }
  const hits = results.flatMap(r => r.status === "fulfilled" && r.value ? [r.value] : []);
  if (!hits.length) {
    if (results.some(r => r.status === "rejected")) throw new AppError(503, "Audio recognition unavailable.");
    return null;
  }
  let recording = hits[0];
  if (hits.length === 2 && !sameRecording(...hits)) {
    const conflict = new AppError(409, "Multiple recordings detected.");
    if (!clips[2] || !aligned(...hits)) throw conflict;
    const third = await match(clips[2]).catch(() => null);
    signal.throwIfAborted();
    recording = third && hits.find(hit => sameRecording(hit, third) && aligned(hit, third));
    if (!recording) throw conflict;
  }
  const { title, artist, album } = recording;
  return { title, artist, album, videoTitle };
}
