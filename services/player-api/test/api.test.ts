import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { EmailMessage, EmailProvider, PlayerStore } from "../../../packages/player-contracts/src/index.ts";
import { createPlayerApi, type AuditEvent, type PlayerApiOptions } from "../src/app.ts";
import { JsonPlayerStore, MemoryPlayerStore } from "../src/store.ts";
import { hashPassword, verifyPassword } from "../src/password.ts";
import { HttpEmailProvider, SmtpEmailProvider } from "../src/email.ts";
import { FilePublishedPuzzleSource } from "../src/catalog.ts";
import { createPublishedPuzzleCatalog, publicPuzzle, samplePuzzle } from "../../../packages/domain/src/index.ts";

const PASSWORD = "correct horse battery staple";
const NEW_PASSWORD = "a completely new password";
const SECRET = "test-only-independent-session-secret-32-chars";
const ORIGIN = "http://127.0.0.1:5173";

class CaptureEmailProvider implements EmailProvider {
  readonly messages: EmailMessage[] = [];
  fail = false;
  async send(message: EmailMessage) { if (this.fail) throw new Error("MAIL_SEND_FAILED"); this.messages.push(message); }
}

interface Reply { status: number; body: { data?: any; error?: { code: string; message: string }; traceId: string }; headers: Headers; }

class Harness {
  readonly api;
  readonly mail = new CaptureEmailProvider();
  readonly audits: AuditEvent[] = [];
  readonly store: PlayerStore;
  time = 1_800_000_000_000;
  base!: string;

  private constructor(options: Partial<PlayerApiOptions> = {}, store?: PlayerStore) {
    this.store = store ?? new MemoryPlayerStore();
    this.api = createPlayerApi({ sessionSecret: SECRET, port: 0, origins: [ORIGIN], emailProvider: this.mail, store: this.store, now: () => this.time, logger: (event) => this.audits.push(event), puzzles: { load: async () => [publicPuzzle({ ...samplePuzzle, id: "puz_public", title: "Public puzzle" })] }, ...options });
  }

  static async create(options: Partial<PlayerApiOptions> = {}, store?: PlayerStore): Promise<Harness> {
    const harness = new Harness(options, store);
    const port = await harness.api.start();
    harness.base = `http://127.0.0.1:${port}`;
    return harness;
  }

