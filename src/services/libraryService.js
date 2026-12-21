import { randomBytes } from "node:crypto";
import mongoose from "mongoose";
import { LikedSong, LikedSongOrder } from "../models/LikedSong.js";
import { Playlist } from "../models/Playlist.js";
import { AppError } from "../utils/http.js";
import {
  MAX_LIKED,
  MAX_PLAYLISTS,
  MAX_SONGS_PER_PLAYLIST
} from "../validators/library.js";

const NOT_FOUND = "That playlist is not in your library.";

/** Newest first; `_id` breaks ties in the order the rows were written. */
const RECENT = { createdAt: -1, _id: -1 };

const duplicate = (error) => error?.code === 11000;

/** Subdocuments can leave optional fields unset — answer with the app's shape. */
export function toSong(song) {
  return {
    id: song.id,
    title: song.title,
    artist: song.artist ?? "",
    album: song.album ?? "",
    year: song.year ?? "",
    language: song.language ?? "",
    duration: song.duration ?? 0,
    image: song.image ?? "",
    imageLarge: song.imageLarge ?? "",
    streamUrl: song.streamUrl ?? "",
    pageUrl: song.pageUrl ?? "",
  };
}

function toPlaylist(playlist) {
  return {
    key: playlist.key,
    name: playlist.name,
    songs: (playlist.songs ?? []).map(toSong),
    createdAt: playlist.createdAt,
  };
}

function orderedLikes(liked, order) {
  if (!order?.rows.length) return liked;
  const rank = new Map(order.rows.map((id, index) => [String(id), index]));
  // Stable sort keeps new likes ahead of the custom order, newest first.
  return liked.sort((a, b) => (rank.get(String(a._id)) ?? -1) - (rank.get(String(b._id)) ?? -1));
}

export async function readLibrary(userId) {
  const [liked, order, playlists] = await Promise.all([
    LikedSong.find({ user: userId }).sort(RECENT).lean(),
    LikedSongOrder.findById(userId).lean(),
    Playlist.find({ user: userId }).sort(RECENT).lean(),
  ]);

  return {
    liked: orderedLikes(liked, order).map((row) => toSong(row.song)),
    playlists: playlists.map(toPlaylist),
  };
}

export async function moveLike(userId, { songId, targetId, position }) {
  // Reapply a relative move if another tab saved an order at the same time.
  for (let attempt = 0; attempt < 3; attempt++) {
    const [liked, saved] = await Promise.all([
      LikedSong.find({ user: userId }).select("songId").sort(RECENT).lean(),
      LikedSongOrder.findById(userId),
    ]);
    const rows = orderedLikes(liked, saved);
    const from = rows.findIndex(row => row.songId === songId);
    const target = rows.findIndex(row => row.songId === targetId);
    if (from < 0 || target < 0) throw new AppError(409, "Your liked songs have changed. Refresh and try again.");
    const to = target + Number(position === "after") - Number(from < target);
    if (from === to) return;
    const [moved] = rows.splice(from, 1);
    rows.splice(to, 0, moved);
    const order = saved ?? new LikedSongOrder({ _id: userId });
    order.rows = rows.map(row => row._id);
    try {
      await order.save();
      return;
    } catch (error) {
      if (!duplicate(error) && !(error instanceof mongoose.Error.VersionError)) throw error;
    }
  }
  throw new AppError(409, "Your liked songs have changed. Refresh and try again.");
}

/**
 * Saves tracks by id, so sending one that is already liked refreshes its
 * snapshot instead of duplicating it. The app sends oldest-first when it lifts
 * a device's whole library, which keeps this order on read.
 */
export async function addLikes(userId, songs) {
  const keys = [...new Set(songs.map((song) => song.id))];
  // The connection sanitizes filters, so an operator here is declared trusted.
  const known = await LikedSong.find({ user: userId, songId: mongoose.trusted({ $in: keys }) })
    .select("songId")
    .lean();
  const seen = new Set(known.map((row) => row.songId));
  const incoming = keys.filter((id) => !seen.has(id)).length;

  const held = await LikedSong.countDocuments({ user: userId });
  if (held + incoming > MAX_LIKED) throw new AppError(409, "Liked songs has reached its limit.");

  await LikedSong.bulkWrite(
    songs.map((song) => ({
      updateOne: {
        filter: { user: userId, songId: song.id },
        update: { $set: { song } },
        upsert: true,
      },
    }))
  );

  return songs.map(toSong);
}

export async function removeLike(userId, songId) {
  await LikedSong.deleteOne({ user: userId, songId });
}

