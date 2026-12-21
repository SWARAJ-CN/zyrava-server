import mongoose from "mongoose";
import { songSnapshot } from "./songSnapshot.js";

/**
 * One row per liked track, per account. The unique index is what keeps a
 * double-tap (or a replayed request) from storing a song twice.
 */
const likedSongSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    /** The catalogue id, not this document's own. */
    songId: { type: String, required: true, maxlength: 64 },
    song: { type: songSnapshot, required: true },
  },
  { timestamps: true }
);

likedSongSchema.index({ user: 1, songId: 1 }, { unique: true });

export const LikedSong = mongoose.model("LikedSong", likedSongSchema, "liked_songs");

// One atomic ordering per account. Referencing like rows means a re-liked song
// gets a fresh position at the top, even if its previous row was in the order.
export const LikedSongOrder = mongoose.model("LikedSongOrder", new mongoose.Schema({
  _id: mongoose.Schema.Types.ObjectId,
  rows: [mongoose.Schema.Types.ObjectId],
}, { optimisticConcurrency: true }), "liked_song_orders");