  async request(path: string, method = "GET", body?: unknown, token?: string, origin?: string): Promise<Reply> {
    const response = await fetch(`${this.base}${path}`, { method, headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(origin ? { Origin: origin } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() as Reply["body"], headers: response.headers };
  }

  async register(email = " Player@Example.COM "): Promise<Reply> {
    return this.request("/api/auth/register", "POST", { email, password: PASSWORD });
  }

  verifyToken(email = "player@example.com", index = 0): string {
    const message = this.mail.messages.filter((item) => item.to === email)[index];
    assert.ok(message?.actionUrl, "verification email captured");
    return new URL(message.actionUrl).searchParams.get("token")!;
  }

  async verifyAndLogin(email = "player@example.com"): Promise<string> {
    const verify = await this.request("/api/auth/verify", "POST", { token: this.verifyToken(email) });
    assert.equal(verify.status, 200);
    const login = await this.request("/api/auth/login", "POST", { email, password: PASSWORD });
    assert.equal(login.status, 200);
    return login.body.data.token as string;
  }

  async close() { await this.api.close(); }
}

test("register, normalize email, verify, login, me, logout and bearer revocation", async (t) => {
  const h = await Harness.create();
  t.after(() => h.close());
  const registered = await h.register();
  assert.equal(registered.status, 202);
  assert.equal(registered.body.data.message, "If the account is eligible, an email has been sent.");
  const stored = await h.store.getPlayerByEmail("player@example.com");
  assert.ok(stored);
  assert.equal(stored.emailVerified, false);
  assert.match(stored.passwordHash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  assert.ok(verifyPassword(PASSWORD, stored.passwordHash));
  assert.equal(verifyPassword("wrong", stored.passwordHash), false);

  const unverified = await h.request("/api/auth/login", "POST", { email: "player@example.com", password: PASSWORD });
  assert.equal(unverified.status, 401);
  assert.equal(unverified.body.error?.code, "INVALID_CREDENTIALS");
  const token = await h.verifyAndLogin();
  const me = await h.request("/api/me", "GET", undefined, token);
  assert.equal(me.status, 200);
  assert.equal(me.body.data.user.email, "player@example.com");
  assert.equal(me.body.data.user.nickname, "player");
  assert.equal(me.body.data.user.verified, true);
  assert.equal(me.body.data.user.passwordHash, undefined);
  assert.equal(me.body.data.user.role, undefined);
  assert.equal(me.body.data.email, undefined);
  assert.equal((await h.request("/api/me")).status, 401);
  assert.equal((await h.request("/api/auth/logout", "POST", undefined, token)).status, 200);
  assert.equal((await h.request("/api/me", "GET", undefined, token)).status, 401);
});

test("nickname is an optional safe display field and privileged fields remain forbidden", async (t) => {
  const h = await Harness.create();
  t.after(() => h.close());
  const response = await h.request("/api/auth/register", "POST", { email: "named@example.com", nickname: "  夜航者  ", password: PASSWORD });
  assert.equal(response.status, 202);
  const player = await h.store.getPlayerByEmail("named@example.com");
  assert.equal(player?.displayName, "夜航者");
  h.time += 60_000;
  const invalid = await h.request("/api/auth/register", "POST", { email: "long@example.com", nickname: "x".repeat(41), password: PASSWORD });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error?.code, "NICKNAME_INVALID");
});

test("registration enforces 12–128 character new passwords", async (t) => {
  const h = await Harness.create();
  t.after(() => h.close());
  for (const password of ["x".repeat(11), "x".repeat(129), 123456789012]) {
    const response = await h.request("/api/auth/register", "POST", { email: "weak@example.com", password });
    assert.equal(response.status, 400);
    assert.equal(response.body.error?.code, "PASSWORD_INVALID");
  }
  assert.equal(await h.store.getPlayerByEmail("weak@example.com"), undefined);
  assert.equal((await h.request("/api/auth/register", "POST", { email: "minimum@example.com", password: "x".repeat(12) })).status, 202);
  h.time += 60_000;
  assert.equal((await h.request("/api/auth/register", "POST", { email: "maximum@example.com", password: "x".repeat(128) })).status, 202);
});

test("legacy weak passwords can log in and change current password, but all new passwords are strong", async (t) => {
  const h = await Harness.create();
  t.after(() => h.close());
  const legacyPassword = "legacy-weak";
  await h.store.putPlayer({ id: "legacy-player", email: "legacy@example.com", passwordHash: hashPassword(legacyPassword), emailVerified: true, createdAt: new Date(h.time).toISOString() });
  const login = await h.request("/api/auth/login", "POST", { email: "legacy@example.com", password: legacyPassword });
  assert.equal(login.status, 200);
  const token = login.body.data.token as string;
  const weakChange = await h.request("/api/password/change", "POST", { currentPassword: legacyPassword, newPassword: "still-weak" }, token);
  assert.equal(weakChange.status, 400);
  assert.equal(weakChange.body.error?.code, "PASSWORD_INVALID");
  assert.equal((await h.request("/api/password/change", "POST", { currentPassword: legacyPassword, newPassword: "x".repeat(12) }, token)).status, 200);
  assert.equal((await h.request("/api/auth/login", "POST", { email: "legacy@example.com", password: "x".repeat(12) })).status, 200);

  h.time += 60_000;
  assert.equal((await h.request("/api/password/reset/request", "POST", { email: "legacy@example.com" })).status, 202);
  const resetToken = h.verifyToken("legacy@example.com", 0);
  assert.equal((await h.request("/api/password/reset", "POST", { token: resetToken, newPassword: "x".repeat(129) })).status, 400);
  assert.equal((await h.request("/api/password/reset", "POST", { token: resetToken, newPassword: "x".repeat(128) })).status, 200);
  assert.equal((await h.request("/api/auth/login", "POST", { email: "legacy@example.com", password: "x".repeat(128) })).status, 200);
});

test("password change revokes all sessions and reset revokes sessions once", async (t) => {
  const h = await Harness.create();
  t.after(() => h.close());
  await h.register();
  const first = await h.verifyAndLogin();
  const second = await h.request("/api/auth/login", "POST", { email: "player@example.com", password: PASSWORD });
  h.time += 60_000;
  const reset = await h.request("/api/password/reset/request", "POST", { email: "player@example.com" });
  assert.equal(reset.status, 202);
  const resetToken = h.verifyToken("player@example.com", 1);
  assert.equal((await h.request("/api/password/reset", "POST", { token: resetToken, newPassword: NEW_PASSWORD })).status, 200);
  assert.equal((await h.request("/api/me", "GET", undefined, first)).status, 401);
  assert.equal((await h.request("/api/me", "GET", undefined, second.body.data.token)).status, 401);
  assert.equal((await h.request("/api/password/reset", "POST", { token: resetToken, newPassword: PASSWORD })).status, 400);
  assert.equal((await h.request("/api/auth/login", "POST", { email: "player@example.com", password: PASSWORD })).status, 401);
  assert.equal((await h.request("/api/auth/login", "POST", { email: "player@example.com", password: NEW_PASSWORD })).status, 200);
  const third = (await h.request("/api/auth/login", "POST", { email: "player@example.com", password: NEW_PASSWORD })).body.data.token;
  assert.equal((await h.request("/api/password/change", "POST", { currentPassword: NEW_PASSWORD, newPassword: PASSWORD }, third)).status, 200);
  assert.equal((await h.request("/api/me", "GET", undefined, third)).status, 401);
});

test("verification and reset tokens are single-use, expire after 30 minutes, and lock after five errors", async (t) => {
  const h = await Harness.create();
  t.after(() => h.close());
  await h.register();
  const token = h.verifyToken();
  for (let index = 0; index < 5; index += 1) {
    assert.equal((await h.request("/api/password/reset", "POST", { token, newPassword: NEW_PASSWORD })).status, 400);
  }
  assert.equal((await h.request("/api/auth/verify", "POST", { token })).status, 400);
  h.time += 60_000;
  await h.register("expired@example.com");
  const expiring = h.verifyToken("expired@example.com");
  h.time += 30 * 60 * 1000 + 1;
  assert.equal((await h.request("/api/auth/verify", "POST", { token: expiring })).status, 400);
  assert.equal((await h.request("/api/auth/verify", "POST", { token: expiring })).status, 400);
  h.time += 60_000;
  await h.register("once@example.com");
  const once = h.verifyToken("once@example.com");
  assert.equal((await h.request("/api/auth/verify", "POST", { token: once })).status, 200);
  assert.equal((await h.request("/api/auth/verify", "POST", { token: once })).status, 400);
});

test("send cooldown and login/reset IP+email rate limits", async (t) => {
  const h = await Harness.create();
  t.after(() => h.close());
  assert.equal((await h.register()).status, 202);
  assert.equal((await h.register()).status, 429);
  const h2 = await Harness.create();
  t.after(() => h2.close());
  await h2.register();
  assert.equal((await h2.request("/api/password/reset/request", "POST", { email: "player@example.com" })).status, 429);
  const h3 = await Harness.create();
  t.after(() => h3.close());
  for (let index = 0; index < 10; index += 1) assert.equal((await h3.request("/api/auth/login", "POST", { email: "nobody@example.com", password: PASSWORD })).status, 401);
  assert.equal((await h3.request("/api/auth/login", "POST", { email: "other@example.com", password: PASSWORD })).status, 429);
  h3.time += 15 * 60 * 1000;
  assert.equal((await h3.request("/api/auth/login", "POST", { email: "other@example.com", password: PASSWORD })).status, 401);
});

test("generic registration/reset/login responses do not enumerate accounts and admin routes are 404", async (t) => {
  const h = await Harness.create();
  t.after(() => h.close());
  const first = await h.register("existing@example.com");
  h.time += 60_000;
  const duplicate = await h.register("existing@example.com");
  assert.deepEqual(duplicate.body.data, first.body.data);
  assert.equal(duplicate.status, first.status);
  assert.equal(h.mail.messages.length, 1);
  h.time += 60_000;
  const fresh = await h.register("fresh@example.com");
  assert.equal(fresh.body.data.message, duplicate.body.data.message);
  h.mail.fail = true;
  for (const email of ["existing@example.com", "missing@example.com"]) {
    h.time += 60_000;
    const response = await h.request("/api/password/reset/request", "POST", { email });
    assert.equal(response.status, 202);
    assert.equal(response.body.data.message, "If the account is eligible, an email has been sent.");
  }
  const badLogin = await h.request("/api/auth/login", "POST", { email: "missing@example.com", password: PASSWORD });
  const badPassword = await h.request("/api/auth/login", "POST", { email: "existing@example.com", password: "wrong password value" });
  assert.deepEqual(badLogin.body.error, badPassword.body.error);
  for (const path of ["/admin", "/api/admin/users", "/api/auth/admin", "/admin/players"]) assert.equal((await h.request(path)).status, 404);
  const role = await h.request("/api/auth/register", "POST", { email: "role@example.com", password: PASSWORD, role: "admin" });
  assert.equal(role.status, 400);
  assert.equal(role.body.error?.code, "ROLE_NOT_ALLOWED");
  assert.equal(await h.store.getPlayerByEmail("role@example.com"), undefined);
});

test("strict CORS allows exact origin, rejects others and handles preflight", async (t) => {
  const h = await Harness.create();
  t.after(() => h.close());
  const allowed = await h.request("/api/health", "GET", undefined, undefined, ORIGIN);
  assert.equal(allowed.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  const denied = await h.request("/api/health", "GET", undefined, undefined, "https://evil.example");
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("Access-Control-Allow-Origin"), null);
  const preflight = await fetch(`${h.base}/api/auth/login`, { method: "OPTIONS", headers: { Origin: ORIGIN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type,authorization" } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.match(preflight.headers.get("Access-Control-Allow-Headers")!, /Authorization/);
  assert.equal((await fetch(`${h.base}/api/health`, { method: "OPTIONS", headers: { Origin: "null", "Access-Control-Request-Method": "GET" } })).status, 403);
});

test("mail unconfigured returns uniform 503 after consistent registration, without logging secrets", async (t) => {
  const events: AuditEvent[] = [];
  const store = new MemoryPlayerStore();
  const h = await Harness.create({ emailProvider: { isConfigured: async () => false, send: async () => { throw new Error("should not send"); } }, logger: (event) => events.push(event) }, store);
  t.after(() => h.close());
  const first = await h.register("one@example.com");
  const second = await h.register("two@example.com");
  assert.equal(first.status, 503);
  assert.equal(first.body.error?.code, "MAIL_NOT_CONFIGURED");
  assert.deepEqual(first.body.error, second.body.error);
  assert.ok(await store.getPlayerByEmail("one@example.com"));
  assert.ok(await store.getPlayerByEmail("two@example.com"));
  const serialized = JSON.stringify(events);
  for (const secret of [PASSWORD, "one@example.com", "two@example.com", SECRET]) assert.equal(serialized.includes(secret), false);
  for (const event of events) assert.deepEqual(Object.keys(event).sort(), ["operation", "result", "traceId"]);
});

test("published catalog, notes, stats, health and JSON persistence", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "player-api-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "nested", "players.json");
  const store = new JsonPlayerStore(file);
  const h = await Harness.create({ puzzles: { load: async () => [] } }, store);
  t.after(() => h.close());
  const health = await h.request("/api/health");
  assert.deepEqual(health.body.data, { service: "player-api", port: Number(new URL(h.base).port), storage: { available: true } });
  assert.equal((await h.request("/api/published-puzzles")).body.data.length, 0);
  await h.register();
  const token = await h.verifyAndLogin();
  assert.equal((await h.request("/api/notes", "PUT", { puzzleId: "puz_public", content: "remember this" }, token)).status, 200);
  assert.equal((await h.request("/api/stats", "GET", undefined, token)).body.data.notesCount, 1);
  await h.close();
  const reopened = new JsonPlayerStore(file);
  const h2 = await Harness.create({}, reopened);
  t.after(() => h2.close());
  assert.equal((await h2.request("/api/me", "GET", undefined, token)).status, 200);
  const persisted = await readFile(file, "utf8");
  assert.equal(persisted.includes(token), false);
  assert.equal(persisted.includes(h.verifyToken()), false);
  assert.equal(persisted.includes(createHash("sha256").update(SECRET).update("\0").update(token).digest("hex")), true);
  const player = await reopened.getPlayerByEmail("player@example.com");
  assert.ok(player && verifyPassword(PASSWORD, player.passwordHash));
});

test("Argon2 salts are random and timingSafeEqual rejects tampering", () => {
  const first = hashPassword(PASSWORD);
  const second = hashPassword(PASSWORD);
  assert.notEqual(first, second);
  assert.match(first, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  assert.equal(verifyPassword(PASSWORD, first), true);
  assert.equal(verifyPassword(PASSWORD, `${first.slice(0, -4)}AAAA`), false);
  assert.equal(verifyPassword(PASSWORD, "invalid"), false);
  assert.equal(createHash("sha256").update("x").digest("hex").length, 64);
});

test("HTTP email provider sends webhook payload and maps failures safely", async () => {
  let captured: { url: string; init: RequestInit } | undefined;
  const provider = new HttpEmailProvider({ webhookUrl: "http://127.0.0.1:9999/email", apiKey: "mail-secret", fetchImpl: async (url, init) => { captured = { url: String(url), init: init! }; return new Response("ok"); } });
  await provider.send({ to: "player@example.com", subject: "Verify", text: "hello" });
  assert.equal(captured?.url, "http://127.0.0.1:9999/email");
  assert.equal((captured?.init.headers as Record<string, string>).Authorization, "Bearer mail-secret");
  assert.equal((captured?.init.body as string).includes("hello"), true);
  const failing = new HttpEmailProvider({ webhookUrl: "https://mail.example/webhook", apiKey: "key", fetchImpl: async () => new Response("secret detail", { status: 500 }) });
  await assert.rejects(failing.send({ to: "player@example.com", subject: "x", text: "x" }), { message: "MAIL_SEND_FAILED" });
});

test("concurrent token use succeeds exactly once", async (t) => {
  const h = await Harness.create();
  t.after(() => h.close());
  await h.register();
  const token = h.verifyToken();
  const replies = await Promise.all(Array.from({ length: 5 }, () => h.request("/api/auth/verify", "POST", { token })));
  assert.equal(replies.filter((reply) => reply.status === 200).length, 1);
  assert.equal(replies.filter((reply) => reply.status === 400).length, 4);
});

test("file catalog strictly parses schemaVersion=1 and exposes only PublicPuzzle fields", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "player-catalog-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "published-puzzles.json");
  const source = new FilePublishedPuzzleSource(file);
  assert.deepEqual(await source.load(), []);
  const published = publicPuzzle({ ...samplePuzzle, id: "puz_ok", version: 2, title: "Published" });
  const document = createPublishedPuzzleCatalog([published], "2026-11-30T00:00:00.000Z");
  const unsafe = { ...published, solution: "SECRET SOLUTION", factGraph: { secret: true }, hidden: "do not expose", metadata: { ...published.metadata, hidden: "do not expose" } };
  await writeFile(file, JSON.stringify({ ...document, puzzles: [unsafe] }));
  assert.deepEqual(await source.load(), [published]);

  for (const invalid of [
    [],
    { ...document, schemaVersion: 2 },
    { ...document, puzzles: [{ ...published, status: "DRAFT" }] },
    { ...document, puzzles: [{ ...published, metadata: { ...published.metadata, difficulty: "unknown" } }] },
  ]) {
    await writeFile(file, JSON.stringify(invalid));
    await assert.rejects(new FilePublishedPuzzleSource(file).load(), /Invalid published puzzle document/);
  }
  await writeFile(file, "not json");
  const h = await Harness.create({ puzzles: new FilePublishedPuzzleSource(file) });
  t.after(() => h.close());
  const response = await h.request("/api/published-puzzles");
  assert.equal(response.status, 500);
  assert.equal(response.body.error?.code, "PUBLISHED_PUZZLES_INVALID");
});

test("player catalog keeps the last valid disk snapshot when publication disappears", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "player-catalog-cache-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "published-puzzles.json");
  const cache = join(directory, "player/catalog-cache.json");
  const published = publicPuzzle(samplePuzzle);
  await writeFile(file, JSON.stringify(createPublishedPuzzleCatalog([published], "2026-11-30T00:00:00.000Z")));
  assert.equal((await new FilePublishedPuzzleSource(file, cache).load()).length, 1);
  await writeFile(file, "broken");
  const restored = await new FilePublishedPuzzleSource(file, cache).loadWithStatus();
  assert.equal(restored.status, "cached");
  assert.equal(restored.puzzles[0]?.id, samplePuzzle.id);
  assert.equal(restored.catalogHash?.length, 64);
});

test("standalone entry fails without secret and serves health on configured loopback port", { timeout: 15_000 }, async (t) => {
  const dataDir = join(tmpdir(), `player-entry-${process.pid}`);
  const env: NodeJS.ProcessEnv = { ...process.env, PLAYER_DATA_DIR: dataDir };
  delete env.PLAYER_SESSION_SECRET;
  const missing = spawn(process.execPath, ["services/player-api/src/server.ts"], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  missing.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const code = await new Promise<number | null>((resolve) => missing.on("exit", resolve));
  assert.equal(code, 1);
  assert.match(stderr, /PLAYER_SESSION_SECRET is required/);

  const child = spawn(process.execPath, ["services/player-api/src/server.ts"], { cwd: process.cwd(), env: { ...env, PLAYER_SESSION_SECRET: SECRET, PLAYER_API_PORT: "0", PLAYER_API_HOST: "127.0.0.1", PUZZLE_PUBLISHED_CATALOG_PATH: join(dataDir, "missing.json") }, stdio: ["ignore", "pipe", "pipe"] });
  t.after(async () => { if (child.exitCode === null) { child.kill("SIGTERM"); await new Promise<void>((resolve) => child.once("exit", () => resolve())); } await rm(dataDir, { recursive: true, force: true }); });
  const port = await new Promise<number>((resolve, reject) => {
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
      for (const line of output.split("\n")) {
        try { const event = JSON.parse(line); if (event.service === "player-api" && event.status === "listening") resolve(event.port); } catch { /* wait for a complete JSON line */ }
      }
    });
    child.once("error", reject);
    child.once("exit", (exitCode) => reject(new Error(`server exited early: ${exitCode}`)));
  });
  const response = await fetch(`http://127.0.0.1:${port}/api/health`);
  assert.equal(response.status, 200);
  const body = await response.json() as { data: { service: string; port: number; storage: { available: boolean } } };
  assert.deepEqual(body.data, { service: "player-api", port, storage: { available: true } });
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/published-puzzles`).then((reply) => reply.json()) as any).data.length, 0);
});

test("SMTP adapter clearly reports missing optional nodemailer", async () => {
  const provider = new SmtpEmailProvider({ smtpUrl: "smtp://user:password@127.0.0.1:2525", from: "noreply@example.com" });
  await assert.rejects(provider.send({ to: "player@example.com", subject: "Verify", text: "hello" }), /nodemailer is not installed/);
});

test("missing or weak session secret fails clearly", () => {
  assert.throws(() => createPlayerApi({ sessionSecret: "" }), /PLAYER_SESSION_SECRET is required/);
  assert.throws(() => createPlayerApi({ sessionSecret: "short" }), /at least 32 characters/);
});
