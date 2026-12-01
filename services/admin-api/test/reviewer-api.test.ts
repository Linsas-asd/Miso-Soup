import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { samplePuzzle } from "../../../packages/domain/src/sample-puzzle.ts";
import { MemoryAdminRepository } from "../src/repository.ts";
import { MemoryAdminAccountStore } from "../src/admin-store.ts";
import { MemoryHostConfigStore } from "../src/host-config-store.ts";
import { MemoryContentAssistStore, MemoryAssistRunStore } from "../src/content-assist-store.ts";
import { MemoryReviewerStore } from "../src/reviewer-store.ts";
import { MemoryAssignmentStore } from "../src/assignment-store.ts";
import { createAdminApi, type CreateAdminApiOptions } from "../src/server.ts";

const SESSION_SECRET = "reviewer-test-session-secret-at-least-32-chars";
const CONFIRMATION = "CONFIRM-REVIEWER-TEST-AT-LEAST-32-BYTES";
const SETUP_TOKEN = "setup-token-for-reviewer-tests-0123456789";
const NOW = "2026-12-01T10:00:00.000Z";
const scores = { logic: 22, deducibility: 18, twist: 13, answerStability: 13, narrative: 9, compliance: 10, replayability: 5 };
const ORIGIN = "http://127.0.0.1:4400";

async function baseOptions(overrides: Partial<CreateAdminApiOptions> = {}): Promise<CreateAdminApiOptions> {
  const dir = await mkdtemp(join(tmpdir(), "reviewer-api-"));
  return {
    sessionSecret: SESSION_SECRET,
    actionConfirmation: CONFIRMATION,
    setupToken: SETUP_TOKEN,
    reviewerWebOrigins: [ORIGIN],
    playerUsersFile: join(dir, "players.json"),
    repository: new MemoryAdminRepository(),
    accountStore: new MemoryAdminAccountStore(),
    hostConfigStore: new MemoryHostConfigStore(),
    reviewerStore: new MemoryReviewerStore(),
    assignmentStore: new MemoryAssignmentStore(),
    assistConfigStore: new MemoryContentAssistStore(),
    assistRunStore: new MemoryAssistRunStore(),
    clock: () => new Date(NOW),
    ...overrides,
  };
}

async function withServer(run: (base: string) => Promise<void>, options: CreateAdminApiOptions): Promise<void> {
  const api = createAdminApi(options);
  await new Promise<void>((resolve) => api.server.listen(0, "127.0.0.1", resolve));
  const address = api.server.address();
  assert.ok(address && typeof address !== "string");
  try { await run(`http://127.0.0.1:${address.port}`); }
  finally { await api.close(); }
}

