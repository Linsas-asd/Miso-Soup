import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { publishedCatalogHash, samplePuzzle, snapshotHash, type PublishedPuzzleCatalog, type PuzzlePackage, type TopicIdea } from "../../../packages/domain/src/index.ts";
import { hashPassword } from "../../player-api/src/password.ts";
import { loadAdminConfig } from "../src/config.ts";
import { atomicWriteGroup, FileAdminRepository, MemoryAdminRepository, type StoredKnowledgeBaseDocument } from "../src/repository.ts";
import { createAdminApi, type CreateAdminApiOptions } from "../src/server.ts";
import { FilePlayableCatalogSource } from "../../local-api/src/published-catalog.ts";
import { createLocalApi } from "../../local-api/src/server.ts";
import { FilePublishedPuzzleSource } from "../../player-api/src/catalog.ts";

const SECRET = "knowledge-test-session-secret-at-least-32-characters";
const CONFIRMATION = "KNOWLEDGE-TEST-CONFIRMATION-AT-LEAST-32-BYTES";
const PASSWORD = "correct horse battery staple";
const PASSWORD_HASH = hashPassword(PASSWORD);
const SCORES = { logic: 22, deducibility: 18, twist: 13, answerStability: 13, narrative: 9, compliance: 10, replayability: 5 };

function validPuzzle(id = `puz_knowledge_${randomUUID().replaceAll("-", "").slice(0, 8)}`): PuzzlePackage {
  const puzzle = structuredClone({ ...samplePuzzle, id, status: "DRAFT" as const });
  puzzle.narrative = {
    roles: [{ id: "r_lin", name: "林舟", description: "夜班保安" }], locations: [{ id: "l_office", name: "办公室", description: "事发地点" }], objects: [{ id: "o_umbrella", name: "黑色雨伞", description: "藏有录音设备" }],
    timeline: [{ id: "t_alarm", time: "深夜", event: "报警保存证据" }], causality: { rootCauseFactId: "f_blackmail", surfaceFactId: "f_call", explanation: "长期胁迫促使林舟报警保存证据。" }, audioRequirements: [],
  };
  puzzle.testCases.push(...(["synonym", "negation", "wrong_answer", "ambiguous", "compound", "irrelevant"] as const).map((category, index) => ({
    id: `coverage_${category}`, question: puzzle.questionPolicies[index]!.examples[0]!, expectedOutcome: puzzle.questionPolicies[index]!.expectedAnswer, policyId: puzzle.questionPolicies[index]!.id, category,
  })));
  return puzzle;
}

function ideaInput(): Omit<TopicIdea, "id" | "status" | "createdAt" | "updatedAt"> {
  return { title: "末班车", hook: "末班车上只有一名乘客，司机却数到了两个人。", targetEmotion: "好奇", difficulty: "easy", taste: "clear", ageRating: "12+", sourceType: "original", proof: "original-author-record", authorNote: "关注通勤孤独感", authorLabel: "测试作者" };
}

interface Harness {
  base: string;
  token: string;
  post: (path: string, body?: Record<string, unknown>, ok?: number) => Promise<any>;
  get: (path: string) => Promise<any>;
  put: (path: string, body: unknown, ok?: number) => Promise<any>;
}

