import { createHash, randomUUID } from "node:crypto";
import type { PuzzlePackage } from "./types.ts";
import {
  REVIEW_MAXIMUMS,
  evidenceHash,
  reviewPasses,
  validateReviewScores,
  type HumanReview,
  type ReviewScores,
} from "./knowledge.ts";
import {
  ASSIST_CHECKS,
  type AssistCheckId,
  type AssistSuggestion,
  type ReviewAssignment,
  type ReviewerDecision,
  type ReviewerStatus,
} from "../../reviewer-contracts/src/index.ts";
import type { ContentAssistConfigVersion } from "./content-assist.ts";

const ASSIGNMENT_STALE_MISSING = "PUZZLE_MISSING" as const;

/** Reviewer lifecycle: invitation is not authority, and revocation is terminal for the epoch. */
const REVIEWER_TRANSITIONS: Readonly<Record<ReviewerStatus, readonly ReviewerStatus[]>> = {
  INVITED: ["AUTHORIZED", "REVOKED"],
  AUTHORIZED: ["PAUSED", "REVOKED"],
  PAUSED: ["AUTHORIZED", "REVOKED"],
  REVOKED: [],
};

export function canChangeReviewerStatus(from: ReviewerStatus, to: ReviewerStatus): boolean {
  return REVIEWER_TRANSITIONS[from].includes(to);
}

export function reviewerCanSignIn(status: ReviewerStatus): boolean {
  return status === "AUTHORIZED";
}

/** Reviewer authority is only ever granted by an explicit administrator decision. */
export function reviewerHasAuthority(status: ReviewerStatus): boolean {
  return status === "AUTHORIZED";
}

export interface AssignmentFreshness {
  stale: boolean;
  reason?: "VERSION_CHANGED" | "CONTENT_CHANGED" | "PUZZLE_MISSING";
}

export function assignmentFreshness(assignment: ReviewAssignment, puzzle: PuzzlePackage | undefined): AssignmentFreshness {
  if (!puzzle) return { stale: true, reason: ASSIGNMENT_STALE_MISSING };
  if (puzzle.version !== assignment.puzzleVersion) return { stale: true, reason: "VERSION_CHANGED" };
  if (evidenceHash(puzzle) !== assignment.contentHash) return { stale: true, reason: "CONTENT_CHANGED" };
  return { stale: false };
}

export class ReviewRuleError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "ReviewRuleError";
    this.code = code;
    this.details = details;
  }
}

/**
 * Self-review is forbidden in both directions: a reviewer may not be assigned
 * their own idea, and an assignment that names the reviewer as author can never
 * be decided.
 */
export function assertNotSelfReview(assignment: Pick<ReviewAssignment, "authorReviewerId" | "authorLabel">, reviewerId: string, reviewerLabel: string): void {
  if (assignment.authorReviewerId && assignment.authorReviewerId === reviewerId) {
    throw new ReviewRuleError("SELF_REVIEW_FORBIDDEN", "You cannot review a puzzle you authored");
  }
  if (assignment.authorLabel && assignment.authorLabel.trim() && reviewerLabel.trim()
    && assignment.authorLabel.trim().toLowerCase() === reviewerLabel.trim().toLowerCase()) {
    throw new ReviewRuleError("SELF_REVIEW_FORBIDDEN", "You cannot review a puzzle you authored");
  }
}

