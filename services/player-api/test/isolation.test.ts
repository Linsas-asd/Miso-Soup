import assert from "node:assert/strict";
import { argon2Sync, randomBytes } from "node:crypto";
import test from "node:test";
import type { EmailMessage, EmailProvider } from "../../../packages/player-contracts/src/index.ts";
import { createPlayerApi } from "../src/app.ts";
import { MemoryPlayerStore } from "../src/store.ts";
import { createAdminApi } from "../../admin-api/src/server.ts";
import { MemoryAdminRepository } from "../../admin-api/src/repository.ts";

const PLAYER_SECRET = "independent-player-secret-for-isolation-test";
const ADMIN_SECRET = "independent-admin-secret-for-isolation-test";
const ADMIN_PASSWORD = "correct horse battery staple";
const CONFIRMATION = "ISOLATION-CONFIRMATION";
const ORIGIN = "http://127.0.0.1:5173";

class CaptureMail implements EmailProvider {
  readonly messages: EmailMessage[] = [];
  async send(message: EmailMessage): Promise<void> { this.messages.push(message); }
}

function adminHash(): string {
  const salt = randomBytes(16);
  const digest = argon2Sync("argon2id", { message: ADMIN_PASSWORD, nonce: salt, parallelism: 1, tagLength: 32, memory: 1024, passes: 2 });
  return `$argon2id$v=19$m=1024,t=2,p=1$${salt.toString("base64")}$${digest.toString("base64")}`;
}

async function json(base: string, path: string, method = "GET", body?: unknown, token?: string): Promise<{ status: number; data: any; error?: any }> {
  const response = await fetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, ...await response.json() as Record<string, unknown> } as { status: number; data: any; error?: any };
}

test("player and admin processes reject each other's routes and real session tokens", async (t) => {
  const mail = new CaptureMail();
  const player = createPlayerApi({ sessionSecret: PLAYER_SECRET, port: 0, host: "127.0.0.1", origins: [ORIGIN], store: new MemoryPlayerStore(), emailProvider: mail, puzzles: { load: async () => [] } });
  const admin = createAdminApi({ admin: { id: "deployment-admin", email: "admin@example.com", passwordHash: adminHash() }, sessionSecret: ADMIN_SECRET, actionConfirmation: CONFIRMATION, webOrigins: [ORIGIN], repository: new MemoryAdminRepository(), clock: () => new Date("2026-11-30T00:00:00.000Z") });
  const playerPort = await player.start();
  await new Promise<void>((resolve) => admin.server.listen(0, "127.0.0.1", resolve));
  const adminAddress = admin.server.address();
  assert.ok(adminAddress && typeof adminAddress !== "string");
  t.after(async () => { await player.close(); await admin.close(); });
  const playerBase = `http://127.0.0.1:${playerPort}`;
  const adminBase = `http://127.0.0.1:${adminAddress.port}`;

  assert.equal((await json(playerBase, "/api/auth/register", "POST", { email: "player@example.com", password: "correct horse battery staple" })).status, 202);
  const verification = new URL(mail.messages[0]!.actionUrl!).searchParams.get("token")!;
  assert.equal((await json(playerBase, "/api/auth/verify", "POST", { token: verification })).status, 200);
  const playerLogin = await json(playerBase, "/api/auth/login", "POST", { email: "player@example.com", password: "correct horse battery staple" });
  assert.equal(playerLogin.status, 200);
  assert.equal(playerLogin.data.audience, "player-api");
  const adminLogin = await json(adminBase, "/api/admin/login", "POST", { email: "admin@example.com", password: ADMIN_PASSWORD });
  assert.equal(adminLogin.status, 200);
  const payload = JSON.parse(Buffer.from(adminLogin.data.token.split(".")[1], "base64url").toString("utf8")) as { aud: string };
  assert.equal(payload.aud, "admin-api");

  assert.equal((await json(playerBase, "/api/admin/me", "GET", undefined, adminLogin.data.token)).status, 404);
  assert.equal((await json(adminBase, "/api/me", "GET", undefined, playerLogin.data.token)).status, 404);
  assert.equal((await json(adminBase, "/api/admin/me", "GET", undefined, playerLogin.data.token)).status, 401);
  assert.equal((await json(playerBase, "/api/me", "GET", undefined, adminLogin.data.token)).status, 401);
  assert.equal((await json(playerBase, "/api/me", "GET", undefined, playerLogin.data.token)).status, 200);
  assert.equal((await json(adminBase, "/api/admin/me", "GET", undefined, adminLogin.data.token)).status, 200);
  assert.notEqual(PLAYER_SECRET, ADMIN_SECRET);
});
