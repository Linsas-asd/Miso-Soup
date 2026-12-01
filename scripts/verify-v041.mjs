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
import { JsonPlayerStore } from "../services/player-api/src/store.ts";
import { hashPassword } from "../services/player-api/src/password.ts";
import { FilePublishedPuzzleSource } from "../services/player-api/src/catalog.ts";
import { FilePlayableCatalogSource } from "../services/local-api/src/published-catalog.ts";
import { createLocalApi } from "../services/local-api/src/server.ts";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const evidenceDirectory = join(projectRoot, "release", "verification", `v041-e2e-${runId}`);
const dataDirectory = join(projectRoot, "release", "admin-ui-test-data", `v041-${runId}`);
const publishedCatalogPath = join(dataDirectory, "published-puzzles.json");
const privateStorePath = join(dataDirectory, "private-puzzles.json");
const playerStorePath = join(dataDirectory, "player");
const decisionsPath = join(dataDirectory, "reviewer-decisions.json");

const adminEmail = "owner.v041@example.test";
const adminPassword = `V041-owner-${randomBytes(9).toString("base64url")}`;
const playerEmail = "player.v041@example.test";
const playerPassword = `Player-${randomBytes(9).toString("base64url")}`;
const reviewerPassword = `Reviewer-${randomBytes(9).toString("base64url")}`;
const actionConfirmation = randomBytes(32).toString("hex");
const adminSessionSecret = randomBytes(32).toString("hex");
const playerSessionSecret = randomBytes(32).toString("hex");
const scores = { logic: 22, deducibility: 18, twist: 13, answerStability: 13, narrative: 9, compliance: 10, replayability: 5 };
const REASON = "V0.4.1 三端联验";

const evidence = {
  version: "0.4.1",
  startedAt: new Date().toISOString(),
  scope: "玩家申请→管理员邀请授权分稿→审查员辅审与退修→新版本重审→管理员试玩发布→桌面本地服务可玩→下架回滚→撤权",
  environment: { node: process.version, platform: process.platform },
  dataDirectory: dataDirectory.replaceAll("\\", "/"),
  steps: [],
  permissionChecks: {},
  catalogChecks: {},
  assistChecks: {},
  reviewerChecks: {},
  serviceLogs: {},
};

const processes = [];
let adminProcess;
let adminBase;
let playerApi;
let playerBase;
let localApi;
let localBase;
let vendorServer;
let vendorBase;
let vendorMode = "ok";
const vendorRequests = [];

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  await new Promise((done) => server.close(done));
  return address.port;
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
    evidence.steps.push({ name, status: "pass", startedAt, durationMs: Date.now() - Date.parse(startedAt), ...(detail ? { detail } : {}) });
    return detail;
  } catch (error) {
    evidence.steps.push({ name, status: "fail", startedAt, durationMs: Date.now() - Date.parse(startedAt), error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

async function json(url, init) {
  const response = await fetch(url, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
  const body = await response.json().catch(() => undefined);
  return { status: response.status, body };
}

function adminHeaders(token, withConfirmation = true) {
  return { Authorization: `Bearer ${token}`, ...(withConfirmation ? { "X-Admin-Confirmation": actionConfirmation } : {}) };
}
function reviewerHeaders(token) {
  return { Authorization: `Bearer ${token}` };
}

class CaptureEmailProvider {
  constructor() { this.messages = []; }
  async send(message) { this.messages.push(message); }
}
const mail = new CaptureEmailProvider();

async function startPlayerApi() {
  playerApi = createPlayerApi({
    sessionSecret: playerSessionSecret,
    port: 0,
    origins: ["http://127.0.0.1:5173"],
    emailProvider: mail,
    // Production layout: applications are written into the shared player snapshot that the admin service reads.
    store: new JsonPlayerStore(join(playerStorePath, "players.json")),
    puzzles: new FilePublishedPuzzleSource(publishedCatalogPath, join(dataDirectory, "player-catalog-cache.json")),
    reviewerDecisionsPath: decisionsPath,
  });
  const port = await playerApi.start();
  playerBase = `http://127.0.0.1:${port}`;
  evidence.serviceLogs["player-api"] = `in-process:${playerBase}`;
}

async function startLocalApi() {
  localApi = createLocalApi({
    puzzles: [],
    catalog: new FilePlayableCatalogSource(publishedCatalogPath, privateStorePath, join(dataDirectory, "local-cache")),
  });
  await new Promise((done) => localApi.server.listen(0, "127.0.0.1", done));
  localBase = `http://127.0.0.1:${localApi.server.address().port}`;
  evidence.serviceLogs["local-api"] = `in-process:${localBase}`;
}

/** Mock OpenAI-compatible vendor used only to prove fragment minimisation and degradation. */
async function startVendor(mode = "ok") {
  vendorMode = mode;
  vendorServer = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      vendorRequests.push({ url: request.url, body: raw });
      if (request.url?.endsWith("/models")) {
        response.writeHead(vendorMode === "fail" ? 503 : 200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "mock-review-model" }] }));
        return;
      }
      if (vendorMode === "fail") { response.writeHead(500); response.end("vendor failure"); return; }
      const suggestions = { suggestions: [{ kind: "consistency", severity: "warn", field: "solution", message: "汤底没有交代雨伞滴水的原因，请补充因果。", basis: { rule: "model.umbrella", evidence: "汤面提到黑色雨伞还在滴水" } }] };
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(suggestions) } }] }));
    });
  });
  await new Promise((done) => vendorServer.listen(0, "127.0.0.1", done));
  vendorBase = `http://127.0.0.1:${vendorServer.address().port}/v1`;
  return vendorBase;
}
async function stopVendor() {
  if (!vendorServer) return;
  await new Promise((done) => vendorServer.close(() => done()));
  vendorServer = undefined;
}