async function harness(repository: MemoryAdminRepository | FileAdminRepository, run: (h: Harness) => Promise<void>): Promise<void> {
  let now = Date.parse("2026-11-30T12:00:00.000Z");
  const api = createAdminApi({
    admin: { id: "deployment-admin", email: "admin@example.test", passwordHash: PASSWORD_HASH },
    sessionSecret: SECRET, actionConfirmation: CONFIRMATION, repository, clock: () => new Date(now += 1000),
  });
  await new Promise<void>((resolve) => api.server.listen(0, "127.0.0.1", resolve));
  const address = api.server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const call = async (path: string, method: string, body?: unknown, authenticated = true, confirmation = true): Promise<any> => {
    const response = await fetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json", ...(authenticated ? { Authorization: `Bearer ${token}` } : {}), ...(confirmation ? { "X-Admin-Confirmation": CONFIRMATION } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() as any };
  };
  const login = await call("/api/admin/login", "POST", { email: "admin@example.test", password: PASSWORD }, false, false);
  assert.equal(login.status, 200);
  const token = login.body.data.token as string;
  const expect = (result: { status: number; body: any }, status: number): any => { assert.equal(result.status, status, JSON.stringify(result.body)); return status >= 400 ? result.body : result.body.data; };
  const post = async (path: string, body: Record<string, unknown> = { reason: "知识库测试" }, ok = 200) => expect(await call(`/api/admin${path}`, "POST", body), ok);
  const get = async (path: string) => expect(await call(`/api/admin${path}`, "GET"), 200);
  const put = async (path: string, body: unknown, ok = 200) => expect(await call(`/api/admin${path}`, "PUT", body), ok);
  try { await run({ base, token, post, get, put }); }
  finally { await api.close(); }
}

async function createPuzzle(h: Harness, puzzle = validPuzzle()): Promise<PuzzlePackage> {
  return h.post("/puzzles", { puzzle, reason: "创建草稿" }, 201);
}

async function review(h: Harness, id: string, scores = SCORES, compliancePassed = true, decision = "PASS"): Promise<any> {
  return h.post(`/puzzles/${id}/human-review`, { reviewer: "审核员", decision, reason: "人工审核", scores, compliancePassed });
}

async function playtest(h: Harness, id: string, finalAnswer = samplePuzzle.solution, expected = "YES"): Promise<any> {
  return h.post(`/puzzles/${id}/playtest`, { reason: "真实规则引擎试玩", questions: ["林舟是本案涉及的人物吗"], expectedOutcomes: [expected], requestHints: 1, finalAnswer, playtester: "试玩员", feedback: "真实规则引擎试玩" });
}

async function toApproved(h: Harness, id: string): Promise<void> {
  await h.post(`/puzzles/${id}/auto-check`);
  await review(h, id);
  await playtest(h, id);
  await h.post(`/puzzles/${id}/approve`);
}

