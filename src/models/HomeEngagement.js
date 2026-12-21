import mongoose from "mongoose";

const { Schema } = mongoose;
export const FeedbackPrompt = mongoose.model("FeedbackPrompt", new Schema({
  _id: String,
  enabled: Boolean,
  round: String,
}));

export const SharePrompt = mongoose.model("SharePrompt", new Schema({
  _id: String,
  enabled: Boolean,
  round: String,
  artwork: { type: Buffer, select: false },
  artworkVersion: String,
}));

export const ListenerFeedback = mongoose.model("ListenerFeedback", new Schema({
  _id: String, // Listener ID for new reviews. Older IDs include the round.
  user: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  rating: Number,
  message: String,
  createdAt: { type: Date, default: Date.now, index: true },
}));

export const FeedAd = mongoose.model("FeedAd", new Schema({
  message: String,
  thumbnail: { type: Buffer, select: false },
  button: new Schema({ label: { type: String, required: true }, url: { type: String, required: true } }, { _id: false }),
  enabled: { type: Boolean, default: true },
}, { timestamps: true }));

export const AdView = mongoose.model("AdView", new Schema({
  _id: String, // Stable across retries of the same page impression.
  ad: { type: Schema.Types.ObjectId, required: true, index: true },
}));