export function assertAssignmentDecidable(
  assignment: ReviewAssignment,
  puzzle: PuzzlePackage | undefined,
  reviewerId: string,
  reviewerLabel: string,
): void {
  if (assignment.reviewerId !== reviewerId) throw new ReviewRuleError("ASSIGNMENT_NOT_OWNED", "This assignment belongs to another reviewer");
  if (assignment.status !== "ASSIGNED") throw new ReviewRuleError("ASSIGNMENT_CLOSED", `Assignment is already ${assignment.status}`);
  assertNotSelfReview(assignment, reviewerId, reviewerLabel);
  const freshness = assignmentFreshness(assignment, puzzle);
  if (freshness.stale) {
    throw new ReviewRuleError("ASSIGNMENT_STALE", "The assigned version is no longer current; review the reassigned version instead", { ...freshness });
  }
  if (!puzzle || !["HUMAN_REVIEW", "PLAYTEST", "APPROVED"].includes(puzzle.status)) {
    throw new ReviewRuleError("PUZZLE_NOT_REVIEWABLE", `Puzzle is in ${puzzle?.status ?? "unknown"} state and cannot accept a review conclusion`);
  }
  if (puzzle.version !== assignment.puzzleVersion) {
    throw new ReviewRuleError("VERSION_MISMATCH", "The conclusion must bind to the assigned version");
  }
}

export function decisionToAssignmentStatus(decision: ReviewerDecision): ReviewAssignment["status"] {
  if (decision === "PASS") return "PASS";
  if (decision === "REVISE") return "REVISE";
  return "REJECT";
}

/** Review conclusions never publish by themselves; they only open or close the human-review gate. */
export function decisionToPuzzleStatus(decision: ReviewerDecision, review: HumanReview): "PLAYTEST" | "REVISION_REQUIRED" {
  return decision === "PASS" && reviewPasses(review) ? "PLAYTEST" : "REVISION_REQUIRED";
}

export function buildHumanReview(input: {
  reviewer: string;
  decision: ReviewerDecision;
  reason: string;
  scores: unknown;
  compliancePassed: unknown;
  now: string;
}): HumanReview {
  if (input.compliancePassed !== true && input.compliancePassed !== false) {
    throw new ReviewRuleError("COMPLIANCE_INVALID", "compliancePassed must be boolean");
  }
  const scores = validateReviewScores(input.scores);
  if (!scores.ok) throw new ReviewRuleError("REVIEW_SCORES_INVALID", "Review scores are invalid", { issues: scores.issues });
  const opinion = input.reason.trim();
  if (Array.from(opinion).length < 10) throw new ReviewRuleError("OPINION_TOO_SHORT", "Review opinion must contain at least 10 characters");
  return {
    reviewer: input.reviewer,
    decidedAt: input.now,
    decision: input.decision,
    reason: opinion.slice(0, 4000),
    scores: scores.value as ReviewScores,
    compliancePassed: input.compliancePassed,
  };
}

export function reviewScoreMaximums(): Readonly<Record<string, number>> {
  return REVIEW_MAXIMUMS;
}

/* ------------------------------------------------------------------ */
/* Content assist: fragment minimisation and deterministic local checks */
/* ------------------------------------------------------------------ */

export interface AssistPayload {
  puzzleId: string;
  version: number;
  title: string;
  surface: string;
  metadata: { difficulty: string; taste: string; ageRating: string; genres: string[]; estimatedMinutes: number };
  eyes: { id: string; clueText: string; required: boolean; weight: number }[];
  hints: { level: number; text: string }[];
  facts?: { id: string; type: string; name?: string }[];
  solution?: string;
  rights?: { sourceType: string; author: string; proof?: string };
  testCases?: { question: string; expectedOutcome: string; category: string }[];
  checks: AssistCheckId[];
}

export interface AssistPayloadResult {
  payload: AssistPayload;
  fields: string[];
  redactedFields: string[];
  payloadHash: string;
}

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value).filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function hashAssistPayload(payload: unknown): string {
  return createHash("sha256").update(stableStringify(payload)).digest("hex");
}

/**
 * Builds the smallest payload that can support the enabled checks. Anything
 * that is not explicitly permitted by the active configuration stays local.
 */