/**
 * Creates a list, or returns the one a retried request already made — the key
 * comes from the app, so its optimistic tile and this row are the same list.
 */
export async function createPlaylist(userId, key, name) {
  const held = await Playlist.countDocuments({ user: userId });
  if (held >= MAX_PLAYLISTS) throw new AppError(409, "That is enough playlists for now.");

  try {
    const created = await Playlist.create({
      user: userId,
      key,
      name,
      nameLower: name.toLowerCase(),
    });
    return toPlaylist(created);
  } catch (error) {
    if (!duplicate(error)) throw error;
  }

  const existing = await Playlist.findOne({ user: userId, key }).lean();
  if (existing) return toPlaylist(existing);
  throw new AppError(409, "You already have a playlist with that name.");
}

export async function deletePlaylist(userId, key) {
  const removed = await Playlist.deleteOne({ user: userId, key });
  if (!removed.deletedCount) throw new AppError(404, NOT_FOUND);
}

// Library fields come from the client. Exclude local files, private URLs and
// off-site links when building a public, playable copy.
function catalogueUrl(value) {
  if (!value) return "";
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port ||
        !/^(?:[a-z0-9-]+\.)*saavncdn\.com$/.test(url.hostname)) return "";
    return "https://" + url.hostname + url.pathname;
  } catch {
    return "";
  }
}

function publicSongs(playlist) {
  return playlist.songs.flatMap(song => {
    const streamUrl = catalogueUrl(song.streamUrl);
    if (!streamUrl || !/^[\w-]{1,64}$/.test(song.id)) return [];
    return [{
      ...toSong(song), pageUrl: "", streamUrl,
      image: catalogueUrl(song.image), imageLarge: catalogueUrl(song.imageLarge),
    }];
  });
}

export async function sharePlaylist(userId, key) {
  const playlist = await Playlist.findOne({ user: userId, key }).select("+shareToken +sharedSongIds").lean();
  if (!playlist) throw new AppError(404, NOT_FOUND);
  const ids = publicSongs(playlist).map(song => song.id);
  if (!ids.length) throw new AppError(422, "This playlist has no shareable tracks.");
  if (playlist.shareToken && JSON.stringify(ids) === JSON.stringify(playlist.sharedSongIds)) {
    return "shared-" + playlist.shareToken;
  }
  // Re-sharing an edited list issues a new link, so previous recipients
  // never gain access to new tracks through their old link.
  const token = randomBytes(24).toString("base64url");
  const result = await Playlist.updateOne(
    { _id: playlist._id, user: userId, shareToken: playlist.shareToken ?? null },
    { $set: { shareToken: token, sharedSongIds: ids } }
  );
  if (!result.matchedCount) throw new AppError(409, "The playlist changed. Try sharing it again.");
  return "shared-" + token;
}

export async function readSharedPlaylist(token) {
  if (typeof token !== "string" || !/^[\w-]{32}$/.test(token)) throw new AppError(404, NOT_FOUND);
  const playlist = await Playlist.findOne({ shareToken: token }).select("name songs +sharedSongIds").lean();
  if (!playlist) throw new AppError(404, NOT_FOUND);
  const included = new Set(playlist.sharedSongIds);
  const songs = publicSongs(playlist).filter(song => included.has(song.id));
  return {
    id: "shared-" + token, title: playlist.name, songs, songCount: songs.length,
    image: songs[0]?.imageLarge || songs[0]?.image || "", language: "", pageUrl: "",
  };
}

/** Appends in the order given, skipping whatever the list already holds. */
export async function addSongs(userId, key, songs) {
  const playlist = await Playlist.findOne({ user: userId, key });
  if (!playlist) throw new AppError(404, NOT_FOUND);

  const held = new Set(playlist.songs.map((entry) => entry.id));
  const fresh = songs.filter((song) => !held.has(song.id));
  if (!fresh.length) return toPlaylist(playlist);

  if (playlist.songs.length + fresh.length > MAX_SONGS_PER_PLAYLIST) {
    throw new AppError(409, "That playlist is full — start another one.");
  }

  playlist.songs.push(...fresh);
  await playlist.save();
  return toPlaylist(playlist);
}

export async function removeSong(userId, key, songId) {
  const updated = await Playlist.findOneAndUpdate(
    { user: userId, key },
    { $pull: { songs: { id: songId } } },
    { new: true }
  ).lean();

  if (!updated) throw new AppError(404, NOT_FOUND);
  return toPlaylist(updated);
}