function request(base: string, path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${base}${path}`, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
}
function adminAuth(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "X-Admin-Confirmation": CONFIRMATION };
}
async function body<T>(response: Response): Promise<T> {
  const text = await response.text();
  return (text ? JSON.parse(text) : {}) as T;
}

async function bootstrapAdmin(base: string): Promise<string> {
  const response = await request(base, "/api/admin/bootstrap", { method: "POST", headers: { "X-Admin-Setup-Token": SETUP_TOKEN }, body: JSON.stringify({ email: "owner@example.test", password: "owner password 1234", displayName: "负责人" }) });
  assert.equal(response.status, 201, await response.clone().text());
  return (await body<{ data: { token: string } }>(response)).data.token;
}

/** Creates a draft and drives it to HUMAN_REVIEW so it can be assigned. */
async function readyPuzzle(base: string, adminToken: string, id = "puz_review_flow"): Promise<string> {
  const created = await request(base, "/api/admin/puzzles", { method: "POST", headers: adminAuth(adminToken), body: JSON.stringify({ puzzle: { ...structuredClone(samplePuzzle), id, status: "DRAFT", title: `审查流程样题 ${id}` }, reason: "审查流程测试录入" }) });
  assert.equal(created.status, 201, await created.clone().text());
  const checked = await request(base, `/api/admin/puzzles/${id}/auto-check`, { method: "POST", headers: adminAuth(adminToken), body: JSON.stringify({ reason: "自动校验" }) });
  assert.equal(checked.status, 200, await checked.clone().text());
  return id;
}

interface InvitedReviewer { id: string; email: string; inviteCode: string; token: string }

async function inviteAndSignIn(base: string, adminToken: string, email = "reviewer@example.test"): Promise<InvitedReviewer> {
  const invited = await request(base, "/api/admin/reviewers/invite", { method: "POST", headers: adminAuth(adminToken), body: JSON.stringify({ email, displayName: "受审员甲", note: "试点邀请", reason: "邀请试点审查员" }) });
  assert.equal(invited.status, 201, await invited.clone().text());
  const invite = await body<{ data: { reviewer: { id: string }; inviteCode: string } }>(invited);

  const activated = await request(base, "/api/review/activate", { method: "POST", body: JSON.stringify({ email, inviteCode: invite.data.inviteCode, password: "reviewer password 1234" }) });
  assert.equal(activated.status, 200, await activated.clone().text());

  const beforeAuth = await request(base, "/api/review/login", { method: "POST", body: JSON.stringify({ email, password: "reviewer password 1234" }) });
  assert.equal(beforeAuth.status, 403);
  assert.equal((await body<{ error: { code: string } }>(beforeAuth)).error.code, "REVIEWER_PENDING_AUTHORIZATION");

  const authorized = await request(base, `/api/admin/reviewers/${invite.data.reviewer.id}/status`, { method: "POST", headers: adminAuth(adminToken), body: JSON.stringify({ status: "AUTHORIZED", note: "通过试点", reason: "授权试点审查员" }) });
  assert.equal(authorized.status, 200, await authorized.clone().text());

  const login = await request(base, "/api/review/login", { method: "POST", headers: { Origin: ORIGIN }, body: JSON.stringify({ email, password: "reviewer password 1234" }) });
  assert.equal(login.status, 200, await login.clone().text());
  const token = (await body<{ data: { token: string } }>(login)).data.token;
  return { id: invite.data.reviewer.id, email, inviteCode: invite.data.inviteCode, token };
}

test("reviewer credentials never unlock the admin surface and admin credentials never unlock review", async () => {
  const options = await baseOptions();
  await withServer(async (base) => {
    const adminToken = await bootstrapAdmin(base);
    const reviewer = await inviteAndSignIn(base, adminToken);
    const reviewerAuth = { Authorization: `Bearer ${reviewer.token}` };

    const reviewerOnAdmin = await request(base, "/api/admin/puzzles", { headers: reviewerAuth });
    assert.equal(reviewerOnAdmin.status, 401);
    const adminOnReview = await request(base, "/api/review/me", { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(adminOnReview.status, 401);
    const playerLike = await request(base, "/api/review/me", { headers: { Authorization: "Bearer player-ish-token" } });
    assert.equal(playerLike.status, 401);
    const publishAttempt = await request(base, "/api/review/puzzles/puz_x/publish", { method: "POST", headers: reviewerAuth, body: JSON.stringify({}) });
    assert.equal(publishAttempt.status, 404);
    const me = await request(base, "/api/review/me", { headers: reviewerAuth });
    assert.equal(me.status, 200);
    const permissions = (await body<{ data: { permissions: string[] } }>(me)).data.permissions;
    assert.equal(permissions.includes("PUBLISH"), false);
    assert.equal(permissions.includes("CONFIGURE_MODEL"), false);
  }, options);
});

test("assignment is version bound, assist runs are recorded, and REVISE invalidates the assignment", async () => {
  const options = await baseOptions();
  await withServer(async (base) => {
    const adminToken = await bootstrapAdmin(base);
    const reviewer = await inviteAndSignIn(base, adminToken);
    const reviewerAuth = { Authorization: `Bearer ${reviewer.token}` };
    const puzzleId = await readyPuzzle(base, adminToken);

    const assigned = await request(base, `/api/admin/reviewers/${reviewer.id}/assign`, { method: "POST", headers: adminAuth(adminToken), body: JSON.stringify({ puzzleId, note: "首轮审查", reason: "分稿给试点审查员" }) });
    assert.equal(assigned.status, 201, await assigned.clone().text());
    const assignment = (await body<{ data: { assignment: { id: string; puzzleVersion: number; contentHash: string } } }>(assigned)).data.assignment;

    const detail = await request(base, `/api/review/assignments/${assignment.id}`, { headers: reviewerAuth });
    assert.equal(detail.status, 200, await detail.clone().text());
    const view = (await body<{ data: { stale: boolean; puzzle: { solution: string; version: number } } }>(detail)).data;
    assert.equal(view.stale, false);
    assert.equal(view.puzzle.version, assignment.puzzleVersion);
    assert.equal(view.puzzle.solution, samplePuzzle.solution);

    const assist = await request(base, `/api/review/assignments/${assignment.id}/assist`, { method: "POST", headers: reviewerAuth, body: JSON.stringify({}) });
    assert.equal(assist.status, 201, await assist.clone().text());
    const run = (await body<{ data: { version: number; fields: string[]; redactedFields: string[]; payloadHash: string; mode: string; suggestions: unknown[] } }>(assist)).data;
    assert.equal(run.version, assignment.puzzleVersion);
    assert.equal(run.mode, "local");
    assert.equal(run.fields.includes("solution"), false);
    assert.equal(run.redactedFields.includes("solution"), true);
    assert.match(run.payloadHash, /^[a-f0-9]{64}$/);

    const revised = await request(base, `/api/review/assignments/${assignment.id}/decision`, { method: "POST", headers: reviewerAuth, body: JSON.stringify({ decision: "REVISE", scores, compliancePassed: true, opinion: "汤面没有解释门锁方向，请补充锁门与钥匙的因果。" }) });
    assert.equal(revised.status, 200, await revised.clone().text());
    const afterRevise = (await body<{ data: { target: string; puzzle: { status: string } } }>(revised)).data;
    assert.equal(afterRevise.target, "REVISION_REQUIRED");
    assert.equal(afterRevise.puzzle.status, "REVISION_REQUIRED");

    const again = await request(base, `/api/review/assignments/${assignment.id}/decision`, { method: "POST", headers: reviewerAuth, body: JSON.stringify({ decision: "PASS", scores, compliancePassed: true, opinion: "已补充完整，可以通过复核。" }) });
    assert.equal(again.status, 409);
    assert.equal((await body<{ error: { code: string } }>(again)).error.code, "ASSIGNMENT_CLOSED");

    const saved = await request(base, `/api/admin/puzzles/${puzzleId}`, { method: "PUT", headers: adminAuth(adminToken), body: JSON.stringify({ puzzle: { ...structuredClone(samplePuzzle), id: puzzleId, title: samplePuzzle.title, status: "REVISION_REQUIRED" }, reason: "按退修意见修订" }) });
    assert.equal(saved.status, 200, await saved.clone().text());
    const next = (await body<{ data: { version: number } }>(saved)).data;
    assert.ok(next.version > assignment.puzzleVersion);
  }, options);
});

test("a version change makes the old assignment stale and blocks any conclusion", async () => {
  const options = await baseOptions();
  await withServer(async (base) => {
    const adminToken = await bootstrapAdmin(base);
    const reviewer = await inviteAndSignIn(base, adminToken);
    const reviewerAuth = { Authorization: `Bearer ${reviewer.token}` };
    const puzzleId = await readyPuzzle(base, adminToken, "puz_stale_flow");
    const assigned = await request(base, `/api/admin/reviewers/${reviewer.id}/assign`, { method: "POST", headers: adminAuth(adminToken), body: JSON.stringify({ puzzleId, reason: "分稿" }) });
    const assignmentId = (await body<{ data: { assignment: { id: string } } }>(assigned)).data.assignment.id;

    // The administrator returns the puzzle for revision (a path that also exists
    // without the reviewer), then saves a new version.
    const reviewed = await request(base, `/api/admin/puzzles/${puzzleId}/human-review`, { method: "POST", headers: adminAuth(adminToken), body: JSON.stringify({ reviewer: "管理员复核", decision: "REVISE", scores, compliancePassed: true, reason: "需要补充门锁方向" }) });
    assert.equal(reviewed.status, 200, await reviewed.clone().text());
    const saved = await request(base, `/api/admin/puzzles/${puzzleId}`, { method: "PUT", headers: adminAuth(adminToken), body: JSON.stringify({ puzzle: { ...structuredClone(samplePuzzle), id: puzzleId, title: `${samplePuzzle.title}（修订）`, status: "REVISION_REQUIRED" }, reason: "管理员直接修订" }) });
    assert.equal(saved.status, 200, await saved.clone().text());

    const detail = await request(base, `/api/review/assignments/${assignmentId}`, { headers: reviewerAuth });
    const view = (await body<{ data: { stale: boolean; staleReason?: string; puzzle?: unknown } }>(detail)).data;
    assert.equal(view.stale, true);
    assert.equal(view.staleReason, "VERSION_CHANGED");
    assert.equal(view.puzzle, undefined);

    const blocked = await request(base, `/api/review/assignments/${assignmentId}/decision`, { method: "POST", headers: reviewerAuth, body: JSON.stringify({ decision: "PASS", scores, compliancePassed: true, opinion: "旧版本结论不应被接受。" }) });
    assert.equal(blocked.status, 409);
    assert.equal((await body<{ error: { code: string } }>(blocked)).error.code, "ASSIGNMENT_STALE");
  }, options);
});

test("a reviewer cannot be assigned a puzzle derived from their own idea", async () => {
  const options = await baseOptions();
  await withServer(async (base) => {
    const adminToken = await bootstrapAdmin(base);
    const reviewer = await inviteAndSignIn(base, adminToken);
    const reviewerAuth = { Authorization: `Bearer ${reviewer.token}` };

    const ideaResponse = await request(base, "/api/review/ideas", {
      method: "POST",
      headers: reviewerAuth,
      body: JSON.stringify({ idea: { title: "自己的题材", hook: "一位审查员提交的题材钩子，用于验证自审拦截。", targetEmotion: "不安", difficulty: "easy", taste: "warm", ageRating: "ALL", sourceType: "original", proof: "原创声明", authorNote: "自审测试", authorLabel: "不应使用" } }),
    });
    assert.equal(ideaResponse.status, 201, await ideaResponse.clone().text());
    const createdIdea = await body<{ data: { id: string; authorReviewerId?: string } }>(ideaResponse);
    const ideaId = createdIdea.data.id;
    assert.equal(createdIdea.data.authorReviewerId, reviewer.id);

    const decided = await request(base, `/api/admin/ideas/${ideaId}/decision`, { method: "POST", headers: adminAuth(adminToken), body: JSON.stringify({ decision: "APPROVED", reason: "批准自审测试简投" }) });
    assert.equal(decided.status, 200, await decided.clone().text());
    const puzzleId = (await body<{ data: { puzzle: { id: string } } }>(decided)).data.puzzle.id;

    // Fill the generated draft with a complete, valid puzzle so it can reach HUMAN_REVIEW.
    const filled = await request(base, `/api/admin/puzzles/${puzzleId}`, { method: "PUT", headers: adminAuth(adminToken), body: JSON.stringify({ puzzle: { ...structuredClone(samplePuzzle), id: puzzleId, title: "自审测试稿件", status: "DRAFT" }, reason: "补全自审测试稿件" }) });
    assert.equal(filled.status, 200, await filled.clone().text());
    const checked = await request(base, `/api/admin/puzzles/${puzzleId}/auto-check`, { method: "POST", headers: adminAuth(adminToken), body: JSON.stringify({ reason: "自动校验" }) });
    assert.equal(checked.status, 200, await checked.clone().text());
    const detail = await request(base, `/api/admin/puzzles/${puzzleId}`, { headers: { Authorization: `Bearer ${adminToken}` } });
    const status = (await body<{ data: { puzzle: { status: string } } }>(detail)).data.puzzle.status;
    assert.equal(status, "HUMAN_REVIEW");

    const selfAssign = await request(base, `/api/admin/reviewers/${reviewer.id}/assign`, { method: "POST", headers: adminAuth(adminToken), body: JSON.stringify({ puzzleId, reason: "尝试自审分稿" }) });
    assert.equal(selfAssign.status, 403);
    assert.equal((await body<{ error: { code: string } }>(selfAssign)).error.code, "SELF_REVIEW_FORBIDDEN");
  }, options);
});

test("revocation and pause invalidate live reviewer sessions", async () => {
  const options = await baseOptions();
  await withServer(async (base) => {
    const adminToken = await bootstrapAdmin(base);
    const reviewer = await inviteAndSignIn(base, adminToken);
    const reviewerAuth = { Authorization: `Bearer ${reviewer.token}` };

    assert.equal((await request(base, "/api/review/me", { headers: reviewerAuth })).status, 200);
    const paused = await request(base, `/api/admin/reviewers/${reviewer.id}/status`, { method: "POST", headers: adminAuth(adminToken), body: JSON.stringify({ status: "PAUSED", note: "临时暂停", reason: "暂停试点审查员" }) });
    assert.equal(paused.status, 200, await paused.clone().text());
    const afterPause = await request(base, "/api/review/me", { headers: reviewerAuth });
    assert.equal(afterPause.status, 403);
    assert.equal((await body<{ error: { code: string } }>(afterPause)).error.code, "REVIEWER_PAUSED");

    const relogin = await request(base, "/api/review/login", { method: "POST", body: JSON.stringify({ email: reviewer.email, password: "reviewer password 1234" }) });
    assert.equal(relogin.status, 403);
    assert.equal((await body<{ error: { code: string } }>(relogin)).error.code, "REVIEWER_PAUSED");

    await request(base, `/api/admin/reviewers/${reviewer.id}/status`, { method: "POST", headers: adminAuth(adminToken), body: JSON.stringify({ status: "AUTHORIZED", reason: "恢复试点" }) });
    const resumedLogin = await request(base, "/api/review/login", { method: "POST", body: JSON.stringify({ email: reviewer.email, password: "reviewer password 1234" }) });
    assert.equal(resumedLogin.status, 200);
    const resumedToken = (await body<{ data: { token: string } }>(resumedLogin)).data.token;

    const revoked = await request(base, `/api/admin/reviewers/${reviewer.id}/status`, { method: "POST", headers: adminAuth(adminToken), body: JSON.stringify({ status: "REVOKED", reason: "结束试点" }) });
    assert.equal(revoked.status, 200);
    const afterRevoke = await request(base, "/api/review/me", { headers: { Authorization: `Bearer ${resumedToken}` } });
    assert.equal(afterRevoke.status, 403);
    assert.equal((await body<{ error: { code: string } }>(afterRevoke)).error.code, "REVIEWER_REVOKED");
    const blockedLogin = await request(base, "/api/review/login", { method: "POST", body: JSON.stringify({ email: reviewer.email, password: "reviewer password 1234" }) });
    assert.equal(blockedLogin.status, 403);
    assert.equal((await body<{ error: { code: string } }>(blockedLogin)).error.code, "REVIEWER_REVOKED");
  }, options);
});

test("content assist configuration is versioned, independent, and never changes the workflow state", async () => {
  const options = await baseOptions();
  await withServer(async (base) => {
    const adminToken = await bootstrapAdmin(base);
    const puzzleId = await readyPuzzle(base, adminToken, "puz_assist_flow");
    const adminHeaders = adminAuth(adminToken);

    const initial = await request(base, "/api/admin/assist-config", { headers: { Authorization: `Bearer ${adminToken}` } });
    const initialDocument = (await body<{ data: { document: { activeVersion: number; versions: unknown[] } } }>(initial)).data.document;
    assert.equal(initialDocument.activeVersion, 1);
    assert.equal(initialDocument.versions.length, 1);

    const created = await request(base, "/api/admin/assist-config", { method: "POST", headers: adminHeaders, body: JSON.stringify({ label: "远程辅审", provider: "local-heuristic", model: "local-heuristic-v1", timeoutMs: 3000, checks: ["consistency", "eyeCoverage"], allowSolution: false, allowRights: false, allowTestCases: true, note: "仅本地", reason: "新增辅审版本" }) });
    assert.equal(created.status, 201, await created.clone().text());
    const version = (await body<{ data: { created: { version: number } } }>(created)).data.created.version;

    const activated = await request(base, "/api/admin/assist-config/activate", { method: "POST", headers: adminHeaders, body: JSON.stringify({ version, reason: "启用辅审版本" }) });
    assert.equal(activated.status, 200, await activated.clone().text());

    const before = await request(base, `/api/admin/puzzles/${puzzleId}`, { headers: { Authorization: `Bearer ${adminToken}` } });
    const beforeStatus = (await body<{ data: { puzzle: { status: string; version: number } } }>(before)).data.puzzle;

    const assist = await request(base, `/api/admin/puzzles/${puzzleId}/assist`, { method: "POST", headers: adminHeaders, body: JSON.stringify({ reason: "管理员生成辅审建议" }) });
    assert.equal(assist.status, 201, await assist.clone().text());
    const run = (await body<{ data: { configVersion: number; version: number; fields: string[] } }>(assist)).data;
    assert.equal(run.configVersion, version);
    assert.equal(run.version, beforeStatus.version);
    assert.equal(run.fields.includes("solution"), false);

    const after = await request(base, `/api/admin/puzzles/${puzzleId}`, { headers: { Authorization: `Bearer ${adminToken}` } });
    const afterStatus = (await body<{ data: { puzzle: { status: string; version: number } } }>(after)).data.puzzle;
    assert.equal(afterStatus.status, beforeStatus.status);
    assert.equal(afterStatus.version, beforeStatus.version);

    const runs = await request(base, `/api/admin/assist-runs?puzzleId=${puzzleId}`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(runs.status, 200);
    assert.ok((await body<{ data: unknown[] }>(runs)).data.length >= 1);

    const badChecks = await request(base, "/api/admin/assist-config", { method: "POST", headers: adminHeaders, body: JSON.stringify({ label: "无检查项", provider: "local-heuristic", model: "local-heuristic-v1", checks: [], reason: "缺少检查项" }) });
    assert.equal(badChecks.status, 400);
  }, options);
});

test("remote assist failure degrades to local rules and leaves the puzzle untouched", async () => {
  const { createServer } = await import("node:http");
  const remote = createServer((_request, response) => { response.writeHead(500); response.end("boom"); });
  await new Promise<void>((resolve) => remote.listen(0, "127.0.0.1", resolve));
  const address = remote.address();
  assert.ok(address && typeof address !== "string");
  const options = await baseOptions();
  try {
    await withServer(async (base) => {
      const adminToken = await bootstrapAdmin(base);
      const adminHeaders = adminAuth(adminToken);
      const puzzleId = await readyPuzzle(base, adminToken, "puz_remote_fail");
      const created = await request(base, "/api/admin/assist-config", { method: "POST", headers: adminHeaders, body: JSON.stringify({ label: "远程辅审失败", provider: "openai-compatible", model: "mock-model", baseUrl: `http://127.0.0.1:${address.port}/v1`, timeoutMs: 1500, checks: ["topic", "consistency"], allowSolution: true, allowRights: false, allowTestCases: true, apiKey: "test-key", reason: "模拟远程辅审" }) });
      assert.equal(created.status, 201, await created.clone().text());
      const version = (await body<{ data: { created: { version: number } } }>(created)).data.created.version;
      await request(base, "/api/admin/assist-config/activate", { method: "POST", headers: adminHeaders, body: JSON.stringify({ version, reason: "启用模拟远程辅审" }) });

      const assist = await request(base, `/api/admin/puzzles/${puzzleId}/assist`, { method: "POST", headers: adminHeaders, body: JSON.stringify({ reason: "远程失败回退" }) });
      assert.equal(assist.status, 201, await assist.clone().text());
      const run = (await body<{ data: { mode: string; degraded?: { code: string }; suggestions: unknown[]; redactedFields: string[] } }>(assist)).data;
      assert.equal(run.mode, "local");
      assert.equal(run.degraded?.code, "REMOTE_HTTP_500");
      assert.ok(run.suggestions.length > 0);

      const detail = await request(base, `/api/admin/puzzles/${puzzleId}`, { headers: { Authorization: `Bearer ${adminToken}` } });
      assert.equal((await body<{ data: { puzzle: { status: string } } }>(detail)).data.puzzle.status, "HUMAN_REVIEW");
    }, options);
  } finally {
    await new Promise<void>((resolve) => remote.close(() => resolve()));
  }
});
