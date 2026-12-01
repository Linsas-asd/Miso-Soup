import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { samplePuzzle, type HumanReview } from "../../../packages/domain/src/index.ts";
import type { PuzzlePackage } from "../../../packages/domain/src/types.ts";
import { loadAdminConfig } from "../src/config.ts";
import { FileAdminRepository, MemoryAdminRepository } from "../src/repository.ts";
import { createAdminApi, type CreateAdminApiOptions } from "../src/server.ts";
import { verifyAdminPassword } from "../src/auth.ts";
import { hashPassword } from "../../player-api/src/password.ts";

const SESSION_SECRET = "admin-test-session-secret-at-least-32-characters";
const CONFIRMATION = "CONFIRM-ADMIN-TEST-AT-LEAST-32-BYTES";
const PASSWORD = "correct horse battery staple";
const PASSWORD_HASH = hashPassword(PASSWORD);

function passwordHash(): string { return PASSWORD_HASH; }

function options(overrides: Partial<CreateAdminApiOptions> = {}): CreateAdminApiOptions {
  return {
    admin: { id: "deployment-admin", email: "admin@example.test", passwordHash: passwordHash() },
    sessionSecret: SESSION_SECRET,
    actionConfirmation: CONFIRMATION,
    repository: new MemoryAdminRepository(),
    clock: () => new Date("2026-11-30T12:00:00.000Z"),
    ...overrides,
  };
}

async function withServer(run: (base: string) => Promise<void>, config: CreateAdminApiOptions = options()): Promise<void> {
  const api = createAdminApi(config);
  await new Promise<void>((resolve) => api.server.listen(0, "127.0.0.1", resolve));
  const address = api.server.address();
  assert.ok(address && typeof address !== "string");
  try { await run(`http://127.0.0.1:${address.port}`); }
  finally { await api.close(); }
}