async function main() {
  await mkdir(evidenceDirectory, { recursive: true });
  const apiPort = await freePort();
  adminBase = `http://127.0.0.1:${apiPort}`;
  adminProcess = startProcess("admin-api", process.execPath, [join(projectRoot, "services", "admin-api", "src", "server.ts")], {
    ...process.env,
    ADMIN_API_HOST: "127.0.0.1",
    ADMIN_API_PORT: String(apiPort),
    ADMIN_WEB_ORIGINS: "http://127.0.0.1:4300",
    REVIEWER_WEB_ORIGINS: "http://127.0.0.1:4400",
    ADMIN_DATA_DIR: dataDirectory,
    PUZZLE_PUBLISHED_CATALOG_PATH: publishedCatalogPath,
    PUZZLE_PRIVATE_STORE_PATH: privateStorePath,
    PLAYER_STORE_PATH: playerStorePath,
    PLAYER_USERS_FILE: join(playerStorePath, "players.json"),
    REVIEWER_DECISIONS_FILE: decisionsPath,
    ADMIN_SESSION_SECRET: adminSessionSecret,
    ADMIN_EMAIL: adminEmail,
    ADMIN_PASSWORD_HASH: hashPassword(adminPassword),
    ADMIN_ACTION_CONFIRMATION: actionConfirmation,
  }, join(evidenceDirectory, "admin-api.log"));
  await waitForHttp(`${adminBase}/api/admin/me`);

  let adminToken;
  let playerToken;
  let reviewerToken;
  let reviewerId;
  let mainPuzzleId;
  let publishedVersion;
  let firstAssignmentId;
  let secondAssignmentId;
  let selfAuthoredPuzzleId;
  let inviteCodeValue;

  await step("管理员登录并录入主稿件草稿", async () => {
    const login = await json(`${adminBase}/api/admin/login`, { method: "POST", body: JSON.stringify({ email: adminEmail, password: adminPassword }) });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    adminToken = login.body.data.token;
    const draft = { ...structuredClone(samplePuzzle), id: "puz_v041_main", title: "V0.4.1 联验样题", status: "DRAFT" };
    const created = await json(`${adminBase}/api/admin/puzzles`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ puzzle: draft, reason: "联验录入草稿" }) });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    mainPuzzleId = created.body.data.id;
    return { puzzleId: mainPuzzleId, version: created.body.data.version };
  });

  await step("邮箱玩家注册、验证、登录并提交审查员申请", async () => {
    await startPlayerApi();
    const registered = await json(`${playerBase}/api/auth/register`, { method: "POST", body: JSON.stringify({ email: playerEmail, password: playerPassword, nickname: "联验申请人" }) });
    assert.equal(registered.status, 202, JSON.stringify(registered.body));
    const message = mail.messages.filter((entry) => entry.to === playerEmail).at(-1);
    assert.ok(message?.actionUrl, "未发出验证邮件");
    const verified = await json(`${playerBase}/api/auth/verify`, { method: "POST", body: JSON.stringify({ token: new URL(message.actionUrl).searchParams.get("token") }) });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    const login = await json(`${playerBase}/api/auth/login`, { method: "POST", body: JSON.stringify({ email: playerEmail, password: playerPassword }) });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    playerToken = login.body.data.token;

    const before = await json(`${playerBase}/api/reviewer/application`, { headers: { Authorization: `Bearer ${playerToken}` } });
    assert.equal(before.status, 200);
    assert.equal(before.body.data.application, null);

    const tooShort = await json(`${playerBase}/api/reviewer/application`, { method: "POST", headers: { Authorization: `Bearer ${playerToken}` }, body: JSON.stringify({ statement: "太短", availability: "周末" }) });
    assert.equal(tooShort.status, 400);
    const applied = await json(`${playerBase}/api/reviewer/application`, { method: "POST", headers: { Authorization: `Bearer ${playerToken}` }, body: JSON.stringify({ statement: "我长期做逻辑推理题目测试，熟悉四类裁决与汤眼结构，愿意按周提交结构化审查意见。", availability: "每周 4 小时，周末为主" }) });
    assert.equal(applied.status, 201, JSON.stringify(applied.body));
    const duplicate = await json(`${playerBase}/api/reviewer/application`, { method: "POST", headers: { Authorization: `Bearer ${playerToken}` }, body: JSON.stringify({ statement: "这是一份重复提交的申请内容，长度已经足够，但应当因为已存在申请而被拒绝。", availability: "周末" }) });
    assert.equal(duplicate.status, 409);
    const status = await json(`${playerBase}/api/reviewer/application`, { headers: { Authorization: `Bearer ${playerToken}` } });
    assert.equal(status.body.data.application.status, "APPLIED");
    assert.equal(status.body.data.decision, null);
    return { applicationId: status.body.data.application.id, duplicateStatus: duplicate.status };
  });

  await step("管理员看到申请、发放邀请，玩家端状态变为已受邀", async () => {
    const roster = await json(`${adminBase}/api/admin/reviewers`, { headers: adminHeaders(adminToken, false) });
    assert.equal(roster.status, 200, JSON.stringify(roster.body));
    const application = roster.body.data.applications.find((entry) => entry.email === playerEmail);
    assert.ok(application, "管理员应看到玩家申请");
    assert.equal(roster.body.data.reviewers.length, 0);

    const invited = await json(`${adminBase}/api/admin/reviewers/invite`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ email: playerEmail, displayName: "联验审查员", applicationId: application.id, note: "试点邀请", reason: "邀请申请人为试点审查员" }) });
    assert.equal(invited.status, 201, JSON.stringify(invited.body));
    reviewerId = invited.body.data.reviewer.id;
    inviteCodeValue = invited.body.data.inviteCode;
    assert.ok(inviteCodeValue && inviteCodeValue.length >= 20, "邀请码只返回一次");

    const playerView = await json(`${playerBase}/api/reviewer/application`, { headers: { Authorization: `Bearer ${playerToken}` } });
    assert.equal(playerView.body.data.decision.status, "INVITED");
    assert.ok(playerView.body.data.invitationExpiresAt);
    evidence.reviewerChecks.application = { applicationId: application.id, reviewerId, status: playerView.body.data.application.status, decision: playerView.body.data.decision.status, invitationExpiresAt: playerView.body.data.invitationExpiresAt };
    return evidence.reviewerChecks.application;
  });

  await step("审查员激活、授权并登录独立审查台", async () => {
    const notAuthorized = await json(`${adminBase}/api/admin/reviewers/${reviewerId}/assign`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ puzzleId: mainPuzzleId, reason: "尚未授权时分稿应失败" }) });
    assert.equal(notAuthorized.status, 409);

    // Re-read the invitation code from the audit-free channel: the previous step received it once.
    const activatedFirst = await json(`${adminBase}/api/review/activate`, { method: "POST", body: JSON.stringify({ email: playerEmail, inviteCode: "invalid-invite-code-000000", password: reviewerPassword }) });
    assert.equal(activatedFirst.status, 400);
    assert.ok(inviteCodeValue, "邀请步骤必须交付邀请码");
    const activated = await json(`${adminBase}/api/review/activate`, { method: "POST", body: JSON.stringify({ email: playerEmail, inviteCode: inviteCodeValue, password: reviewerPassword }) });
    assert.equal(activated.status, 200, JSON.stringify(activated.body));

    const pending = await json(`${adminBase}/api/review/login`, { method: "POST", body: JSON.stringify({ email: playerEmail, password: reviewerPassword }) });
    assert.equal(pending.status, 403);
    assert.equal(pending.body.error.code, "REVIEWER_PENDING_AUTHORIZATION");

    const authorized = await json(`${adminBase}/api/admin/reviewers/${reviewerId}/status`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ status: "AUTHORIZED", note: "通过试点", reason: "授权试点审查员" }) });
    assert.equal(authorized.status, 200, JSON.stringify(authorized.body));
    const login = await json(`${adminBase}/api/review/login`, { method: "POST", body: JSON.stringify({ email: playerEmail, password: reviewerPassword }) });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    reviewerToken = login.body.data.token;
    return { reviewerId, status: login.body.data.status };
  });

  await step("令牌跨端被拒：玩家、管理员、审查员三者互不通用", async () => {
    const playerOnReview = await json(`${adminBase}/api/review/me`, { headers: { Authorization: `Bearer ${playerToken}` } });
    const adminOnReview = await json(`${adminBase}/api/review/me`, { headers: { Authorization: `Bearer ${adminToken}` } });
    const reviewerOnAdmin = await json(`${adminBase}/api/admin/puzzles`, { headers: { Authorization: `Bearer ${reviewerToken}` } });
    const reviewerOnPlayers = await json(`${playerBase}/api/me`, { headers: { Authorization: `Bearer ${reviewerToken}` } });
    const adminOnPlayer = await json(`${playerBase}/api/me`, { headers: { Authorization: `Bearer ${adminToken}` } });
    const reviewerPublish = await json(`${adminBase}/api/review/puzzles/${mainPuzzleId}/publish`, { method: "POST", headers: reviewerHeaders(reviewerToken), body: JSON.stringify({}) });
    assert.equal(playerOnReview.status, 401);
    assert.equal(adminOnReview.status, 401);
    assert.equal(reviewerOnAdmin.status, 401);
    assert.equal(reviewerOnPlayers.status, 401);
    assert.equal(adminOnPlayer.status, 401);
    assert.equal(reviewerPublish.status, 404);
    evidence.permissionChecks = {
      playerOnReview: playerOnReview.status, adminOnReview: adminOnReview.status, reviewerOnAdmin: reviewerOnAdmin.status,
      reviewerOnPlayers: reviewerOnPlayers.status, adminOnPlayer: adminOnPlayer.status, reviewerPublish: reviewerPublish.status,
    };
    return evidence.permissionChecks;
  });

  await step("审查员提交题材简投，管理员批准生成草稿并触发自审拦截", async () => {
    const idea = await json(`${adminBase}/api/review/ideas`, {
      method: "POST",
      headers: reviewerHeaders(reviewerToken),
      body: JSON.stringify({ idea: { title: "空摇椅上的雨声", hook: "雨停后摇椅仍在摇晃，屋里却没有风。", targetEmotion: "不安", difficulty: "easy", taste: "warm", ageRating: "ALL", sourceType: "original", proof: "本人原创，可提供大纲", authorNote: "希望按本格结构打磨", authorLabel: "忽略此字段" } }),
    });
    assert.equal(idea.status, 201, JSON.stringify(idea.body));
    assert.equal(idea.body.data.authorReviewerId, reviewerId);

    const decided = await json(`${adminBase}/api/admin/ideas/${idea.body.data.id}/decision`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ decision: "APPROVED", reason: "批准试点投稿" }) });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    selfAuthoredPuzzleId = decided.body.data.puzzle.id;

    const filled = await json(`${adminBase}/api/admin/puzzles/${selfAuthoredPuzzleId}`, { method: "PUT", headers: adminHeaders(adminToken), body: JSON.stringify({ puzzle: { ...structuredClone(samplePuzzle), id: selfAuthoredPuzzleId, title: "空摇椅上的雨声", status: "DRAFT" }, reason: "补全受邀创作者稿件" }) });
    assert.equal(filled.status, 200, JSON.stringify(filled.body));
    const checked = await json(`${adminBase}/api/admin/puzzles/${selfAuthoredPuzzleId}/auto-check`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ reason: "自动检查过的稿件" }) });
    assert.equal(checked.status, 200, JSON.stringify(checked.body));

    const selfAssign = await json(`${adminBase}/api/admin/reviewers/${reviewerId}/assign`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ puzzleId: selfAuthoredPuzzleId, reason: "禁止自审验证" }) });
    assert.equal(selfAssign.status, 403);
    assert.equal(selfAssign.body.error.code, "SELF_REVIEW_FORBIDDEN");
    return { ideaId: idea.body.data.id, selfAuthoredPuzzleId, selfAssign: selfAssign.status };
  });

  await step("主稿件进入人工审核并分稿给审查员", async () => {
    const checked = await json(`${adminBase}/api/admin/puzzles/${mainPuzzleId}/auto-check`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ reason: "自动校验" }) });
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    const detail = await json(`${adminBase}/api/admin/puzzles/${mainPuzzleId}`, { headers: adminHeaders(adminToken, false) });
    assert.equal(detail.body.data.puzzle.status, "HUMAN_REVIEW");
    const assigned = await json(`${adminBase}/api/admin/reviewers/${reviewerId}/assign`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ puzzleId: mainPuzzleId, dueAt: new Date(Date.now() + 86_400_000).toISOString(), note: "首轮审查", reason: "分稿给试点审查员" }) });
    assert.equal(assigned.status, 201, JSON.stringify(assigned.body));
    firstAssignmentId = assigned.body.data.assignment.id;
    return { assignmentId: firstAssignmentId, version: assigned.body.data.assignment.puzzleVersion, contentHash: assigned.body.data.assignment.contentHash };
  });

  await step("审查员只看到被分配的版本，并生成带版本与配置记录的辅审建议", async () => {
    const list = await json(`${adminBase}/api/review/assignments`, { headers: reviewerHeaders(reviewerToken) });
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.data.length, 1);
    assert.equal(list.body.data[0].stale, false);

    const detail = await json(`${adminBase}/api/review/assignments/${firstAssignmentId}`, { headers: reviewerHeaders(reviewerToken) });
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.data.puzzle.version, 1);
    assert.equal(detail.body.data.puzzle.solution, samplePuzzle.solution);
    assert.ok(detail.body.data.autoCheck, "应带当前版本的自动检查证据");

    const assist = await json(`${adminBase}/api/review/assignments/${firstAssignmentId}/assist`, { method: "POST", headers: reviewerHeaders(reviewerToken), body: JSON.stringify({}) });
    assert.equal(assist.status, 201, JSON.stringify(assist.body));
    const run = assist.body.data;
    assert.equal(run.version, 1);
    assert.equal(run.configVersion >= 1, true);
    assert.equal(run.fields.includes("solution"), false);
    assert.equal(run.redactedFields.includes("solution"), true);
    assert.match(run.payloadHash, /^[a-f0-9]{64}$/);
    evidence.assistChecks.local = { version: run.version, configVersion: run.configVersion, mode: run.mode, fields: run.fields, redactedFields: run.redactedFields, suggestions: run.suggestions.length };

    const otherReviewerView = await json(`${adminBase}/api/review/assignments/${randomUUID()}`, { headers: reviewerHeaders(reviewerToken) });
    assert.equal(otherReviewerView.status, 404);
    return evidence.assistChecks.local;
  });

  await step("远程辅审只发送允许的片段，失败时降级且不改变审批状态", async () => {
    const vendorBaseUrl = await startVendor("ok");
    const created = await json(`${adminBase}/api/admin/assist-config`, {
      method: "POST",
      headers: adminHeaders(adminToken),
      body: JSON.stringify({ label: "联验远程辅审", provider: "openai-compatible", model: "mock-review-model", baseUrl: vendorBaseUrl, timeoutMs: 3000, checks: ["consistency", "topic"], allowSolution: false, allowRights: false, allowTestCases: false, apiKey: "mock-key-041", note: "仅联验", reason: "新增远程辅审版本" }),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const version = created.body.data.created.version;
    const activated = await json(`${adminBase}/api/admin/assist-config/activate`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ version, reason: "启用远程辅审" }) });
    assert.equal(activated.status, 200, JSON.stringify(activated.body));

    const before = await json(`${adminBase}/api/admin/puzzles/${mainPuzzleId}`, { headers: adminHeaders(adminToken, false) });
    const assist = await json(`${adminBase}/api/admin/puzzles/${mainPuzzleId}/assist`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ reason: "远程辅审联验" }) });
    assert.equal(assist.status, 201, JSON.stringify(assist.body));
    const run = assist.body.data;
    assert.equal(run.mode, "remote");
    const chat = vendorRequests.filter((entry) => entry.url?.endsWith("/chat/completions")).at(-1);
    assert.ok(chat, "应发生一次远程调用");
    const outbound = chat.body;
    assert.equal(outbound.includes(samplePuzzle.solution.slice(0, 24)), false, "未允许时不得外发汤底");
    assert.equal(outbound.includes("proof"), false, "未允许时不得外发版权证明");
    const serializedRun = JSON.stringify(run);
    assert.equal(serializedRun.includes(chat.body.match(/"Authorization":"[^"]+"/)?.[0] ?? "mock-key-041"), false);
    const after = await json(`${adminBase}/api/admin/puzzles/${mainPuzzleId}`, { headers: adminHeaders(adminToken, false) });
    assert.equal(after.body.data.puzzle.status, before.body.data.puzzle.status);

    vendorMode = "fail";
    const failing = await json(`${adminBase}/api/admin/puzzles/${mainPuzzleId}/assist`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ reason: "远程失败降级联验" }) });
    assert.equal(failing.status, 201, JSON.stringify(failing.body));
    assert.equal(failing.body.data.mode, "local");
    assert.equal(failing.body.data.degraded.code, "REMOTE_HTTP_500");
    const afterFail = await json(`${adminBase}/api/admin/puzzles/${mainPuzzleId}`, { headers: adminHeaders(adminToken, false) });
    assert.equal(afterFail.body.data.puzzle.status, before.body.data.puzzle.status);
    evidence.assistChecks.remote = {
      configVersion: version, mode: run.mode, outboundFields: run.fields, outboundContainsSolution: outbound.includes(samplePuzzle.solution.slice(0, 24)),
      degradedCode: failing.body.data.degraded.code, statusUnchanged: afterFail.body.data.puzzle.status === before.body.data.puzzle.status,
    };
    await stopVendor();

    const local = await json(`${adminBase}/api/admin/assist-config/rollback`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ reason: "联验后回滚到本地辅审" }) });
    assert.equal(local.status, 200, JSON.stringify(local.body));
    return evidence.assistChecks.remote;
  });

  await step("审查员提交退修结论，稿件回到待修订且分稿关闭", async () => {
    const decided = await json(`${adminBase}/api/review/assignments/${firstAssignmentId}/decision`, { method: "POST", headers: reviewerHeaders(reviewerToken), body: JSON.stringify({ decision: "REVISE", scores, compliancePassed: true, opinion: "汤面没有交代门锁的方向，请补充钥匙与反锁的因果，再补一条否定类测试。" }) });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.data.puzzle.status, "REVISION_REQUIRED");
    assert.equal(decided.body.data.assignment.status, "REVISE");

    const repeat = await json(`${adminBase}/api/review/assignments/${firstAssignmentId}/decision`, { method: "POST", headers: reviewerHeaders(reviewerToken), body: JSON.stringify({ decision: "PASS", scores, compliancePassed: true, opinion: "重复提交不应被接受，此处仅用于验证关闭状态。" }) });
    assert.equal(repeat.status, 409);
    assert.equal(repeat.body.error.code, "ASSIGNMENT_CLOSED");
    return { puzzleStatus: decided.body.data.puzzle.status, assignmentStatus: decided.body.data.assignment.status, repeat: repeat.status };
  });

  await step("管理员修订生成新版本，旧分稿失效，重新分稿后审查员通过", async () => {
    const saved = await json(`${adminBase}/api/admin/puzzles/${mainPuzzleId}`, { method: "PUT", headers: adminHeaders(adminToken), body: JSON.stringify({ puzzle: { ...structuredClone(samplePuzzle), id: mainPuzzleId, title: "V0.4.1 联验样题（修订）", status: "REVISION_REQUIRED", solution: `${samplePuzzle.solution} 门锁是屋内的人从内侧反锁的，钥匙留在桌上。` }, reason: "按审查意见修订" }) });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const newVersion = saved.body.data.version;
    assert.equal(newVersion, 2);

    const oldDetail = await json(`${adminBase}/api/review/assignments/${firstAssignmentId}`, { headers: reviewerHeaders(reviewerToken) });
    assert.equal(oldDetail.body.data.stale, true);
    assert.equal(oldDetail.body.data.staleReason, "VERSION_CHANGED");
    assert.equal(oldDetail.body.data.puzzle, undefined);

    const checked = await json(`${adminBase}/api/admin/puzzles/${mainPuzzleId}/auto-check`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ reason: "修订后自动校验" }) });
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    const assigned = await json(`${adminBase}/api/admin/reviewers/${reviewerId}/assign`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ puzzleId: mainPuzzleId, note: "第二轮审查", reason: "重新分稿给同一审查员" }) });
    assert.equal(assigned.status, 201, JSON.stringify(assigned.body));
    secondAssignmentId = assigned.body.data.assignment.id;
    assert.equal(assigned.body.data.assignment.puzzleVersion, newVersion);

    const passed = await json(`${adminBase}/api/review/assignments/${secondAssignmentId}/decision`, { method: "POST", headers: reviewerHeaders(reviewerToken), body: JSON.stringify({ decision: "PASS", scores, compliancePassed: true, opinion: "已补充反锁与钥匙因果，标准问法与否定测试覆盖到位，可以通过复核。" }) });
    assert.equal(passed.status, 200, JSON.stringify(passed.body));
    assert.equal(passed.body.data.puzzle.status, "PLAYTEST");
    return { newVersion, secondAssignmentId, status: passed.body.data.puzzle.status, oldAssignmentStale: oldDetail.body.data.stale };
  });

  await step("管理员真实规则试玩、批准并发布", async () => {
    const policy = samplePuzzle.questionPolicies[0];
    const playtest = await json(`${adminBase}/api/admin/puzzles/${mainPuzzleId}/playtest`, {
      method: "POST",
      headers: adminHeaders(adminToken),
      body: JSON.stringify({ questions: policy.examples.slice(0, 3), expectedOutcomes: policy.examples.slice(0, 3).map(() => policy.expectedAnswer), finalAnswer: samplePuzzle.solution, playtester: "联验试玩员", feedback: "规则回放与审查意见一致", reason: "联验真实规则试玩" }),
    });
    assert.equal(playtest.status, 200, JSON.stringify(playtest.body));
    assert.equal(playtest.body.data.metrics.misjudgments, 0);
    const approved = await json(`${adminBase}/api/admin/puzzles/${mainPuzzleId}/approve`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ reason: "试玩通过后批准" }) });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const published = await json(`${adminBase}/api/admin/puzzles/${mainPuzzleId}/publish`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ reason: "联验发布" }) });
    assert.equal(published.status, 200, JSON.stringify(published.body));
    publishedVersion = published.body.data.puzzle.version;
    return { version: publishedVersion, metrics: playtest.body.data.metrics };
  });

  await step("玩家公开目录只含安全字段，私稿与未发布稿不出现", async () => {
    const catalog = await json(`${playerBase}/api/published-puzzles`);
    assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
    const entry = catalog.body.data.find((item) => item.id === mainPuzzleId);
    assert.ok(entry, "已发布题目应出现在玩家目录");
    const serialized = JSON.stringify(catalog.body);
    for (const forbidden of ["solution", "factGraph", "eyes", "hints", "questionPolicies", "testCases", "rights", "narrative", "proof", "authorReviewerId"]) {
      assert.equal(serialized.includes(`"${forbidden}"`), false, `公开目录泄露字段 ${forbidden}`);
    }
    assert.equal(catalog.body.data.some((item) => item.id === selfAuthoredPuzzleId), false, "未发布稿件不得进入玩家目录");
    const status = await json(`${playerBase}/api/catalog-status`);
    assert.equal(status.body.data.status, "live");
    evidence.catalogChecks = { publishedVersion, entryVersion: entry.version, fields: Object.keys(entry).sort(), status: status.body.data.status };
    return evidence.catalogChecks;
  });

  await step("桌面本地服务以固定版本开局，问答与揭晓不受在线服务影响", async () => {
    await startLocalApi();
    const created = await json(`${localBase}/api/games`, { method: "POST", body: JSON.stringify({ puzzleId: mainPuzzleId, puzzleVersion: publishedVersion, displayName: "联验玩家" }) });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const game = created.body.data.state;
    assert.equal(game.puzzleVersion, publishedVersion);
    assert.equal(JSON.stringify(created.body).includes(samplePuzzle.solution.slice(0, 24)), false);

    const policy = samplePuzzle.questionPolicies[0];
    const answered = await json(`${localBase}/api/games/${game.gameId}/commands`, { method: "POST", body: JSON.stringify({ type: "SUBMIT_QUESTION", question: policy.examples[0], commandId: randomUUID(), expectedVersion: game.version, createdAt: new Date().toISOString() }) });
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    assert.equal(answered.body.data.state.answers.at(-1).outcome, policy.expectedAnswer);
    assert.equal(answered.body.data.state.answers.at(-1).execution?.path, "local");

    const current = await json(`${localBase}/api/games/${game.gameId}`);
    const finished = await json(`${localBase}/api/games/${game.gameId}/commands`, { method: "POST", body: JSON.stringify({ type: "SUBMIT_FINAL_ANSWER", answer: samplePuzzle.solution, commandId: randomUUID(), expectedVersion: current.body.data.state.version, createdAt: new Date().toISOString() }) });
    assert.equal(finished.status, 200, JSON.stringify(finished.body));
    const reveal = await json(`${localBase}/api/games/${game.gameId}/reveal`);
    assert.equal(reveal.status, 200);
    assert.equal(reveal.body.data.result, "WIN");
    return { gameId: game.gameId, puzzleVersion: game.puzzleVersion, answer: answered.body.data.state.answers.at(-1).outcome, result: reveal.body.data.result };
  });

  await step("下架后新局不可选，旧局仍可揭晓；回滚后恢复可玩", async () => {
    const deprecated = await json(`${adminBase}/api/admin/puzzles/${mainPuzzleId}/deprecate`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ reason: "联验下架" }) });
    assert.equal(deprecated.status, 200, JSON.stringify(deprecated.body));
    const catalog = await json(`${playerBase}/api/published-puzzles`);
    assert.equal(catalog.body.data.some((item) => item.id === mainPuzzleId), false);
    const blocked = await json(`${localBase}/api/games`, { method: "POST", body: JSON.stringify({ puzzleId: mainPuzzleId, displayName: "下架后新局" }) });
    assert.equal(blocked.status, 400);

    const rolled = await json(`${adminBase}/api/admin/puzzles/${mainPuzzleId}/rollback`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ targetVersion: publishedVersion, reason: "联验回滚" }) });
    assert.equal(rolled.status, 200, JSON.stringify(rolled.body));
    const after = await json(`${playerBase}/api/published-puzzles`);
    const entry = after.body.data.find((item) => item.id === mainPuzzleId);
    assert.ok(entry);
    assert.equal(entry.version, publishedVersion);
    const fresh = await json(`${localBase}/api/games`, { method: "POST", body: JSON.stringify({ puzzleId: mainPuzzleId, puzzleVersion: publishedVersion, displayName: "回滚后新局" }) });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
    return { deprecateCatalogVisible: false, rollbackVersion: entry.version, newGameVersion: fresh.body.data.state.puzzleVersion };
  });

  await step("撤销审查员后旧会话失效，审计包含审查与辅审动作且不含凭据", async () => {
    const revoked = await json(`${adminBase}/api/admin/reviewers/${reviewerId}/status`, { method: "POST", headers: adminHeaders(adminToken), body: JSON.stringify({ status: "REVOKED", reason: "联验结束试点" }) });
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    const denied = await json(`${adminBase}/api/review/me`, { headers: reviewerHeaders(reviewerToken) });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.code, "REVIEWER_REVOKED");
    const relogin = await json(`${adminBase}/api/review/login`, { method: "POST", body: JSON.stringify({ email: playerEmail, password: reviewerPassword }) });
    assert.equal(relogin.status, 403);

    const audit = await json(`${adminBase}/api/admin/audit?limit=200`, { headers: adminHeaders(adminToken, false) });
    const actions = new Set(audit.body.data.map((entry) => entry.action));
    for (const action of ["REVIEWER_INVITE", "REVIEWER_ACTIVATE", "REVIEWER_AUTHORIZE", "REVIEWER_ASSIGN", "REVIEWER_DECISION", "ASSIST_CONFIG_CREATE", "ASSIST_CONFIG_ACTIVATE", "ASSIST_RUN", "REVIEWER_REVOKE", "PUBLISH_PUZZLE", "ROLLBACK_PUZZLE"]) {
      assert.equal(actions.has(action), true, `审计缺少 ${action}`);
    }
    const raw = await readFile(join(dataDirectory, "audit.jsonl"), "utf8");
    for (const secret of [adminPassword, playerPassword, reviewerPassword, actionConfirmation, "mock-key-041"]) {
      assert.equal(raw.includes(secret), false, "审计不得包含凭据");
    }
    const reviewerLines = raw.split("\n").filter((line) => line.includes("\"REVIEWER_DECISION\""));
    assert.ok(reviewerLines.length >= 2, "两轮审查结论都应留下审计");
    return { reviewerRevoked: denied.body.error.code, actions: actions.size, reviewerDecisionEntries: reviewerLines.length };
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
  await stopVendor().catch(() => undefined);
  if (localApi) await localApi.close().catch(() => undefined);
  if (playerApi) await playerApi.close().catch(() => undefined);
  for (const record of [...processes].reverse()) await stopProcess(record);
  evidence.completedAt ??= new Date().toISOString();
  await writeFile(join(evidenceDirectory, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
}
