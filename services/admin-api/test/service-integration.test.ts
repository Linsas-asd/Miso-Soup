import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { samplePuzzle } from "../../../packages/domain/src/index.ts";
import type { EmailMessage } from "../../../packages/player-contracts/src/index.ts";
import { hashPassword } from "../../player-api/src/password.ts";

const PLAYER_SECRET = randomBytes(32).toString("hex");
const ADMIN_SECRET = randomBytes(32).toString("hex");
const CONFIRMATION = randomBytes(32).toString("hex");
const PLAYER_PASSWORD = "correct horse battery staple";
const ADMIN_PASSWORD = "correct horse battery staple";
const PLAYER_ENTRY = resolve("services/player-api/src/server.ts");
const ADMIN_ENTRY = resolve("services/admin-api/src/server.ts");

interface ServiceProcess { child: ChildProcess; output: () => string; }

function startService(entry: string, cwd: string, env: NodeJS.ProcessEnv): ServiceProcess {
  const child = spawn(process.execPath, [entry], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout?.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr?.on("data", (chunk) => { output += chunk.toString(); });
  return { child, output: () => output };
}

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolveListen, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolveListen); });
  const address = server.address();
  await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
  assert.ok(address && typeof address !== "string");
  return address.port;
}

async function waitForService(service: ServiceProcess, url: string): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (service.child.exitCode !== null) throw new Error(`Service exited early: ${service.output()}`);
    try { await fetch(url); return; }
    catch { await new Promise((resolveDelay) => setTimeout(resolveDelay, 100)); }
  }
  throw new Error(`Service did not become ready: ${url}\n${service.output()}`);
}

async function stopService(service: ServiceProcess): Promise<void> {
  if (service.child.exitCode === null) {
    service.child.kill("SIGTERM");
    await new Promise<void>((resolveExit) => service.child.once("exit", () => resolveExit()));
  }
}

async function request(base: string, path: string, method = "GET", body?: unknown, token?: string, confirmation?: string): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(confirmation ? { "X-Admin-Confirmation": confirmation } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() as any };
}

async function captureMailServer(): Promise<{ server: Server; url: string; messages: EmailMessage[] }> {
  const messages: EmailMessage[] = [];
  const server = createServer(async (requestIncoming, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of requestIncoming) chunks.push(Buffer.from(chunk));
    messages.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as EmailMessage);
    response.writeHead(200).end("ok");
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { server, url: `http://127.0.0.1:${address.port}/mail`, messages };
}

