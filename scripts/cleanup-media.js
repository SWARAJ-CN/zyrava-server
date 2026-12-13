import "dotenv/config";
import mongoose from "mongoose";
import { cleanupUploads } from "../src/services/mediaService.js";
try {
  await mongoose.connect(process.env.MONGO_URI);
  await cleanupUploads();
} finally { await mongoose.disconnect(); }