test("admin publication is immediately playable locally and readable by the player API without private fields", async () => {
  const directory = await mkdtemp(join(tmpdir(), "turtle-publication-e2e-"));
  try {
    const repository = new FileAdminRepository(directory);
    await harness(repository, async (h) => {
      const puzzle = await createPuzzle(h);
      await toApproved(h, puzzle.id);
      await h.post(`/puzzles/${puzzle.id}/publish`, { reason: "端到端发布" });
      const source = new FilePlayableCatalogSource(join(directory, "published-puzzles.json"), join(directory, "private-puzzles.json"), directory);
      const local = createLocalApi({ puzzles: [], catalog: source });
      await new Promise<void>((resolve) => local.server.listen(0, "127.0.0.1", resolve));
      try {
        const address = local.server.address();
        assert.ok(address && typeof address !== "string");
        const base = `http://127.0.0.1:${address.port}`;
        const catalogResponse = await fetch(`${base}/api/puzzles`);
        const catalog = await catalogResponse.json() as any;
        assert.equal(catalogResponse.status, 200);
        assert.equal(catalog.data.length, 1);
        assert.equal(JSON.stringify(catalog).includes(puzzle.solution), false);
        assert.equal(JSON.stringify(catalog).includes("factGraph"), false);
        const created = await fetch(`${base}/api/games`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ puzzleId: puzzle.id, puzzleVersion: 1, displayName: "发布端到端" }) });
        assert.equal(created.status, 201, JSON.stringify(await created.json()));
        const player = await new FilePublishedPuzzleSource(join(directory, "published-puzzles.json")).load();
        assert.equal(player.length, 1);
        assert.equal(player[0]?.id, puzzle.id);
        assert.equal(JSON.stringify(player).includes(puzzle.rights.proof), false);
        await h.post(`/puzzles/${puzzle.id}/deprecate`, { reason: "端到端下架" });
        assert.equal((await fetch(`${base}/api/games`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ puzzleId: puzzle.id, displayName: "下架后" }) })).status, 400);
      } finally { await local.close(); }
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("idea submission, rejection and approval create the correct linked DRAFT", async () => {
  await harness(new MemoryAdminRepository(), async (h) => {
    const overview = await h.get("/overview");
    assert.equal(overview.totalIdeas, 0);
    assert.equal(overview.totalPuzzles, 0);
    assert.match(overview.catalogHash, /^[a-f0-9]{64}$/);
    const idea = await h.post("/ideas", { ...ideaInput(), reason: "简投灵感" }, 201);
    assert.equal(idea.status, "IDEA");
    assert.equal(idea.decisionReason, undefined);
    assert.equal((await h.get("/ideas")).length, 1);
    const rejected = await h.post(`/ideas/${idea.id}/decision`, { decision: "REJECTED", reason: "版权依据不足" });
    assert.equal(rejected.idea.status, "REJECTED");
    assert.equal(rejected.idea.decisionReason, "版权依据不足");
    assert.equal(rejected.puzzle, undefined);
    assert.equal((await h.post(`/ideas/${idea.id}/decision`, { decision: "APPROVED", reason: "重复决策" }, 409)).error.code, "INVALID_STATE");
    const accepted = await h.post("/ideas", { ...ideaInput(), reason: "简投灵感" }, 201);
    const approved = await h.post(`/ideas/${accepted.id}/decision`, { decision: "APPROVED", reason: "进入创作" });
    assert.equal(approved.idea.status, "APPROVED");
    assert.equal(approved.puzzle.status, "DRAFT");
    assert.equal(approved.puzzle.version, 1);
    assert.equal(approved.puzzle.id, approved.idea.puzzleId);
    assert.equal(approved.puzzle.rights.author, ideaInput().authorLabel);
    assert.equal((await h.get("/overview")).ideaCounts.IDEA ?? 0, 0);
    const entries = await h.get("/audit");
    assert.deepEqual(entries.map((entry: any) => entry.action), ["APPROVE_IDEA", "CREATE_IDEA", "REJECT_IDEA", "CREATE_IDEA"]);
    assert.ok(entries.every((entry: any) => !JSON.stringify(entry).includes(h.token)));
  });
});

test("draft saves assign immutable increasing versions and reject client status/version", async () => {
  await harness(new MemoryAdminRepository(), async (h) => {
    const puzzle = await createPuzzle(h);
    const saved = await h.put(`/puzzles/${puzzle.id}`, { puzzle: { ...puzzle, title: "第二版标题", status: "PUBLISHED", version: 99 }, reason: "保存内容" });
    assert.equal(saved.version, 2);
    assert.equal(saved.status, "DRAFT");
    const savedAgain = await h.put(`/puzzles/${puzzle.id}`, { puzzle: saved, reason: "相同内容也产生新版本" });
    assert.equal(savedAgain.version, 3);
    const detail = await h.get(`/puzzles/${puzzle.id}`);
    assert.deepEqual(detail.record.versions.map((item: PuzzlePackage) => item.version), [1, 2, 3]);
    assert.equal(detail.record.versions[0].title, puzzle.title);
    assert.equal(detail.record.versions[1].title, "第二版标题");
    assert.equal(detail.record.transitions.length, 0);
    await h.put(`/puzzles/${puzzle.id}`, { puzzle: { ...saved, title: "" }, reason: "非法保存" }, 400);
    assert.equal((await h.get(`/puzzles/${puzzle.id}`)).puzzle.version, 3);
    const entries = await h.get("/audit");
    assert.deepEqual(entries.slice(0, 2).map((entry: any) => entry.object.version), [3, 2]);
  });
});