test("independent default-path processes share real players and safe published puzzles", { timeout: 120_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "turtle-service-integration-"));
  const mail = await captureMailServer();
  const services: ServiceProcess[] = [];
  t.after(async () => {
    await Promise.all(services.map(stopService));
    await new Promise<void>((resolveClose) => mail.server.close(() => resolveClose()));
    mail.server.closeAllConnections();
    await rm(directory, { recursive: true, force: true });
  });

  const playerPort = await freePort();
  const adminPort = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ["PLAYER_DATA_DIR", "PLAYER_PUZZLES_FILE", "PLAYER_USERS_FILE", "ADMIN_DATA_DIR", "SMTP_URL", "SMTP_FROM"]) delete env[key];
  const player = startService(PLAYER_ENTRY, directory, {
    ...env,
    PLAYER_API_HOST: "127.0.0.1",
    PLAYER_API_PORT: String(playerPort),
    PLAYER_API_ORIGINS: "http://127.0.0.1:5173",
    PLAYER_PUBLIC_URL: `http://127.0.0.1:${playerPort}`,
    PLAYER_SESSION_SECRET: PLAYER_SECRET,
    EMAIL_WEBHOOK_URL: mail.url,
    EMAIL_API_KEY: "integration-mail-key",
  });
  const admin = startService(ADMIN_ENTRY, directory, {
    ...env,
    ADMIN_API_HOST: "127.0.0.1",
    ADMIN_API_PORT: String(adminPort),
    ADMIN_WEB_ORIGINS: "http://127.0.0.1:4300",
    PLAYER_SESSION_SECRET: PLAYER_SECRET,
    ADMIN_SESSION_SECRET: ADMIN_SECRET,
    ADMIN_EMAIL: "admin@example.test",
    ADMIN_PASSWORD_HASH: hashPassword(ADMIN_PASSWORD),
    ADMIN_ACTION_CONFIRMATION: CONFIRMATION,
  });
  services.push(player, admin);
  const playerBase = `http://127.0.0.1:${playerPort}`;
  const adminBase = `http://127.0.0.1:${adminPort}`;
  await waitForService(player, `${playerBase}/api/health`);
  await waitForService(admin, `${adminBase}/api/admin/me`);
  assert.notEqual(player.child.pid, admin.child.pid);

  const registered = await request(playerBase, "/api/auth/register", "POST", { email: "Player@Example.test", nickname: "真实玩家", password: PLAYER_PASSWORD });
  assert.equal(registered.status, 202);
  const verification = new URL(mail.messages[0]!.actionUrl!).searchParams.get("token");
  assert.ok(verification);
  assert.equal((await request(playerBase, "/api/auth/verify", "POST", { token: verification })).status, 200);
  const playerLogin = await request(playerBase, "/api/auth/login", "POST", { email: "player@example.test", password: PLAYER_PASSWORD });
  assert.equal(playerLogin.status, 200);
  const playerToken = playerLogin.body.data.token as string;
  assert.equal((await request(playerBase, "/api/me", "GET", undefined, playerToken)).body.data.user.email, "player@example.test");

  const playerSnapshot = JSON.parse(await readFile(join(directory, "data/player/players.json"), "utf8")) as { version: number; players: Record<string, unknown>[] };
  assert.equal(playerSnapshot.version, 1);
  assert.equal(playerSnapshot.players.length, 1);
  assert.equal(typeof playerSnapshot.players[0]?.passwordHash, "string");

  const adminLogin = await request(adminBase, "/api/admin/login", "POST", { email: "admin@example.test", password: ADMIN_PASSWORD });
  assert.equal(adminLogin.status, 200);
  const adminToken = adminLogin.body.data.token as string;
  const users = await request(adminBase, "/api/admin/users", "GET", undefined, adminToken);
  assert.equal(users.status, 200);
  assert.deepEqual(users.body.data, [{ id: playerSnapshot.players[0]!.id, email: "player@example.test", emailVerified: true, displayName: "真实玩家", createdAt: playerSnapshot.players[0]!.createdAt }]);
  assert.equal(JSON.stringify(users.body).includes("passwordHash"), false);
  assert.equal((await request(playerBase, "/api/me", "GET", undefined, adminToken)).status, 401);
  assert.equal((await request(adminBase, "/api/admin/me", "GET", undefined, playerToken)).status, 401);
  assert.equal((await request(playerBase, "/api/admin/users")).status, 404);
  assert.equal((await request(adminBase, "/api/me")).status, 404);

  const publishedPath = join(directory, "data/admin/published-puzzles.json");
  const initialCatalog = JSON.parse(await readFile(publishedPath, "utf8")) as { schemaVersion: number; catalogVersion: string; catalogHash: string; puzzles: unknown[] };
  assert.equal(initialCatalog.schemaVersion, 1);
  assert.equal(typeof initialCatalog.catalogVersion, "string");
  assert.match(initialCatalog.catalogHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(initialCatalog.puzzles, []);
  assert.deepEqual((await request(playerBase, "/api/published-puzzles")).body.data, []);
  const puzzle = { ...structuredClone(samplePuzzle), id: "puz_process_integration", status: "DRAFT" };
  const hiddenDraft = { ...structuredClone(samplePuzzle), id: "puz_unpublished_process", title: "未发布隐藏题", status: "DRAFT" };
  for (const candidate of [puzzle, hiddenDraft]) {
    candidate.narrative = {
      roles: [{ id: "r_lin", name: "林舟", description: "夜班保安" }], locations: [{ id: "l_office", name: "办公室", description: "事发地点" }], objects: [{ id: "o_umbrella", name: "黑色雨伞", description: "藏有录音设备" }],
      timeline: [{ id: "t_alarm", time: "深夜", event: "报警保存证据" }], causality: { rootCauseFactId: "f_blackmail", surfaceFactId: "f_call", explanation: "长期胁迫促使林舟报警保存证据。" }, audioRequirements: [],
    };
    candidate.testCases.push(...(["synonym", "negation", "wrong_answer", "ambiguous", "compound", "irrelevant"] as const).map((category, index) => ({
      id: `coverage_${category}`, question: candidate.questionPolicies[index]!.examples[0]!, expectedOutcome: candidate.questionPolicies[index]!.expectedAnswer, policyId: candidate.questionPolicies[index]!.id, category,
    })));
  }
  for (const candidate of [puzzle, hiddenDraft]) {
    const created = await request(adminBase, "/api/admin/puzzles", "POST", { puzzle: candidate, reason: "独立进程集成测试" }, adminToken, CONFIRMATION);
    assert.equal(created.status, 201);
  }
  assert.deepEqual((await request(playerBase, "/api/published-puzzles")).body.data, []);
  const flow: [string, Record<string, unknown>][] = [
    ["auto-check", {}],
    ["human-review", { reviewer: "审核员", decision: "PASS", reason: "审核通过", scores: { logic: 22, deducibility: 18, twist: 13, answerStability: 13, narrative: 9, compliance: 10, replayability: 5 }, compliancePassed: true }],
    ["playtest", { questions: ["林舟是本案涉及的人物吗"], expectedOutcomes: ["YES"], finalAnswer: samplePuzzle.solution, playtester: "试玩员", feedback: "推理顺畅" }],
    ["approve", {}],
    ["publish", {}],
  ];
  for (const [action, fields] of flow) {
    const transitioned = await request(adminBase, `/api/admin/puzzles/${puzzle.id}/${action}`, "POST", { reason: "独立进程集成测试", ...fields }, adminToken, CONFIRMATION);
    assert.equal(transitioned.status, 200, `${action}: ${JSON.stringify(transitioned.body)}`);
  }
  const publicResponse = await request(playerBase, "/api/published-puzzles");
  assert.equal(publicResponse.status, 200);
  assert.equal(publicResponse.body.data.length, 1);
  const publicItem = publicResponse.body.data[0] as Record<string, unknown>;
  assert.equal(publicItem.id, puzzle.id);
  assert.equal(publicItem.status, "PUBLISHED");
  assert.deepEqual(Object.keys(publicItem).sort(), ["authorLabel", "id", "isTutorial", "metadata", "publishedAt", "source", "status", "suggestedQuestions", "surface", "tags", "themePackId", "title", "version"]);
  assert.equal(publicItem.themePackId, puzzle.metadata.themePackId);
  assert.equal(publicItem.authorLabel, samplePuzzle.rights.author);
  assert.equal(typeof publicItem.publishedAt, "string");
  assert.deepEqual(publicItem.tags, { difficulty: samplePuzzle.metadata.difficulty, taste: samplePuzzle.metadata.taste, genre: samplePuzzle.metadata.genres[0], ageRating: samplePuzzle.metadata.ageRating, estimatedMinutes: samplePuzzle.metadata.estimatedMinutes });
  assert.deepEqual(publicItem.source, { author: samplePuzzle.rights.author, label: "原创" });
  const publicText = JSON.stringify(publicResponse.body);
  for (const hidden of [samplePuzzle.solution, samplePuzzle.rights.proof, "factGraph", hiddenDraft.id, hiddenDraft.title]) assert.equal(publicText.includes(hidden), false);
  assert.equal(publicText.includes("passwordHash"), false);

  const deprecated = await request(adminBase, `/api/admin/puzzles/${puzzle.id}/deprecate`, "POST", { reason: "下架回归" }, adminToken, CONFIRMATION);
  assert.equal(deprecated.status, 200);
  assert.deepEqual((await request(playerBase, "/api/published-puzzles")).body.data, []);
  const deprecatedCatalog = JSON.parse(await readFile(publishedPath, "utf8")) as { schemaVersion: number; catalogVersion: string; catalogHash: string; puzzles: unknown[] };
  assert.equal(deprecatedCatalog.schemaVersion, 1);
  assert.equal(typeof deprecatedCatalog.catalogVersion, "string");
  assert.match(deprecatedCatalog.catalogHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(deprecatedCatalog.puzzles, []);
  const privateStore = JSON.parse(await readFile(join(directory, "data/admin/private-puzzles.json"), "utf8")) as { schemaVersion: number; puzzles: Record<string, unknown>[] };
  assert.equal(privateStore.schemaVersion, 1);
  assert.equal(privateStore.puzzles.length, 1);
  assert.equal(privateStore.puzzles[0]?.id, puzzle.id);
  assert.equal(privateStore.puzzles[0]?.status, "PUBLISHED");
  assert.equal(typeof privateStore.puzzles[0]?.solution, "string");
  assert.equal(JSON.stringify(privateStore).includes(hiddenDraft.id), false);
});