export function buildAssistPayload(puzzle: PuzzlePackage, config: Pick<ContentAssistConfigVersion, "checks" | "allowSolution" | "allowRights" | "allowTestCases">): AssistPayloadResult {
  const fields = ["title", "surface", "metadata", "eyes", "hints", "factTypes"];
  const redactedFields: string[] = [];
  const payload: AssistPayload = {
    puzzleId: puzzle.id,
    version: puzzle.version,
    title: puzzle.title,
    surface: puzzle.surface,
    metadata: {
      difficulty: puzzle.metadata.difficulty,
      taste: puzzle.metadata.taste,
      ageRating: puzzle.metadata.ageRating,
      genres: [...puzzle.metadata.genres],
      estimatedMinutes: puzzle.metadata.estimatedMinutes,
    },
    eyes: puzzle.eyes.map((eye) => ({ id: eye.id, clueText: eye.clueText, required: eye.required, weight: eye.weight })),
    hints: puzzle.hints.map((hint) => ({ level: hint.level, text: hint.text })),
    facts: puzzle.factGraph.nodes.map((node) => ({ id: node.id, type: node.type })),
    checks: config.checks.filter((check) => ASSIST_CHECKS.includes(check)),
  };
  // Fact names are narrative content: only send them when the full solution is allowed.
  if (config.allowSolution) {
    payload.facts = puzzle.factGraph.nodes.map((node) => ({ id: node.id, type: node.type, name: node.name }));
    payload.solution = puzzle.solution;
    fields.push("solution", "factNames");
  } else redactedFields.push("solution", "factNames");
  if (config.allowRights) {
    payload.rights = { sourceType: puzzle.rights.sourceType, author: puzzle.rights.author, proof: puzzle.rights.proof };
    fields.push("rights");
  } else redactedFields.push("rights");
  if (config.allowTestCases) {
    payload.testCases = puzzle.testCases.map((test) => ({ question: test.question, expectedOutcome: test.expectedOutcome, category: test.category }));
    fields.push("testCases");
  } else redactedFields.push("testCases");
  redactedFields.push("factGraph", "narrative", "answerAnchors", "evidenceFactIds");
  return { payload, fields, redactedFields, payloadHash: hashAssistPayload(payload) };
}

