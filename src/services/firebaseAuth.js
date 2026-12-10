import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { env } from "../config/env.js";
import { AppError } from "../utils/http.js";

export async function verifySocialToken(idToken) {
  if (!env.firebaseProjectId) throw new AppError(503, "Google sign-in is not configured.");
  const app = getApps().find(entry => entry.name === "zyrava-social")
    ?? initializeApp({ projectId: env.firebaseProjectId }, "zyrava-social");
  let claims;
  try {
    claims = await getAuth(app).verifyIdToken(idToken);
  } catch {
    throw new AppError(401, "Your sign-in could not be verified. Open Google sign-in again.");
  }
  if (claims.firebase?.sign_in_provider !== "google.com" || claims.firebase?.tenant) {
    throw new AppError(401, "Sign in with Google to continue.");
  }
  return claims;
}
