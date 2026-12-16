import { randomUUID } from "node:crypto";
import { adminEnv } from "../../src/admin/env.js";
import { login } from "../../src/admin/services/authService.js";
import { AdminSession } from "../../src/models/AdminSession.js";

// Use the same login and session lookup as the admin client, with a temporary
// test identity and a test-local session store. No deployment settings needed.
export async function adminSession(t) {
  const previous = { ...adminEnv };
  const credentials = { email: "admin@example.com", password: randomUUID() };
  Object.assign(adminEnv, credentials, { configured: true, jwtSecret: randomUUID() });
  t.after(() => Object.assign(adminEnv, previous));
  const sessions = new Map();
  t.mock.method(AdminSession, "create", async row => { sessions.set(row._id, row); return row; });
  t.mock.method(AdminSession, "findById", id => ({ lean: async () => sessions.get(id) }));
  return (await login(credentials)).token;
}
