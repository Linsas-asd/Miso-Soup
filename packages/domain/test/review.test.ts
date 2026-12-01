import assert from "node:assert/strict";
import test from "node:test";
import { samplePuzzle } from "../src/sample-puzzle.ts";
import { evidenceHash } from "../src/knowledge.ts";
import {
  assertAssignmentDecidable,
  assignmentFreshness,
  buildAssistPayload,
  buildHumanReview,
  canChangeReviewerStatus,
  decisionToPuzzleStatus,
  hashAssistPayload,
  normalizeRemoteSuggestions,
  reviewerCanSignIn,
  runLocalAssistChecks,
} from "../src/review.ts";
import type { ReviewAssignment } from "../../reviewer-contracts/src/index.ts";
import type { PuzzlePackage } from "../src/types.ts";

const NOW = "2026-12-01T09:00:00.000Z";
const passingScores = { logic: 22, deducibility: 18, twist: 13, answerStability: 13, narrative: 9, compliance: 10, replayability: 5 };

/** The built-in sample is published; review only happens before publication. */
const reviewable: PuzzlePackage = { ...samplePuzzle, status: "HUMAN_REVIEW" };

function assignmentFor(puzzle: PuzzlePackage = reviewable, overrides: Partial<ReviewAssignment> = {}): ReviewAssignment {
  return {
    id: "asg_test",
    reviewerId: "rvw_1",
    puzzleId: puzzle.id,
    puzzleVersion: puzzle.version,
    contentHash: evidenceHash(puzzle),
    status: "ASSIGNED",
    assignedBy: "admin@example.test",
    assignedAt: NOW,
    transfers: [],
    note: "",
    version: 1,
    ...overrides,
  };
}

test("reviewer status transitions never skip activation or resurrect a revoked reviewer", () => {
  assert.equal(canChangeReviewerStatus("INVITED", "AUTHORIZED"), true);
  assert.equal(canChangeReviewerStatus("INVITED", "PAUSED"), false);
  assert.equal(canChangeReviewerStatus("AUTHORIZED", "PAUSED"), true);
  assert.equal(canChangeReviewerStatus("PAUSED", "AUTHORIZED"), true);
  assert.equal(canChangeReviewerStatus("REVOKED", "AUTHORIZED"), false);
  assert.equal(reviewerCanSignIn("INVITED"), false);
  assert.equal(reviewerCanSignIn("AUTHORIZED"), true);
  assert.equal(reviewerCanSignIn("PAUSED"), false);
});

test("assignment goes stale as soon as the puzzle version or content hash changes", () => {
  const assignment = assignmentFor();
  assert.deepEqual(assignmentFreshness(assignment, samplePuzzle), { stale: false });
  assert.deepEqual(assignmentFreshness(assignment, { ...samplePuzzle, version: samplePuzzle.version + 1 }), { stale: true, reason: "VERSION_CHANGED" });
  assert.deepEqual(assignmentFreshness(assignment, { ...samplePuzzle, solution: `${samplePuzzle.solution}（改）` }), { stale: true, reason: "CONTENT_CHANGED" });
  assert.deepEqual(assignmentFreshness(assignment, undefined), { stale: true, reason: "PUZZLE_MISSING" });
});

test("stale assignments and self-authored puzzles cannot be decided", () => {
  const stale = assignmentFor(reviewable, { puzzleVersion: reviewable.version + 1 });
  assert.throws(() => assertAssignmentDecidable(stale, reviewable, "rvw_1", "审查员甲"), (error: unknown) => (error as { code?: string }).code === "ASSIGNMENT_STALE");

  const selfAssigned = assignmentFor(reviewable, { authorReviewerId: "rvw_1" });
  assert.throws(() => assertAssignmentDecidable(selfAssigned, reviewable, "rvw_1", "审查员甲"), (error: unknown) => (error as { code?: string }).code === "SELF_REVIEW_FORBIDDEN");

  const otherReviewer = assignmentFor(reviewable);
  assert.throws(() => assertAssignmentDecidable(otherReviewer, reviewable, "rvw_2", "审查员乙"), (error: unknown) => (error as { code?: string }).code === "ASSIGNMENT_NOT_OWNED");

  assert.doesNotThrow(() => assertAssignmentDecidable(otherReviewer, reviewable, "rvw_1", "审查员甲"));
});

test("wrong lifecycle states are rejected before any conclusion is written", () => {
  const assignment = assignmentFor(samplePuzzle);
  assert.equal(assignmentFreshness(assignment, samplePuzzle).stale, false);
  assert.throws(() => assertAssignmentDecidable(assignment, samplePuzzle, "rvw_1", "审查员甲"), (error: unknown) => (error as { code?: string }).code === "PUZZLE_NOT_REVIEWABLE");
  const closed = assignmentFor(reviewable, { status: "PASS" });
  assert.throws(() => assertAssignmentDecidable(closed, reviewable, "rvw_1", "审查员甲"), (error: unknown) => (error as { code?: string }).code === "ASSIGNMENT_CLOSED");
});

