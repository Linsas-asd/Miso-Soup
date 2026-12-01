import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { samplePuzzle } from "../packages/domain/src/sample-puzzle.ts";
import { createPlayerApi } from "../services/player-api/src/app.ts";
import { MemoryPlayerStore } from "../services/player-api/src/store.ts";
import { hashPassword } from "../services/player-api/src/password.ts";
import { FilePublishedPuzzleSource } from "../services/player-api/src/catalog.ts";
import { FilePlayableCatalogSource } from "../services/local-api/src/published-catalog.ts";
import { createLocalApi } from "../services/local-api/src/server.ts";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const evidenceDirectory = join(projectRoot, "release", "verification", `dual-account-${runId}`);
const dataDirectory = join(projectRoot, "release", "admin-ui-test-data", `dual-${runId}`);
const publishedCatalogPath = join(dataDirectory, "published-puzzles.json");
const privateStorePath = join(dataDirectory, "private-puzzles.json");

const adminEmail = "admin.dual@example.test";
const adminPassword = `Dual-${randomBytes(9).toString("base64url")}`;
const playerEmail = "player.dual@example.test";
const playerPassword = `Player-${randomBytes(9).toString("base64url")}`;
const actionConfirmation = randomBytes(32).toString("hex");
const adminSessionSecret = randomBytes(32).toString("hex");
const playerSessionSecret = randomBytes(32).toString("hex");
const scores = { logic: 22, deducibility: 18, twist: 13, answerStability: 13, narrative: 9, compliance: 10, replayability: 5 };

const evidence = {
  version: "0.4.0",
  startedAt: new Date().toISOString(),
  scope: "首个项目自用管理员与邮箱玩家在同一道已发布样题上的双账号联验",
  environment: { node: process.version, platform: process.platform },
  dataDirectory: dataDirectory.replaceAll("\\", "/"),
  steps: [],
  adminActions: [],
  playerFlow: {},
  permissionChecks: {},
  catalogChecks: {},
  serviceLogs: {},
};
const processes = [];
const vendorless = { hostConfigSource: undefined };
let adminProcess;
let adminBase;
let playerApi;
let playerBase;
let localApi;
let localBase;

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  return port;
}