async function request(base: string, path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${base}${path}`, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
}

async function expectStatus(response: Response, status: number): Promise<void> {
  assert.equal(response.status, status, response.status === status ? "" : await response.text());
}

async function login(base: string): Promise<string> {
  const response = await request(base, "/api/admin/login", { method: "POST", body: JSON.stringify({ email: "admin@example.test", password: PASSWORD }) });
  await expectStatus(response, 200);
  const body = await response.json() as { data: { token: string; admin: { email: string } } };
  assert.equal(body.data.admin.email, "admin@example.test");
  const payload = JSON.parse(Buffer.from(body.data.token.split(".")[1] ?? "", "base64url").toString("utf8")) as { aud?: string };
  assert.equal(payload.aud, "admin-api");
  return body.data.token;
}

function auth(token: string, confirmation?: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, ...(confirmation ? { "X-Admin-Confirmation": confirmation } : {}) };
}

function draft(id = `puz_test_${randomUUID().replaceAll("-", "").slice(0, 8)}`): PuzzlePackage {
  const puzzle = structuredClone({ ...samplePuzzle, id, status: "DRAFT" as const });
  puzzle.narrative = {
    roles: [{ id: "r_lin", name: "林舟", description: "夜班保安" }],
    locations: [{ id: "l_office", name: "办公室", description: "事发地点" }],
    objects: [{ id: "o_umbrella", name: "黑色雨伞", description: "藏有录音设备" }],
    timeline: [{ id: "t_alarm", time: "深夜", event: "林舟报警保存证据" }],
    causality: { rootCauseFactId: "f_blackmail", surfaceFactId: "f_call", explanation: "老板长期胁迫，林舟报警是为了保存证据并保护自己。" },
    audioRequirements: [],
  };
  puzzle.testCases.push(...(["synonym", "negation", "wrong_answer", "ambiguous", "compound", "irrelevant"] as const).map((category, index) => ({
    id: `coverage_${category}`, question: puzzle.questionPolicies[index]!.examples[0]!, expectedOutcome: puzzle.questionPolicies[index]!.expectedAnswer, policyId: puzzle.questionPolicies[index]!.id, category,
  })));
  return puzzle;
}

const passingScores = { logic: 22, deducibility: 18, twist: 13, answerStability: 13, narrative: 9, compliance: 10, replayability: 5 };

async function action(base: string, token: string, id: string, name: string, fields: Record<string, unknown> = {}, expected = 200): Promise<any> {
  const response = await request(base, `/api/admin/puzzles/${id}/${name}`, { method: "POST", headers: auth(token, CONFIRMATION), body: JSON.stringify({ reason: "测试状态流转", ...fields }) });
  await expectStatus(response, expected);
  return await response.json() as any;
}

async function advance(base: string, token: string, id: string, finalAnswer = samplePuzzle.solution): Promise<void> {
  await action(base, token, id, "auto-check");
  await action(base, token, id, "human-review", { reviewer: "审核员", decision: "PASS", reason: "审核通过", scores: passingScores, compliancePassed: true });
  await action(base, token, id, "playtest", { questions: ["林舟是本案涉及的人物吗"], expectedOutcomes: ["YES"], finalAnswer, playtester: "试玩员", feedback: "推理顺畅" });
  await action(base, token, id, "approve");
}

async function createDraft(base: string, token: string, puzzle = draft()): Promise<PuzzlePackage> {
  const response = await request(base, "/api/admin/puzzles", {
    method: "POST",
    headers: auth(token, CONFIRMATION),
    body: JSON.stringify({ puzzle, reason: "录入测试草稿" }),
  });
  await expectStatus(response, 201);
  return (await response.json() as { data: PuzzlePackage }).data;
}

async function transition(base: string, token: string, id: string, action: string, reason = "测试状态流转"): Promise<void> {
  const response = await request(base, `/api/admin/puzzles/${id}/${action}`, {
    method: "POST",
    headers: auth(token, CONFIRMATION),
    body: JSON.stringify({ reason }),
  });
  await expectStatus(response, 200);
}

function signedToken(audience: string): string {
  const payload = { sub: "deployment-admin", email: "admin@example.test", aud: audience, jti: randomUUID(), iat: 1, exp: 4_000_000_000 };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", SESSION_SECRET).update(`v1.${body}`).digest("base64url");
  return `v1.${body}.${signature}`;
}

test("missing deployment admin configuration fails startup and no implicit administrator exists", async () => {
  assert.throws(() => loadAdminConfig({}), /ADMIN_SESSION_SECRET is required/);
  assert.throws(() => loadAdminConfig({
    ADMIN_SESSION_SECRET: SESSION_SECRET,
    ADMIN_EMAIL: "admin@example.test",
    ADMIN_PASSWORD_HASH: "not-argon2id",
    ADMIN_ACTION_CONFIRMATION: CONFIRMATION,
  }), /Argon2id/);
  await withServer(async (base) => {
    const response = await request(base, "/api/admin/login", { method: "POST", body: JSON.stringify({ email: "admin@example.test", password: PASSWORD }) });
    await expectStatus(response, 401);
    await expectStatus(await request(base, "/api/admin/register", { method: "POST", body: "{}" }), 404);
    await expectStatus(await request(base, "/api/admin/me"), 401);
  }, createAdminApiForNoAdmin());
});

function createAdminApiForNoAdmin(): CreateAdminApiOptions {
  return { repository: new MemoryAdminRepository(), clock: () => new Date("2026-11-30T12:00:00.000Z") };
}

test("admin secrets require 32 bytes, cannot reuse the player secret, and default paths are aligned", () => {
  const cwd = join(tmpdir(), "turtle-config-default");
  const env = {
    ADMIN_SESSION_SECRET: SESSION_SECRET,
    PLAYER_SESSION_SECRET: "independent-player-secret-for-config-test",
    ADMIN_EMAIL: "admin@example.test",
    ADMIN_PASSWORD_HASH: PASSWORD_HASH,
    ADMIN_ACTION_CONFIRMATION: CONFIRMATION,
  };
  const config = loadAdminConfig(env, cwd);
  assert.equal(config.dataDir, resolve(cwd, "data/admin"));
  assert.equal(config.playerUsersFile, resolve(cwd, "data/player/players.json"));
  assert.throws(() => loadAdminConfig({ ...env, ADMIN_SESSION_SECRET: "x".repeat(31) }, cwd), /at least 32 bytes/);
  assert.throws(() => loadAdminConfig({ ...env, ADMIN_ACTION_CONFIRMATION: "x".repeat(31) }, cwd), /at least 32 bytes/);
  assert.throws(() => loadAdminConfig({ ...env, ADMIN_SESSION_SECRET: env.PLAYER_SESSION_SECRET }, cwd), /must not reuse PLAYER_SESSION_SECRET/);
  assert.throws(() => loadAdminConfig({ ...env, ADMIN_ACTION_CONFIRMATION: env.PLAYER_SESSION_SECRET }, cwd), /must not reuse PLAYER_SESSION_SECRET/);
  assert.throws(() => createAdminApi(options({ sessionSecret: "x".repeat(31) })), /at least 32 bytes/);
  assert.throws(() => createAdminApi(options({ actionConfirmation: "x".repeat(31) })), /at least 32 bytes/);
});

test("admin Argon2id startup and verification reject weak parameters, salts and tags", () => {
  const [, salt, tag] = PASSWORD_HASH.split("$");
  assert.ok(salt && tag);
  const weakHashes = [
    PASSWORD_HASH.replace("m=19456", "m=19455"),
    PASSWORD_HASH.replace("t=2", "t=1"),
    PASSWORD_HASH.replace("p=1", "p=0"),
    PASSWORD_HASH.replace(salt, Buffer.alloc(8, 1).toString("base64")),
    PASSWORD_HASH.replace(tag, Buffer.alloc(16, 1).toString("base64")),
  ];
  for (const weak of weakHashes) {
    assert.equal(verifyAdminPassword(weak, PASSWORD), false);
    assert.throws(() => loadAdminConfig({
      ADMIN_SESSION_SECRET: SESSION_SECRET,
      ADMIN_EMAIL: "admin@example.test",
      ADMIN_PASSWORD_HASH: weak,
      ADMIN_ACTION_CONFIRMATION: CONFIRMATION,
    }), /m>=19456, t>=2, p>=1/);
  }
  assert.equal(verifyAdminPassword(PASSWORD_HASH, PASSWORD), true);
});

test("deployment administrator logs in independently and bearer sessions can log out", async () => {
  await withServer(async (base) => {
    const wrong = await request(base, "/api/admin/login", { method: "POST", body: JSON.stringify({ email: "admin@example.test", password: "wrong" }) });
    await expectStatus(wrong, 401);
    const token = await login(base);
    const me = await request(base, "/api/admin/me", { headers: auth(token) });
    await expectStatus(me, 200);
    assert.deepEqual((await me.json() as { data: { admin: { id: string } } }).data.admin, { id: "deployment-admin", email: "admin@example.test" });
    await expectStatus(await request(base, "/api/admin/logout", { method: "POST", headers: auth(token), body: "{}" }), 200);
    await expectStatus(await request(base, "/api/admin/me", { headers: auth(token) }), 401);
  });
});

test("administrator login is rate limited without exposing account existence", async () => {
  await withServer(async (base) => {
    for (let index = 0; index < 5; index += 1) {
      const response = await request(base, "/api/admin/login", { method: "POST", body: JSON.stringify({ email: "admin@example.test", password: "wrong" }) });
      await expectStatus(response, 401);
    }
    const limited = await request(base, "/api/admin/login", { method: "POST", body: JSON.stringify({ email: "admin@example.test", password: PASSWORD }) });
    await expectStatus(limited, 429);
    assert.equal((await limited.json() as { error: { code: string } }).error.code, "RATE_LIMITED");
  });
});

test("player-audience and arbitrary player tokens are rejected by admin API", async () => {
  await withServer(async (base) => {
    for (const token of [signedToken("player-api"), "player-token"]) {
      const response = await request(base, "/api/admin/puzzles", { headers: auth(token) });
      await expectStatus(response, 401);
    }
  });
});

test("critical writes require the exact confirmation header and a reason", async () => {
  const repository = new MemoryAdminRepository();
  await withServer(async (base) => {
    const token = await login(base);
    const puzzle = draft();
    for (const confirmation of [undefined, "wrong", `${CONFIRMATION}-extra`]) {
      const response = await request(base, "/api/admin/puzzles", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, ...(confirmation ? { "X-Admin-Confirmation": confirmation } : {}) },
        body: JSON.stringify({ puzzle, reason: "测试" }),
      });
      await expectStatus(response, 403);
    }
    const noReason = await request(base, "/api/admin/puzzles", { method: "POST", headers: auth(token, CONFIRMATION), body: JSON.stringify({ puzzle }) });
    await expectStatus(noReason, 400);
    assert.equal((await repository.listPuzzles()).length, 0);
    const created = await createDraft(base, token, puzzle);
    assert.equal(created.status, "DRAFT");
    await expectStatus(await request(base, `/api/admin/puzzles/${created.id}/auto-check`, {
      method: "POST", headers: auth(token), body: JSON.stringify({ reason: "自动校验" }),
    }), 403);
  }, options({ repository }));
});

test("published-puzzles.json contains only current PUBLISHED public projections", async () => {
  const directory = await mkdtemp(join(tmpdir(), "turtle-admin-test-"));
  const repository = new FileAdminRepository(directory);
  try {
    await withServer(async (base) => {
      const token = await login(base);
      const published = await createDraft(base, token, draft(`puz_publish_${randomUUID().replaceAll("-", "").slice(0, 8)}`));
      await createDraft(base, token);
      await advance(base, token, published.id);
      await action(base, token, published.id, "publish", { reason: "审核通过并发布" });
      const artifact = JSON.parse(await readFile(join(directory, "published-puzzles.json"), "utf8")) as { schemaVersion: number; puzzles: Record<string, unknown>[] };
      assert.equal(artifact.schemaVersion, 1);
      assert.equal(artifact.puzzles.length, 1);
      assert.equal(artifact.puzzles[0]?.id, published.id);
      assert.equal(artifact.puzzles[0]?.version, 1);
      assert.equal(artifact.puzzles[0]?.status, "PUBLISHED");
      assert.equal("solution" in (artifact.puzzles[0] ?? {}), false);
      assert.equal("factGraph" in (artifact.puzzles[0] ?? {}), false);
      const serialized = JSON.stringify(artifact);
      assert.equal(serialized.includes(samplePuzzle.solution), false);
      assert.equal(serialized.includes("passwordHash"), false);
      const auditFile = await readFile(join(directory, "audit.jsonl"), "utf8");
      assert.match(auditFile, /审核通过并发布/);
      assert.equal(auditFile.includes(token), false);
      await action(base, token, published.id, "deprecate", { reason: "内容需要修订" });
      const deprecated = JSON.parse(await readFile(join(directory, "published-puzzles.json"), "utf8")) as { puzzles: unknown[] };
      assert.deepEqual(deprecated.puzzles, []);
    }, options({ repository }));
    const restarted = new FileAdminRepository(directory);
    await restarted.init();
    assert.equal((await restarted.listPuzzles()).length, 2);
    const emptyCatalog = JSON.parse(await readFile(join(directory, "published-puzzles.json"), "utf8")) as { schemaVersion: number; catalogVersion: string; catalogHash: string; puzzles: unknown[] };
    assert.equal(emptyCatalog.schemaVersion, 1);
    assert.equal(typeof emptyCatalog.catalogVersion, "string");
    assert.match(emptyCatalog.catalogHash, /^[a-f0-9]{64}$/);
    assert.deepEqual(emptyCatalog.puzzles, []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("successful puzzle operations write independent secret-free audit records", async () => {
  const repository = new MemoryAdminRepository();
  await withServer(async (base) => {
    const token = await login(base);
    const puzzle = await createDraft(base, token);
    await advance(base, token, puzzle.id);
    await action(base, token, puzzle.id, "publish", { reason: "确认版权与答案" });
    await action(base, token, puzzle.id, "deprecate", { reason: "等待修订" });
    const response = await request(base, "/api/admin/audit", { headers: auth(token) });
    await expectStatus(response, 200);
    const entries = (await response.json() as { data: import("../../../packages/admin-contracts/src/index.ts").AdminAuditEntry[] }).data;
    assert.deepEqual(entries.map((entry) => entry.action), ["DEPRECATE_PUZZLE", "PUBLISH_PUZZLE", "APPROVE_PUZZLE", "PLAYTEST_PUZZLE", "HUMAN_REVIEW_PUZZLE", "AUTO_CHECK_PUZZLE", "CREATE_DRAFT"]);
    assert.equal(entries[0]?.actor.email, "admin@example.test");
    assert.equal(entries[0]?.object.id, puzzle.id);
    assert.equal(entries[0]?.reason, "等待修订");
    assert.ok(entries.every((entry) => entry.traceId && entry.at === "2026-11-30T12:00:00.000Z"));
    const serialized = JSON.stringify(entries);
    for (const secret of [token, PASSWORD, CONFIRMATION, passwordHash()]) assert.equal(serialized.includes(secret), false);
  }, options({ repository }));
});

test("unknown routes outside and inside the admin namespace return 404", async () => {
  await withServer(async (base) => {
    for (const path of ["/", "/api/players", "/api/admin", "/api/admin/register", "/api/admin/unknown"]) {
      await expectStatus(await request(base, path), 404);
    }
  });
});

test("CORS permits only configured origins and preflights required admin headers", async () => {
  const repository = new MemoryAdminRepository();
  await withServer(async (base) => {
    const allowed = await request(base, "/api/admin/puzzles", { method: "OPTIONS", headers: {
      Origin: "http://127.0.0.1:4300",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type,x-admin-confirmation",
    } });
    await expectStatus(allowed, 204);
    assert.equal(allowed.headers.get("access-control-allow-origin"), "http://127.0.0.1:4300");
    assert.match(allowed.headers.get("access-control-allow-headers") ?? "", /X-Admin-Confirmation/);
    const rejected = await request(base, "/api/admin/puzzles", { headers: { Origin: "https://evil.example" } });
    await expectStatus(rejected, 403);
    assert.equal(rejected.headers.get("access-control-allow-origin"), null);
    const token = await login(base);
    const blockedWrite = await request(base, "/api/admin/puzzles", {
      method: "POST",
      headers: { ...auth(token, CONFIRMATION), Origin: "https://evil.example" },
      body: JSON.stringify({ puzzle: draft(), reason: "不应执行" }),
    });
    await expectStatus(blockedWrite, 403);
    assert.equal((await repository.listPuzzles()).length, 0);
  }, options({ repository }));
});

test("player directory is read-only and missing player files produce an empty list", async () => {
  const directory = await mkdtemp(join(tmpdir(), "turtle-admin-users-test-"));
  const file = join(directory, "players.json");
  try {
    await withServer(async (base) => {
      const token = await login(base);
      const headers = auth(token);
      let response = await request(base, "/api/admin/users", { headers });
      await expectStatus(response, 200);
      assert.deepEqual((await response.json() as { data: unknown[] }).data, []);
      await writeFile(file, JSON.stringify({ version: 1, players: [{ id: "player_1", email: "player@example.test", emailVerified: true, createdAt: "2026-11-30T00:00:00.000Z", displayName: "玩家", passwordHash: "must-not-leak", sessions: [{ tokenHash: "must-not-leak" }] }] }));
      response = await request(base, "/api/admin/users", { headers });
      const body = await response.json() as { data: Record<string, unknown>[] };
      assert.equal(body.data.length, 1);
      assert.equal("passwordHash" in (body.data[0] ?? {}), false);
      assert.equal("sessions" in (body.data[0] ?? {}), false);
      assert.deepEqual(Object.keys(body.data[0] ?? {}).sort(), ["createdAt", "displayName", "email", "emailVerified", "id"]);
      await writeFile(file, JSON.stringify({ users: [] }));
      const invalid = await request(base, "/api/admin/users", { headers });
      await expectStatus(invalid, 500);
      assert.equal((await invalid.json() as { error: { code: string } }).error.code, "PLAYER_DIRECTORY_INVALID");
      await expectStatus(await request(base, "/api/admin/users", { method: "POST", headers, body: "{}" }), 405);
    }, options({ playerUsersFile: file }));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
