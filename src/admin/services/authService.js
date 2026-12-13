import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { adminEnv, requireAdminConfigured } from "../env.js";
import { AdminSession } from "../../models/AdminSession.js";
import { AppError } from "../../utils/http.js";

const ISSUER = "zyrava-admin";
const AUDIENCE = "zyrava-admin-web";

// Password rotation invalidates outstanding sessions, including across replicas.
function signingKey() {
  return crypto.createHmac("sha256", adminEnv.jwtSecret)
    .update("zyrava-admin-session-v1\0").update(adminEnv.password).digest();
}

function safeEqual(left, right) {
  const a = crypto.createHash("sha256").update(String(left)).digest();
  const b = crypto.createHash("sha256").update(String(right)).digest();
  return crypto.timingSafeEqual(a, b);
}

export async function login({ email, password }) {
  requireAdminConfigured();

  if (typeof email !== "string" || typeof password !== "string") {
    throw new AppError(422, "Email and password are required.");
  }

  const emailMatches = safeEqual(email.trim().toLowerCase(), adminEnv.email);
  const configuredHash = adminEnv.password.startsWith("$2");
  const passwordMatches = configuredHash
    ? await bcrypt.compare(password, adminEnv.password)
    : safeEqual(password, adminEnv.password);

  if (!emailMatches || !passwordMatches) {
    throw new AppError(401, "Invalid administrator credentials.");
  }

  const id = crypto.randomUUID();
  const expirySeconds = Math.floor(Date.now() / 1000 + adminEnv.sessionHours * 3600);
  const expiresAt = new Date(expirySeconds * 1000);
  const token = jwt.sign(
    { sub: "admin", email: adminEnv.email, typ: "admin-access", exp: expirySeconds },
    signingKey(),
    {
      jwtid: id,
      algorithm: "HS256",
      issuer: ISSUER,
      audience: AUDIENCE,
    }
  );

  await AdminSession.create({ _id: id, expiresAt });
  return {
    token,
    expiresAt,
    admin: { email: adminEnv.email },
    config: { allowDelete: adminEnv.allowDelete, apiUrl: adminEnv.apiUrl },
  };
}

export async function getSession(token) {
  let payload;
  try {
    payload = jwt.verify(token, signingKey(), {
      algorithms: ["HS256"], issuer: ISSUER, audience: AUDIENCE, subject: "admin",
    });
  } catch {
    return null;
  }
  if (payload.typ !== "admin-access" || payload.email !== adminEnv.email ||
      typeof payload.jti !== "string" || !Number.isSafeInteger(payload.exp)) return null;

  // MongoDB's expiry cleanup is asynchronous. Enforce the deadline on every read.
  const row = await AdminSession.findById(payload.jti).lean();
  if (!row || row.expiresAt.getTime() <= Date.now()) return null;
  return { id: payload.jti, email: payload.email, expiresAt: row.expiresAt };
}

export async function logout(sessionId) {
  await AdminSession.deleteOne({ _id: sessionId });
}