function bigrams(text: string): Set<string> {
  const normalized = text.replace(/[\s，。！？、；：“”‘’（）《》·,\.!\?;:'"()\[\]<>-]/g, "");
  const result = new Set<string>();
  for (let index = 0; index + 1 < normalized.length; index += 1) result.add(normalized.slice(index, index + 2));
  return result;
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const item of left) if (right.has(item)) intersection += 1;
  return intersection / (left.size + right.size - intersection);
}

const TEST_CATEGORIES = ["synonym", "negation", "wrong_answer", "ambiguous", "compound", "irrelevant"] as const;
const PLACEHOLDER = /待补全|TODO|TBD/i;

function suggestion(kind: AssistCheckId, severity: AssistSuggestion["severity"], field: string, message: string, rule: string, evidence: string): AssistSuggestion {
  return { id: `asg_${randomUUID().replaceAll("-", "").slice(0, 12)}`, kind, severity, field, message, basis: { rule, evidence } };
}

/**
 * Deterministic review assistance. It only proposes; it never mutates workflow
 * state, and every item is traceable to a named rule and concrete evidence.
 */
export function runLocalAssistChecks(input: {
  puzzle: PuzzlePackage;
  others?: readonly PuzzlePackage[];
  checks?: readonly AssistCheckId[];
}): AssistSuggestion[] {
  const { puzzle } = input;
  const checks = new Set((input.checks ?? ASSIST_CHECKS).filter((check) => ASSIST_CHECKS.includes(check)));
  const out: AssistSuggestion[] = [];
  const factNames = puzzle.factGraph.nodes.map((node) => node.name).filter((name) => Array.from(name).length >= 2);
  const factIds = new Set(puzzle.factGraph.nodes.map((node) => node.id));

  if (checks.has("topic")) {
    if (Array.from(puzzle.title).length < 4) out.push(suggestion("topic", "info", "title", "题名偏短，玩家难以从目录辨认题材。", "topic.title_length", `title=${puzzle.title}`));
    if (Array.from(puzzle.title).length > 30) out.push(suggestion("topic", "warn", "title", "题名超过 30 字，目录与朗读页会显得拥挤。", "topic.title_length", `length=${Array.from(puzzle.title).length}`));
    if (Array.from(puzzle.surface).length < 20) out.push(suggestion("topic", "warn", "surface", "汤面少于 20 字，通常不足以承载异常与悬念。", "topic.surface_length", `length=${Array.from(puzzle.surface).length}`));
    if (PLACEHOLDER.test(puzzle.surface) || PLACEHOLDER.test(puzzle.title)) out.push(suggestion("topic", "blocker", "surface", "题名或汤面仍含占位文字，不可提交审核。", "topic.placeholder", "matched 待补全"));
    if (!/[？?！!。…]/.test(puzzle.surface)) out.push(suggestion("topic", "info", "surface", "汤面没有句末标点，朗读断句可能不自然。", "topic.punctuation", puzzle.surface.slice(0, 40)));
  }

  if (checks.has("similarity") && input.others?.length) {
    const subject = bigrams(`${puzzle.title}${puzzle.surface}`);
    const scored = input.others
      .filter((other) => other.id !== puzzle.id)
      .map((other) => ({ other, score: jaccard(subject, bigrams(`${other.title}${other.surface}`)) }))
      .sort((left, right) => right.score - left.score);
    const top = scored[0];
    if (top && top.score >= 0.42) out.push(suggestion("similarity", "warn", "surface", `与《${top.other.title}》的题名+汤面相似度 ${(top.score * 100).toFixed(0)}%，建议确认是否撞题。`, "similarity.bigram_jaccard", `${top.other.id}@v${top.other.version} score=${top.score.toFixed(3)}`));
    else if (top && top.score >= 0.28) out.push(suggestion("similarity", "info", "surface", `与《${top.other.title}》存在一定相似度 ${(top.score * 100).toFixed(0)}%，可人工复核。`, "similarity.bigram_jaccard", `${top.other.id}@v${top.other.version} score=${top.score.toFixed(3)}`));
  }

  if (checks.has("consistency")) {
    if (PLACEHOLDER.test(puzzle.solution)) out.push(suggestion("consistency", "blocker", "solution", "汤底仍是占位文字，必须补全后才能送审。", "consistency.placeholder", "matched 待补全"));
    const surfaceNumbers = [...new Set(puzzle.surface.match(/\d+/g) ?? [])];
    for (const number of surfaceNumbers) {
      if (!puzzle.solution.includes(number)) out.push(suggestion("consistency", "warn", "solution", `汤面出现的数字「${number}」没有在汤底中对应，疑似矛盾。`, "consistency.number_trace", `number=${number}`));
    }
    for (const name of factNames) {
      if (!puzzle.solution.includes(name)) out.push(suggestion("consistency", "warn", "solution", `事实节点「${name}」未在汤底文字中出现，汤底可能漏写关键事实。`, "consistency.fact_in_solution", `fact=${name}`));
    }
    if (factNames.length > 0 && !factNames.some((name) => puzzle.surface.includes(name))) {
      out.push(suggestion("consistency", "info", "surface", "汤面没有直接引用任何事实节点名称，检查汤面异常是否与汤底同一事件。", "consistency.shared_anchor", `facts=${factNames.slice(0, 3).join("、")}`));
    }
    for (const eye of puzzle.eyes) {
      for (const factId of eye.factIds) {
        if (!factIds.has(factId)) out.push(suggestion("consistency", "blocker", `eyes.${eye.id}`, `汤眼引用了不存在的事实节点 ${factId}。`, "consistency.eye_fact_missing", `eye=${eye.id} fact=${factId}`));
      }
    }
  }

  if (checks.has("eyeCoverage")) {
    for (const eye of puzzle.eyes.filter((candidate) => candidate.required)) {
      if (!puzzle.questionPolicies.some((policy) => policy.standard && policy.eyeIds.includes(eye.id))) {
        out.push(suggestion("eyeCoverage", "warn", `eyes.${eye.id}`, `必需汤眼「${eye.clueText.slice(0, 16)}」没有标准问题路径，玩家无法稳定验证。`, "eyeCoverage.no_standard_path", `eye=${eye.id}`));
      }
      if (!puzzle.hints.some((hint) => hint.eyeIds.includes(eye.id))) {
        out.push(suggestion("eyeCoverage", "info", `eyes.${eye.id}`, `必需汤眼「${eye.clueText.slice(0, 16)}」没有任何提示指向，卡关风险偏高。`, "eyeCoverage.no_hint", `eye=${eye.id}`));
      }
      if (eye.answerAnchors.length < 2) {
        out.push(suggestion("eyeCoverage", "info", `eyes.${eye.id}`, `汤眼「${eye.clueText.slice(0, 16)}」只有 ${eye.answerAnchors.length} 个答案锚点，同义表达容易漏判。`, "eyeCoverage.anchor_count", `eye=${eye.id} anchors=${eye.answerAnchors.length}`));
      }
    }
    if (puzzle.eyes.length === 0) out.push(suggestion("eyeCoverage", "blocker", "eyes", "没有任何汤眼，无法构成可推理结构。", "eyeCoverage.empty", "eyes=0"));
  }

  if (checks.has("testCoverage")) {
    const categories = new Set(puzzle.testCases.map((test) => test.category));
    for (const category of TEST_CATEGORIES) {
      if (!categories.has(category)) out.push(suggestion("testCoverage", "warn", "testCases", `缺少 ${category} 类标准测试，问法覆盖会有盲区。`, "testCoverage.missing_category", `category=${category}`));
    }
    const seen = new Map<string, number>();
    for (const test of puzzle.testCases) {
      const key = test.question.trim();
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    for (const [question, count] of seen) {
      if (count > 1) out.push(suggestion("testCoverage", "info", "testCases", `标准问题「${question}」重复 ${count} 次。`, "testCoverage.duplicate_question", `question=${question}`));
    }
    for (const test of puzzle.testCases) {
      if (!test.policyId) continue;
      const policy = puzzle.questionPolicies.find((candidate) => candidate.id === test.policyId);
      if (policy && policy.expectedAnswer !== test.expectedOutcome && test.expectedOutcome !== "REPHRASE") {
        out.push(suggestion("testCoverage", "warn", `testCases.${test.id}`, `测试预期 ${test.expectedOutcome} 与策略 ${policy.id} 声明的 ${policy.expectedAnswer} 不一致。`, "testCoverage.expectation_conflict", `test=${test.id}`));
      }
    }
  }

  return out;
}

/** Remote output is untrusted: keep only well-formed suggestions with known checks. */
export function normalizeRemoteSuggestions(value: unknown, maximum = 40): AssistSuggestion[] {
  if (!Array.isArray(value)) return [];
  const out: AssistSuggestion[] = [];
  for (const item of value.slice(0, maximum)) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const kind = record.kind;
    const severity = record.severity;
    if (!ASSIST_CHECKS.includes(kind as AssistCheckId)) continue;
    if (severity !== "info" && severity !== "warn" && severity !== "blocker") continue;
    const message = typeof record.message === "string" ? record.message.trim().slice(0, 400) : "";
    const field = typeof record.field === "string" ? record.field.trim().slice(0, 120) : "";
    if (!message || !field) continue;
    const basis = typeof record.basis === "object" && record.basis !== null ? record.basis as Record<string, unknown> : {};
    out.push({
      id: `asg_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      kind: kind as AssistCheckId,
      severity,
      field,
      message,
      basis: {
        rule: typeof basis.rule === "string" ? basis.rule.slice(0, 120) : "remote.unknown_rule",
        evidence: typeof basis.evidence === "string" ? basis.evidence.slice(0, 300) : "remote",
      },
    });
  }
  return out;
}