async function waitForHttp(url, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.status < 500) return response;
    } catch { /* 服务尚未监听。 */ }
    await new Promise((done) => setTimeout(done, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function startProcess(name, command, args, env, logFile) {
  const stream = createWriteStream(logFile, { flags: "a" });
  const child = spawn(command, args, { cwd: projectRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.pipe(stream);
  child.stderr.pipe(stream);
  child.on("error", (error) => stream.write(`spawn error: ${error.message}\n`));
  const record = { name, child, stream, logFile };
  processes.push(record);
  evidence.serviceLogs[name] = logFile.replaceAll("\\", "/");
  return record;
}

async function stopProcess(record) {
  if (!record || record.child.exitCode !== null || record.child.signalCode !== null) return;
  const exited = new Promise((done) => record.child.once("exit", done));
  record.child.kill("SIGTERM");
  const result = await Promise.race([exited.then(() => "exited"), new Promise((done) => setTimeout(() => done("timeout"), 5000))]);
  if (result === "timeout") record.child.kill("SIGKILL");
  await new Promise((done) => record.stream.end(done));
}

async function step(name, action) {
  const startedAt = new Date().toISOString();
  try {
    const detail = await action();
    evidence.steps.push({ name, status: "pass", startedAt, durationMs: Date.now() - Date.parse(startedAt), detail });
    return detail;
  } catch (error) {
    evidence.steps.push({ name, status: "fail", startedAt, durationMs: Date.now() - Date.parse(startedAt), error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

async function json(url, init) {
  const response = await fetch(url, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
  const body = await response.json().catch(() => undefined);
  return { status: response.status, body, headers: response.headers };
}

function adminHeaders(token, withConfirmation = true) {
  return { Authorization: `Bearer ${token}`, ...(withConfirmation ? { "X-Admin-Confirmation": actionConfirmation } : {}) };
}

class CaptureEmailProvider {
  constructor() { this.messages = []; }
  async send(message) { this.messages.push(message); }
}

const playerMail = new CaptureEmailProvider();

async function startPlayerApi() {
  playerApi = createPlayerApi({
    sessionSecret: playerSessionSecret,
    port: 0,
    origins: ["http://127.0.0.1:5173"],
    emailProvider: playerMail,
    store: new MemoryPlayerStore(),
    puzzles: new FilePublishedPuzzleSource(publishedCatalogPath, join(dataDirectory, "player-catalog-cache.json")),
  });
  const port = await playerApi.start();
  playerBase = `http://127.0.0.1:${port}`;
  evidence.serviceLogs["player-api"] = `in-process:${playerBase}`;
  return playerBase;
}

async function startLocalApi() {
  localApi = createLocalApi({
    puzzles: [],
    catalog: new FilePlayableCatalogSource(publishedCatalogPath, privateStorePath, join(dataDirectory, "local-cache")),
    ...vendorless,
  });
  await new Promise((done) => localApi.server.listen(0, "127.0.0.1", done));
  localBase = `http://127.0.0.1:${localApi.server.address().port}`;
  evidence.serviceLogs["local-api"] = `in-process:${localBase}`;
  return localBase;
}

async function main() {
  await mkdir(evidenceDirectory, { recursive: true });
  const apiPort = await freePort();
  adminBase = `http://127.0.0.1:${apiPort}`;
  adminProcess = startProcess("admin-api", process.execPath, [join(projectRoot, "services", "admin-api", "src", "server.ts")], {
    ...process.env,
    ADMIN_API_HOST: "127.0.0.1",
    ADMIN_API_PORT: String(apiPort),
    ADMIN_WEB_ORIGINS: "http://127.0.0.1:5173",
    ADMIN_DATA_DIR: dataDirectory,
    PUZZLE_PUBLISHED_CATALOG_PATH: publishedCatalogPath,
    PUZZLE_PRIVATE_STORE_PATH: privateStorePath,
    PLAYER_STORE_PATH: join(dataDirectory, "player"),
    ADMIN_SESSION_SECRET: adminSessionSecret,
    ADMIN_EMAIL: adminEmail,
    ADMIN_PASSWORD_HASH: hashPassword(adminPassword),
    ADMIN_ACTION_CONFIRMATION: actionConfirmation,
  }, join(evidenceDirectory, "admin-api.log"));
  await waitForHttp(`${adminBase}/api/admin/me`);

  let adminToken;
  let puzzleId;
  let publishedVersion;
  let playerToken;

  await step("管理员登录并录入样题草稿", async () => {
    const login = await json(`${adminBase}/api/admin/login`, { method: "POST", body: JSON.stringify({ email: adminEmail, password: adminPassword }) });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    adminToken = login.body.data.token;
    const draft = structuredClone({ ...samplePuzzle, id: "puz_dual_sample", status: "DRAFT" });
    draft.title = `${samplePuzzle.title}（双账号联验）`;
    const created = await json(`${adminBase}/api/admin/puzzles`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ puzzle: draft, reason: "双账号联验录入草稿" }) });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    puzzleId = created.body.data.id;
    evidence.adminActions.push({ action: "CREATE_DRAFT", puzzleId, version: created.body.data.version });
    return { puzzleId, admin: adminEmail };
  });

  await step("管理员完成自动检查、人工审核、真实规则试玩与批准", async () => {
    const workflow = [
      ["auto-check", {}],
      ["human-review", { reviewer: "双账号联验审核员", decision: "PASS", scores, compliancePassed: true }],
      ["playtest", { questions: ["林舟是本案涉及的人物吗"], expectedOutcomes: ["YES"], finalAnswer: samplePuzzle.solution, playtester: "双账号联验试玩员", feedback: "规则回放一致" }],
      ["approve", {}],
    ];
    for (const [name, fields] of workflow) {
      const response = await json(`${adminBase}/api/admin/puzzles/${puzzleId}/${name}`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ reason: `双账号联验 ${name}`, ...fields }) });
      assert.equal(response.status, 200, `${name}: ${JSON.stringify(response.body)}`);
      evidence.adminActions.push({ action: name, status: response.body.data?.status ?? "AUTO_CHECKING" });
    }
    const detail = await json(`${adminBase}/api/admin/puzzles/${puzzleId}`, { headers: adminHeaders(adminToken, false) });
    assert.equal(detail.body.data.puzzle.status, "APPROVED");
    return { status: "APPROVED" };
  });

  await step("发布后玩家公开目录只含安全字段", async () => {
    const published = await json(`${adminBase}/api/admin/puzzles/${puzzleId}/publish`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ reason: "双账号联验发布" }) });
    assert.equal(published.status, 200, JSON.stringify(published.body));
    publishedVersion = published.body.data.puzzle.version;
    evidence.adminActions.push({ action: "publish", version: publishedVersion });

    await startPlayerApi();
    const catalog = await json(`${playerBase}/api/published-puzzles`);
    assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
    const entry = catalog.body.data.find((item) => item.id === puzzleId);
    assert.ok(entry, "玩家公开目录应出现已发布题目");
    const serialized = JSON.stringify(catalog.body);
    for (const forbidden of ["solution", "factGraph", "eyes", "hints", "questionPolicies", "testCases", "rights", "narrative", "proof"]) {
      assert.equal(serialized.includes(`"${forbidden}"`), false, `公开目录泄露字段 ${forbidden}`);
    }
    assert.equal(serialized.includes(samplePuzzle.solution.slice(0, 24)), false, "公开目录泄露汤底");
    const status = await json(`${playerBase}/api/catalog-status`);
    assert.equal(status.body.data.status, "live");
    evidence.catalogChecks = { puzzleId, publishedVersion, entryVersion: entry.version, status: status.body.data.status, fields: Object.keys(entry).sort() };
    return evidence.catalogChecks;
  });

  await step("邮箱玩家注册、验证邮件并登录", async () => {
    const registered = await json(`${playerBase}/api/auth/register`, { method: "POST", body: JSON.stringify({ email: playerEmail, password: playerPassword, nickname: "双账号联验玩家" }) });
    assert.equal(registered.status, 202, JSON.stringify(registered.body));
    const message = playerMail.messages.filter((item) => item.to === playerEmail).at(-1);
    assert.ok(message?.actionUrl, "未发出验证邮件");
    const verificationToken = new URL(message.actionUrl).searchParams.get("token");
    const verified = await json(`${playerBase}/api/auth/verify`, { method: "POST", body: JSON.stringify({ token: verificationToken }) });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    const login = await json(`${playerBase}/api/auth/login`, { method: "POST", body: JSON.stringify({ email: playerEmail, password: playerPassword }) });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    playerToken = login.body.data.token;
    const me = await json(`${playerBase}/api/me`, { headers: { Authorization: `Bearer ${playerToken}` } });
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.data.user.email, playerEmail);
    assert.equal(me.body.data.user.verified, true);
    evidence.playerFlow = { email: playerEmail, verified: true, mailCount: playerMail.messages.length, nickname: me.body.data.user.nickname };
    return evidence.playerFlow;
  });

  await step("管理令牌与玩家令牌互不通用", async () => {
    const adminOnPlayer = await json(`${playerBase}/api/me`, { headers: { Authorization: `Bearer ${adminToken}` } });
    const playerOnAdmin = await json(`${adminBase}/api/admin/overview`, { headers: { Authorization: `Bearer ${playerToken}` } });
    const anonymousAdmin = await json(`${adminBase}/api/admin/puzzles`);
    assert.equal(adminOnPlayer.status, 401, JSON.stringify(adminOnPlayer.body));
    assert.equal(playerOnAdmin.status, 401, JSON.stringify(playerOnAdmin.body));
    assert.equal(anonymousAdmin.status, 401);
    evidence.permissionChecks = { adminOnPlayer: adminOnPlayer.status, playerOnAdmin: playerOnAdmin.status, anonymousAdmin: anonymousAdmin.status };
    return evidence.permissionChecks;
  });

  let game;

  await step("玩家在本地客户端服务上开局，版本固定为已发布版本", async () => {
    await startLocalApi();
    const created = await json(`${localBase}/api/games`, {
      method: "POST",
      body: JSON.stringify({ puzzleId, puzzleVersion: publishedVersion, displayName: "双账号联验玩家" }),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    game = created.body.data.state;
    assert.equal(game.puzzleVersion, publishedVersion);
    const serialized = JSON.stringify(created.body);
    assert.equal(serialized.includes(samplePuzzle.solution.slice(0, 24)), false, "开局响应泄露汤底");
    assert.equal(serialized.includes("factGraph"), false, "开局响应泄露事实图");
    return { gameId: game.gameId, puzzleVersion: game.puzzleVersion };
  });

  await step("玩家提问走本地规则且不泄露隐藏事实", async () => {
    const answered = await json(`${localBase}/api/games/${game.gameId}/commands`, {
      method: "POST",
      body: JSON.stringify({ type: "SUBMIT_QUESTION", question: "林舟是本案涉及的人物吗", commandId: randomUUID(), expectedVersion: game.version, createdAt: new Date().toISOString() }),
    });
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    const state = answered.body.data.state;
    const answer = state.answers.at(-1);
    assert.equal(answer.outcome, "YES");
    assert.equal(answer.execution?.path, "local");
    const serialized = JSON.stringify(answered.body);
    assert.equal(serialized.includes(samplePuzzle.solution.slice(0, 24)), false);
    evidence.playerFlow.ask = { outcome: answer.outcome, path: answer.execution?.path, evidenceVisible: Boolean(answer.evidenceFactIds?.length) };
    return evidence.playerFlow.ask;
  });

  await step("玩家提交最终答案并通过规则判定", async () => {
    const current = await json(`${localBase}/api/games/${game.gameId}`);
    assert.equal(current.status, 200, JSON.stringify(current.body));
    const finished = await json(`${localBase}/api/games/${game.gameId}/commands`, {
      method: "POST",
      body: JSON.stringify({ type: "SUBMIT_FINAL_ANSWER", answer: samplePuzzle.solution, commandId: randomUUID(), expectedVersion: current.body.data.state.version, createdAt: new Date().toISOString() }),
    });
    assert.equal(finished.status, 200, JSON.stringify(finished.body));
    const reveal = await json(`${localBase}/api/games/${game.gameId}/reveal`);
    assert.equal(reveal.status, 200);
    assert.equal(reveal.body.data.result, "WIN");
    evidence.playerFlow.result = reveal.body.data.result;
    return { result: reveal.body.data.result };
  });

  await step("下架后新局不可选，玩家旧局仍可完成", async () => {
    const deprecated = await json(`${adminBase}/api/admin/puzzles/${puzzleId}/deprecate`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ reason: "双账号联验下架" }) });
    assert.equal(deprecated.status, 200, JSON.stringify(deprecated.body));
    const catalog = await json(`${playerBase}/api/published-puzzles`);
    assert.equal(catalog.body.data.some((item) => item.id === puzzleId), false, "下架后不应出现在玩家公开目录");
    const blocked = await json(`${localBase}/api/games`, { method: "POST", body: JSON.stringify({ puzzleId, displayName: "下架后新局" }) });
    assert.equal(blocked.status, 400, JSON.stringify(blocked.body));
    const reveal = await json(`${localBase}/api/games/${game.gameId}/reveal`);
    assert.equal(reveal.status, 200);
    assert.equal(reveal.body.data.result, "WIN");
    evidence.playerFlow.deprecated = { catalogVisible: false, newGameStatus: blocked.status, oldGameResult: reveal.body.data.result };
    return evidence.playerFlow.deprecated;
  });

  await step("回滚到曾发布版本后玩家可再次开局", async () => {
    const rolled = await json(`${adminBase}/api/admin/puzzles/${puzzleId}/rollback`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ reason: "双账号联验回滚", targetVersion: publishedVersion }) });
    assert.equal(rolled.status, 200, JSON.stringify(rolled.body));
    const catalog = await json(`${playerBase}/api/published-puzzles`);
    const entry = catalog.body.data.find((item) => item.id === puzzleId);
    assert.ok(entry, "回滚后公开目录应重新出现该题");
    assert.equal(entry.version, publishedVersion);
    const fresh = await json(`${localBase}/api/games`, { method: "POST", body: JSON.stringify({ puzzleId, puzzleVersion: publishedVersion, displayName: "回滚后新局" }) });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
    assert.equal(fresh.body.data.state.puzzleVersion, publishedVersion);
    evidence.playerFlow.rollback = { catalogVersion: entry.version, newGameVersion: fresh.body.data.state.puzzleVersion };
    return evidence.playerFlow.rollback;
  });

  await step("审计轨迹记录全部联验动作且不含凭据", async () => {
    const audit = await json(`${adminBase}/api/admin/audit?limit=50`, { headers: adminHeaders(adminToken, false) });
    const actions = audit.body.data.map((entry) => entry.action);
    for (const action of ["CREATE_DRAFT", "AUTO_CHECK_PUZZLE", "HUMAN_REVIEW_PUZZLE", "PLAYTEST_PUZZLE", "APPROVE_PUZZLE", "PUBLISH_PUZZLE", "DEPRECATE_PUZZLE", "ROLLBACK_PUZZLE"]) {
      assert.equal(actions.includes(action), true, `审计缺少 ${action}`);
    }
    const raw = await readFile(join(dataDirectory, "audit.jsonl"), "utf8");
    for (const secret of [adminPassword, playerPassword, actionConfirmation]) assert.equal(raw.includes(secret), false, "审计不得包含凭据");
    const lines = raw.split("\n").filter(Boolean).length;
    evidence.adminActions.push({ action: "AUDIT_VERIFIED", lines });
    return { auditLines: lines, distinctActions: new Set(actions).size };
  });

  evidence.completedAt = new Date().toISOString();
  evidence.status = "pass";
}

try {
  await main();
  console.log(JSON.stringify({ status: "pass", evidenceDirectory, steps: evidence.steps.length }, null, 2));
} catch (error) {
  evidence.status = "fail";
  evidence.failure = error instanceof Error ? { message: error.message, stack: error.stack } : { message: String(error) };
  console.error(JSON.stringify({ status: "fail", message: evidence.failure.message, evidenceDirectory }, null, 2));
  process.exitCode = 1;
} finally {
  if (localApi) await localApi.close().catch(() => undefined);
  if (playerApi) await playerApi.close().catch(() => undefined);
  for (const record of [...processes].reverse()) await stopProcess(record);
  evidence.completedAt ??= new Date().toISOString();
  await writeFile(join(evidenceDirectory, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
}