test("review opinion must be substantive and scores must respect the rubric", () => {
  assert.throws(() => buildHumanReview({ reviewer: "甲", decision: "PASS", reason: "可以", scores: passingScores, compliancePassed: true, now: NOW }), (error: unknown) => (error as { code?: string }).code === "OPINION_TOO_SHORT");
  assert.throws(() => buildHumanReview({ reviewer: "甲", decision: "PASS", reason: "逻辑完整可以试玩", scores: { ...passingScores, logic: 99 }, compliancePassed: true, now: NOW }), (error: unknown) => (error as { code?: string }).code === "REVIEW_SCORES_INVALID");
  assert.throws(() => buildHumanReview({ reviewer: "甲", decision: "PASS", reason: "逻辑完整可以试玩", scores: passingScores, compliancePassed: "yes", now: NOW }), (error: unknown) => (error as { code?: string }).code === "COMPLIANCE_INVALID");
});

test("a passing conclusion only opens the playtest gate; anything else returns to revision", () => {
  const review = buildHumanReview({ reviewer: "甲 <a@example.test>", decision: "PASS", reason: "因果链完整，标准问法可复核", scores: passingScores, compliancePassed: true, now: NOW });
  assert.equal(decisionToPuzzleStatus("PASS", review), "PLAYTEST");
  const low = buildHumanReview({ reviewer: "甲", decision: "PASS", reason: "结构尚可但信息量明显不足", scores: { ...passingScores, logic: 10 }, compliancePassed: true, now: NOW });
  assert.equal(decisionToPuzzleStatus("PASS", low), "REVISION_REQUIRED");
  assert.equal(decisionToPuzzleStatus("REVISE", review), "REVISION_REQUIRED");
  assert.equal(decisionToPuzzleStatus("REJECT", review), "REVISION_REQUIRED");
});

test("remote payload carries only permitted fragments", () => {
  const local = buildAssistPayload(samplePuzzle, { checks: ["topic", "consistency"], allowSolution: false, allowRights: false, allowTestCases: false });
  assert.equal("solution" in local.payload, false);
  assert.equal("rights" in local.payload, false);
  assert.equal("testCases" in local.payload, false);
  assert.deepEqual(local.redactedFields.includes("solution"), true);
  const serialized = JSON.stringify(local.payload);
  assert.equal(serialized.includes(samplePuzzle.solution.slice(0, 20)), false, "未允许时不得外发汤底");
  assert.equal(local.payload.facts?.every((fact) => fact.name === undefined), true, "未允许时不得外发事实名称");

  const full = buildAssistPayload(samplePuzzle, { checks: ["consistency"], allowSolution: true, allowRights: true, allowTestCases: true });
  assert.equal(full.payload.solution, samplePuzzle.solution);
  assert.equal(full.fields.includes("solution"), true);
  assert.equal(full.payload.facts?.every((fact) => typeof fact.name === "string"), true);

  assert.equal(hashAssistPayload(local.payload), hashAssistPayload(structuredClone(local.payload)));
});

test("local checks find placeholders, contradictions and coverage gaps with traceable rules", () => {
  const broken = structuredClone(samplePuzzle);
  broken.surface = "待补全：深夜，保安林舟听见办公室传来争执声，门牌是 1304。";
  broken.solution = "待补全";
  broken.testCases = broken.testCases.filter((test) => test.category === "normal");
  const suggestions = runLocalAssistChecks({ puzzle: broken, others: [samplePuzzle], checks: ["topic", "consistency", "testCoverage"] });
  const rules = new Set(suggestions.map((item) => item.basis.rule));
  assert.equal(rules.has("consistency.placeholder"), true);
  assert.equal(rules.has("consistency.number_trace"), true);
  assert.equal(rules.has("topic.placeholder"), true);
  assert.equal(rules.has("testCoverage.missing_category"), true);
  const similar = runLocalAssistChecks({ puzzle: broken, others: [{ ...broken, id: "puz_clone" }], checks: ["similarity"] });
  assert.equal(similar.some((item) => item.basis.rule === "similarity.bigram_jaccard"), true);
  for (const item of suggestions) {
    assert.ok(item.basis.rule.length > 0);
    assert.ok(item.id.startsWith("asg_"));
    assert.ok(["info", "warn", "blocker"].includes(item.severity));
  }
  const clean = runLocalAssistChecks({ puzzle: samplePuzzle, others: [], checks: ["consistency"] });
  assert.equal(clean.some((item) => item.basis.rule === "consistency.placeholder"), false);
});

test("remote suggestions are normalised and malformed items dropped", () => {
  const value = [
    { kind: "consistency", severity: "warn", field: "solution", message: "汤底缺少门锁方向", basis: { rule: "model.direction", evidence: "汤面未解释谁锁门" } },
    { kind: "unknown", severity: "warn", field: "x", message: "y" },
    { kind: "topic", severity: "critical", field: "title", message: "级别非法" },
    { kind: "topic", severity: "info", field: "", message: "缺字段" },
    "not-an-object",
  ];
  const normalized = normalizeRemoteSuggestions(value);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0]?.basis.rule, "model.direction");
});