test("automatic check records issues, enters revision, and rechecks a repaired draft", async () => {
  await harness(new MemoryAdminRepository(), async (h) => {
    const broken = structuredClone(samplePuzzle);
    delete broken.narrative;
    broken.testCases = broken.testCases.filter((item) => item.category === "normal");
    const puzzle = await createPuzzle(h, { ...broken, id: `puz_broken_${randomUUID().replaceAll("-", "").slice(0, 8)}`, status: "DRAFT" });
    const failed = await h.post(`/puzzles/${puzzle.id}/auto-check`);
    assert.equal(failed.puzzle.status, "REVISION_REQUIRED");
    assert.ok(failed.issues.some((issue: any) => issue.path === "narrative"));
    assert.ok(failed.issues.some((issue: any) => issue.code === "TEST_COVERAGE"));
    const detail = await h.get(`/puzzles/${puzzle.id}`);
    assert.equal(detail.record.autoChecks[0].version, 1);
    assert.deepEqual(detail.record.transitions.map((event: any) => [event.from, event.to]), [["DRAFT", "AUTO_CHECKING"], ["AUTO_CHECKING", "REVISION_REQUIRED"]]);
    const auditId = (await h.get("/audit"))[0].id;
    assert.ok(detail.record.transitions.every((event: any) => event.auditEventId === auditId));
    const repaired = await h.put(`/puzzles/${puzzle.id}`, { puzzle: validPuzzle(puzzle.id), reason: "修复校验问题" });
    assert.equal(repaired.status, "REVISION_REQUIRED");
    assert.equal(repaired.version, 2);
    const passed = await h.post(`/puzzles/${puzzle.id}/auto-check`);
    assert.equal(passed.puzzle.status, "HUMAN_REVIEW");
    assert.deepEqual(passed.issues, []);
  });
});

test("human review enforces score ranges, compliance and total thresholds", async () => {
  await harness(new MemoryAdminRepository(), async (h) => {
    const puzzle = await createPuzzle(h);
    await h.post(`/puzzles/${puzzle.id}/auto-check`);
    const invalid = await h.post(`/puzzles/${puzzle.id}/human-review`, { reviewer: "审核员", decision: "PASS", reason: "分数超限", scores: { ...SCORES, logic: 26 }, compliancePassed: true }, 400);
    assert.equal(invalid.error.code, "REVIEW_SCORES_INVALID");
    const revised = await review(h, puzzle.id, { ...SCORES, logic: 10 });
    assert.equal(revised.puzzle.status, "REVISION_REQUIRED");
    assert.equal(revised.passed, false);
    const restarted = await h.post(`/puzzles/${puzzle.id}/auto-check`);
    assert.equal(restarted.puzzle.status, "HUMAN_REVIEW");
    const compliance = await review(h, puzzle.id, SCORES, false);
    assert.equal(compliance.puzzle.status, "REVISION_REQUIRED");
    await h.post(`/puzzles/${puzzle.id}/auto-check`);
    const rejected = await review(h, puzzle.id, SCORES, true, "REJECT");
    assert.equal(rejected.puzzle.status, "REVISION_REQUIRED");
    assert.equal((await h.get(`/puzzles/${puzzle.id}`)).record.review.decision, "REJECT");
  });
});

test("real rule playtest persists transcript and metrics and gates approval", async () => {
  await harness(new MemoryAdminRepository(), async (h) => {
    const puzzle = await createPuzzle(h);
    await h.post(`/puzzles/${puzzle.id}/auto-check`);
    await review(h, puzzle.id);
    assert.equal((await h.get(`/puzzles/${puzzle.id}`)).puzzle.status, "PLAYTEST");
    await h.post(`/puzzles/${puzzle.id}/approve`, { reason: "未试玩" }, 409);
    const bad = await playtest(h, puzzle.id, "完全错误的最终答案", "NO");
    assert.equal(bad.puzzle.status, "PLAYTEST");
    assert.equal(bad.metrics.misjudgments, 1);
    assert.equal(bad.metrics.score < 80, true);
    assert.equal(bad.transcript.length, 1);
    assert.equal(bad.transcript[0].expected, "NO");
    assert.equal(bad.finalAnswer, "完全错误的最终答案");
    assert.equal(bad.revealedHints.length, 1);
    assert.equal(Number.isInteger(bad.metrics.durationSeconds) && bad.metrics.durationSeconds >= 0, true);
    await h.post(`/puzzles/${puzzle.id}/approve`, { reason: "试玩未达标" }, 409);
    const good = await playtest(h, puzzle.id);
    assert.equal(good.metrics.score, 100);
    assert.equal(good.metrics.completionRate, 1);
    assert.equal(good.metrics.misjudgments, 0);
    assert.equal(good.transcript[0].eyeIds.includes("e_identity"), true);
    assert.equal((await h.get(`/puzzles/${puzzle.id}`)).puzzle.status, "PLAYTEST");
    const approved = await h.post(`/puzzles/${puzzle.id}/approve`);
    assert.equal(approved.puzzle.status, "APPROVED");
    const detail = await h.get(`/puzzles/${puzzle.id}`);
    assert.equal(detail.record.playtests.length, 2);
    assert.equal(detail.record.playtestFinalAnswer, samplePuzzle.solution);
    assert.equal(detail.record.playtestHints.length, 1);
    assert.equal(detail.record.playtestVersion, 1);
    assert.equal(detail.record.transitions.at(-1).to, "APPROVED");
  });
});

test("publish, deprecate and rollback use immutable private snapshots and public catalog", async () => {
  const directory = await mkdtemp(join(tmpdir(), "turtle-knowledge-publish-"));
  try {
    const repository = new FileAdminRepository(directory);
    await repository.init();
    await harness(repository, async (h) => {
      const puzzle = await createPuzzle(h);
      await toApproved(h, puzzle.id);
      const published = await h.post(`/puzzles/${puzzle.id}/publish`, { reason: "首次发布" });
      assert.equal(published.puzzle.status, "PUBLISHED");
      const catalog1 = JSON.parse(await readFile(join(directory, "published-puzzles.json"), "utf8"));
      assert.equal(catalog1.puzzles[0].version, 1);
      assert.equal(catalog1.catalogHash, publishedCatalogHash(catalog1));
      const private1 = JSON.parse(await readFile(join(directory, "private-puzzles.json"), "utf8"));
      assert.equal(private1.puzzles.length, 1);
      const hash1 = snapshotHash(private1.puzzles[0]);
      await h.post(`/puzzles/${puzzle.id}/deprecate`, { reason: "准备第二版" });
      assert.deepEqual(JSON.parse(await readFile(join(directory, "published-puzzles.json"), "utf8")).puzzles, []);
      const draft2 = await h.put(`/puzzles/${puzzle.id}`, { puzzle: { ...published.puzzle, title: "第二版标题" }, reason: "创作第二版" });
      assert.equal(draft2.status, "DRAFT");
      assert.equal(draft2.version, 2);
      await toApproved(h, puzzle.id);
      await h.post(`/puzzles/${puzzle.id}/publish`, { reason: "发布第二版" });
      assert.equal(JSON.parse(await readFile(join(directory, "published-puzzles.json"), "utf8")).puzzles[0].version, 2);
      await h.post(`/puzzles/${puzzle.id}/deprecate`, { reason: "回滚到稳定版" });
      const private2 = JSON.parse(await readFile(join(directory, "private-puzzles.json"), "utf8"));
      assert.equal(private2.puzzles.length, 2);
      assert.equal(snapshotHash(private2.puzzles.find((item: PuzzlePackage) => item.version === 1)), hash1);
      await h.post(`/puzzles/${puzzle.id}/rollback`, { reason: "恢复首版", targetVersion: 99 }, 400);
      const rolledBack = await h.post(`/puzzles/${puzzle.id}/rollback`, { reason: "恢复首版", targetVersion: 1 });
      assert.equal(rolledBack.puzzle.status, "ROLLED_BACK");
      assert.equal(rolledBack.restoredVersion, 1);
      const catalog3 = JSON.parse(await readFile(join(directory, "published-puzzles.json"), "utf8"));
      assert.equal(catalog3.puzzles[0].version, 1);
      assert.equal(catalog3.puzzles[0].title, puzzle.title);
      assert.equal(catalog3.catalogHash, publishedCatalogHash(catalog3));
      assert.equal(catalog3.catalogVersion, (await h.get("/overview")).catalogVersion);
      assert.notEqual(catalog3.catalogHash, catalog1.catalogHash);
      const detail = await h.get(`/puzzles/${puzzle.id}`);
      assert.equal(detail.record.activePublishedVersion, 1);
      assert.equal(detail.record.publishedVersions[0].deprecatedAt !== undefined, true);
      assert.equal(detail.record.transitions.at(-1).auditEventId, (await h.get("/audit"))[0].id);
      assert.deepEqual(detail.record.transitions.at(-1).reason, "恢复首版");
    });
    const restarted = new FileAdminRepository(directory);
    await restarted.init();
    assert.equal((await restarted.getOverview()).publishedCount, 1);
    assert.equal((await restarted.getPrivatePuzzles()).length, 2);
    const knowledge = JSON.parse(await readFile(join(directory, "knowledge.json"), "utf8")) as StoredKnowledgeBaseDocument;
    assert.equal(knowledge.schemaVersion, 1);
    assert.equal(knowledge.puzzles[0]?.status, "ROLLED_BACK");
    const audit = (await readFile(join(directory, "audit.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(audit.every((entry) => typeof entry.reason === "string"));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("unpublished ideas and drafts never enter public or private stores", async () => {
  const directory = await mkdtemp(join(tmpdir(), "turtle-knowledge-isolation-"));
  try {
    const repository = new FileAdminRepository(directory);
    await repository.init();
    await harness(repository, async (h) => {
      await createPuzzle(h);
      const idea = await h.post("/ideas", { ...ideaInput(), reason: "未发布灵感" }, 201);
      const initialHash = (await h.get("/overview")).catalogHash;
      await h.post(`/puzzles/${(await h.get("/puzzles"))[0].id}/auto-check`);
      assert.equal((await h.get("/overview")).catalogHash, initialHash);
      const publicText = await readFile(join(directory, "published-puzzles.json"), "utf8");
      const privateText = await readFile(join(directory, "private-puzzles.json"), "utf8");
      assert.equal(publicText.includes(idea.id), false);
      assert.equal(privateText.includes(idea.id), false);
      assert.equal(publicText.includes("solution"), false);
      assert.equal(publicText.includes("factGraph"), false);
      assert.deepEqual(JSON.parse(privateText).puzzles, []);
      assert.deepEqual(JSON.parse(publicText).puzzles, []);
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("publish revalidates review, playtest and automatic checks for the current version", async () => {
  await harness(new MemoryAdminRepository(), async (h) => {
    const puzzle = await createPuzzle(h);
    await h.post(`/puzzles/${puzzle.id}/publish`, { reason: "跳过审核" }, 409);
    await toApproved(h, puzzle.id);
    const approved = (await h.get(`/puzzles/${puzzle.id}`)).puzzle;
    const hacked = structuredClone(approved);
    hacked.status = "DRAFT";
    await h.put(`/puzzles/${puzzle.id}`, { puzzle: hacked, reason: "尝试修改已审核版本" }, 409);
    assert.equal((await h.get(`/puzzles/${puzzle.id}`)).puzzle.version, 1);
    const published = await h.post(`/puzzles/${puzzle.id}/publish`, { reason: "发布当前版本" });
    assert.equal(published.puzzle.status, "PUBLISHED");
    const detail = await h.get(`/puzzles/${puzzle.id}`);
    assert.equal(detail.record.autoChecks.at(-1).version, 1);
    assert.equal(detail.record.reviewVersion, 1);
    assert.equal(detail.record.playtestVersion, 1);
  });
});

test("content edits invalidate review, playtest and approval evidence for the new version", async () => {
  await harness(new MemoryAdminRepository(), async (h) => {
    const puzzle = await createPuzzle(h);
    await toApproved(h, puzzle.id);
    const approved = (await h.get(`/puzzles/${puzzle.id}`)).puzzle as PuzzlePackage;
    const stale = await h.get(`/puzzles/${puzzle.id}`);
    assert.equal(stale.record.reviewVersion, 1);
    assert.equal(stale.record.playtestVersion, 1);
    assert.equal(stale.record.approval?.version, 1);
    await review(h, puzzle.id, SCORES, true, "REVISE");
    const revised = structuredClone(approved);
    revised.title = "内容修订后的新版本";
    const saved = await h.put(`/puzzles/${puzzle.id}`, { puzzle: revised, reason: "修订内容后重新审核" });
    assert.equal(saved.version, 2);
    const detail = await h.get(`/puzzles/${puzzle.id}`);
    assert.equal(detail.record.review, undefined);
    assert.equal(detail.record.playtest, undefined);
    assert.equal(detail.record.approval, undefined);
    assert.equal(detail.record.reviewContentHash, undefined);
    assert.equal(detail.record.playtestContentHash, undefined);
    assert.equal(detail.record.autoChecks.at(-1).version, 1);
    await h.post(`/puzzles/${puzzle.id}/publish`, { reason: "尝试复用旧审核结论" }, 409);
    await h.post(`/puzzles/${puzzle.id}/auto-check`);
    await review(h, puzzle.id);
    await playtest(h, puzzle.id);
    await h.post(`/puzzles/${puzzle.id}/approve`);
    const published = await h.post(`/puzzles/${puzzle.id}/publish`, { reason: "用新版本证据发布" });
    assert.equal(published.puzzle.version, 2);
    const final = await h.get(`/puzzles/${puzzle.id}`);
    assert.equal(final.record.reviewVersion, 2);
    assert.equal(final.record.playtestVersion, 2);
    assert.equal(final.record.approval?.version, 2);
  });
});

test("duplicate publish, deprecate and rollback commands never duplicate catalog entries", async () => {
  await harness(new MemoryAdminRepository(), async (h) => {
    const puzzle = await createPuzzle(h);
    await toApproved(h, puzzle.id);
    await h.post(`/puzzles/${puzzle.id}/publish`, { reason: "首次发布" });
    await h.post(`/puzzles/${puzzle.id}/publish`, { reason: "重复发布" }, 409);
    const catalog = await h.get("/overview");
    assert.equal(catalog.publishedCount, 1);
    await h.post(`/puzzles/${puzzle.id}/deprecate`, { reason: "下架" });
    await h.post(`/puzzles/${puzzle.id}/deprecate`, { reason: "重复下架" }, 409);
    const rolled = await h.post(`/puzzles/${puzzle.id}/rollback`, { reason: "回滚", targetVersion: 1 });
    assert.equal(rolled.restoredVersion, 1);
    await h.post(`/puzzles/${puzzle.id}/rollback`, { reason: "重复回滚", targetVersion: 1 }, 409);
    const detail = await h.get(`/puzzles/${puzzle.id}`);
    assert.equal(detail.record.publishedVersions.length, 1);
    assert.equal(detail.record.transitions.at(-1).to, "ROLLED_BACK");
  });
});

test("atomic group restores exact bytes when a later rename fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "turtle-atomic-group-"));
  try {
    const target = join(directory, "a.json");
    const blocked = join(directory, "blocked");
    await mkdir(blocked);
    await writeFile(target, "{\n  \"original\": true\n}\n", "utf8");
    await assert.rejects(atomicWriteGroup([
      { path: target, content: "{\"replacement\":true}\n" },
      { path: blocked, content: "should-not-replace-directory\n" },
    ]));
    assert.equal(await readFile(target, "utf8"), "{\n  \"original\": true\n}\n");
    assert.deepEqual(await readdir(directory), ["a.json", "blocked"]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("storage config resolves all three paths and catalog version together", () => {
  const cwd = process.cwd();
  const config = loadAdminConfig({
    ADMIN_SESSION_SECRET: SECRET, ADMIN_ACTION_CONFIRMATION: CONFIRMATION, ADMIN_EMAIL: "admin@example.test", ADMIN_PASSWORD_HASH: PASSWORD_HASH,
    PUZZLE_PUBLISHED_CATALOG_PATH: "./temp/public/catalog.json", PUZZLE_PRIVATE_STORE_PATH: "./temp/private/snapshots.json", PLAYER_STORE_PATH: "./temp/player", CATALOG_VERSION: "2026-11-30T00:00:00.000Z",
  }, cwd);
  assert.equal(config.publishedCatalogPath, join(cwd, "temp/public/catalog.json"));
  assert.equal(config.privateStorePath, join(cwd, "temp/private/snapshots.json"));
  assert.equal(config.playerStorePath, join(cwd, "temp/player"));
  assert.equal(config.playerUsersFile, join(cwd, "temp/player/players.json"));
  assert.equal(config.catalogVersion, "2026-11-30T00:00:00.000Z");
  assert.throws(() => loadAdminConfig({
    ADMIN_SESSION_SECRET: SECRET, ADMIN_ACTION_CONFIRMATION: CONFIRMATION, ADMIN_EMAIL: "admin@example.test", ADMIN_PASSWORD_HASH: PASSWORD_HASH,
    PUZZLE_PUBLISHED_CATALOG_PATH: "./same.json", PUZZLE_PRIVATE_STORE_PATH: "./same.json",
  }, cwd), /must be different files/);
});

test("failed knowledge commits roll back memory and all file artifacts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "turtle-knowledge-rollback-"));
  try {
    class FailingRepository extends FileAdminRepository {
      fail = true;
      protected override async persistState(document: StoredKnowledgeBaseDocument, privatePuzzles: PuzzlePackage[], catalog: PublishedPuzzleCatalog, audit?: any): Promise<void> {
        if (this.fail) { this.fail = false; throw new Error("simulated disk failure"); }
        return super.persistState(document, privatePuzzles, catalog, audit);
      }
    }
    const repository = new FailingRepository(directory);
    repository.fail = false;
    await repository.init();
    repository.fail = true;
    const beforeKnowledge = await readFile(join(directory, "knowledge.json"), "utf8");
    const beforeCatalog = await readFile(join(directory, "published-puzzles.json"), "utf8");
    const puzzle = validPuzzle();
    await assert.rejects(repository.commitKnowledge((document) => {
      document.puzzles.push(puzzle);
      return { value: puzzle, audit: { id: randomUUID(), actor: { id: "test", email: "test@example.test" }, at: new Date().toISOString(), object: { type: "puzzle", id: puzzle.id, version: 1 }, action: "CREATE_DRAFT", reason: "失败回滚", traceId: "test" } };
    }), /simulated disk failure/);
    assert.deepEqual(await repository.listPuzzles(), []);
    assert.equal(await readFile(join(directory, "knowledge.json"), "utf8"), beforeKnowledge);
    assert.equal(await readFile(join(directory, "published-puzzles.json"), "utf8"), beforeCatalog);
    assert.deepEqual(await repository.listAudit(), []);
    await writeFile(join(directory, "private-puzzles.json"), "not-json");
    const restarted = new FileAdminRepository(directory);
    await assert.rejects(restarted.init());
  } finally { await rm(directory, { recursive: true, force: true }); }
});
