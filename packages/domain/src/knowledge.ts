import { createHash, randomUUID } from "node:crypto";
import { DomainError } from "./errors.ts";
import { FactGraphIndex } from "./fact-graph.ts";
import type { CommandResult, GameCommand, PublicGameState } from "./game.ts";
import { LocalPolicyHost } from "./host-strategy.ts";
import { PolicyQuestionValidator } from "./host-strategy.ts";
import { MemoryCommandRepository, MemoryGameRepository } from "./repositories.ts";
import { RuleKernel } from "./rule-kernel.ts";
import { validatePuzzle } from "./puzzle-schema.ts";
import type { AnswerOutcome, JudgeOutcome, PuzzlePackage, PuzzleStatus, ValidationIssue } from "./types.ts";

export type IdeaStatus = "IDEA" | "APPROVED" | "REJECTED";
export type ReviewDecision = "PASS" | "REVISE" | "REJECT";

export interface TopicIdea {
  id: string;
  title: string;
  hook: string;
  targetEmotion: string;
  difficulty: PuzzlePackage["metadata"]["difficulty"];
  taste: PuzzlePackage["metadata"]["taste"];
  ageRating: PuzzlePackage["metadata"]["ageRating"];
  sourceType: PuzzlePackage["rights"]["sourceType"];
  proof: string;
  authorNote: string;
  authorLabel: string;
  status: IdeaStatus;
  decisionReason?: string;
  puzzleId?: string;
  /** Set when an invited reviewer authored the idea; used to forbid self-review. */
  authorReviewerId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReviewScores {
  logic: number;
  deducibility: number;
  twist: number;
  answerStability: number;
  narrative: number;
  compliance: number;
  replayability: number;
}

export interface HumanReview {
  reviewer: string;
  decidedAt: string;
  decision: ReviewDecision;
  reason: string;
  scores: ReviewScores;
  compliancePassed: boolean;
}

export interface PlaytestMetrics {
  playtester: string;
  startedAt: string;
  completedAt: string;
  durationSeconds: number;
  completionRate: number;
  averageQuestions: number;
  misjudgments: number;
  score: number;
  feedback: string;
}

export interface StateTransitionEvent {
  id: string;
  puzzleId: string;
  version: number;
  from: PuzzleStatus;
  to: PuzzleStatus;
  actor: string;
  at: string;
  reason: string;
  auditEventId: string;
}

export interface PublishedVersion {
  puzzleId: string;
  version: number;
  publishedAt: string;
  snapshotHash: string;
  deprecatedAt?: string;
}

export interface KnowledgeRecord {
  ideaId?: string;
  transitions: StateTransitionEvent[];
  review?: HumanReview;
  playtest?: PlaytestMetrics;
  publishedVersions: PublishedVersion[];
  activePublishedVersion?: number;
}

export interface KnowledgeBaseDocument {
  schemaVersion: 1;
  ideas: TopicIdea[];
  puzzles: PuzzlePackage[];
  records: Record<string, KnowledgeRecord>;
}

export const REVIEW_MAXIMUMS: Readonly<Record<keyof ReviewScores, number>> = {
  logic: 25, deducibility: 20, twist: 15, answerStability: 15, narrative: 10, compliance: 10, replayability: 5,
};

export function emptyKnowledgeBase(): KnowledgeBaseDocument {
  return { schemaVersion: 1, ideas: [], puzzles: [], records: {} };
}

export function reviewTotal(scores: ReviewScores): number {
  return Object.values(scores).reduce((total, value) => total + value, 0);
}

export function reviewPasses(review: HumanReview): boolean {
  return review.decision === "PASS" && review.compliancePassed && review.scores.compliance >= 8 && reviewTotal(review.scores) >= 80
    && Object.entries(review.scores).every(([key, value]) => Number.isInteger(value) && value >= 0 && value <= (REVIEW_MAXIMUMS[key as keyof ReviewScores] ?? 0));
}

const allowedTransitions: Readonly<Record<PuzzleStatus, readonly PuzzleStatus[]>> = {
  IDEA: ["DRAFT"],
  DRAFT: ["AUTO_CHECKING"],
  AUTO_CHECKING: ["REVISION_REQUIRED", "HUMAN_REVIEW"],
  REVISION_REQUIRED: ["DRAFT", "AUTO_CHECKING"],
  HUMAN_REVIEW: ["REVISION_REQUIRED", "PLAYTEST"],
  PLAYTEST: ["REVISION_REQUIRED", "APPROVED"],
  APPROVED: ["HUMAN_REVIEW", "REVISION_REQUIRED", "PUBLISHED"],
  PUBLISHED: ["DEPRECATED"],
  DEPRECATED: ["ROLLED_BACK", "DRAFT"],
  ROLLED_BACK: ["DRAFT"],
};

export function canTransition(from: PuzzleStatus, to: PuzzleStatus): boolean {
  return allowedTransitions[from].includes(to);
}

export function validateReviewScores(input: unknown): { ok: true; value: ReviewScores } | { ok: false; issues: ValidationIssue[] } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { ok: false, issues: [{ path: "scores", code: "TYPE", message: "scores must be an object" }] };
  const value = input as Record<string, unknown>;
  const issues: ValidationIssue[] = [];
  for (const [key, maximum] of Object.entries(REVIEW_MAXIMUMS)) {
    const score = value[key];
    if (!Number.isInteger(score) || (score as number) < 0 || (score as number) > maximum) issues.push({ path: `scores.${key}`, code: "RANGE", message: `${key} must be an integer from 0 to ${maximum}` });
  }
  return issues.length ? { ok: false, issues } : { ok: true, value: value as unknown as ReviewScores };
}

export async function autoCheckPuzzle(puzzle: PuzzlePackage): Promise<ValidationIssue[]> {
  const result = validatePuzzle(puzzle, { profile: "publish" });
  const issues = [...result.issues];
  if (!puzzle.narrative) issues.push({ path: "narrative", code: "REQUIRED", message: "完整汤稿必须录入角色、地点、物件、时间线和因果链" });
  else {
    const graph = new FactGraphIndex(puzzle.factGraph);
    if (!graph.path(puzzle.narrative.causality.rootCauseFactId, puzzle.narrative.causality.surfaceFactId)) {
      issues.push({ path: "narrative.causality", code: "CAUSAL_CHAIN_BROKEN", message: "因果图无法从根因回溯到汤面异常" });
    }
  }
  for (const eye of puzzle.eyes.filter((candidate) => candidate.required)) {
    if (!puzzle.questionPolicies.some((policy) => policy.standard && policy.eyeIds.includes(eye.id))) {
      issues.push({ path: `eyes.${eye.id}`, code: "NO_VERIFIABLE_PATH", message: "必需汤眼没有可验证的标准问题路径" });
    }
    for (const factId of eye.factIds) {
      const connected = puzzle.factGraph.edges.some((edge) => edge.from === factId || edge.to === factId);
      if (!connected) issues.push({ path: `factGraph.${factId}`, code: "ISOLATED_KEY_FACT", message: "关键事实节点在因果图中孤立" });
    }
  }
  const categories = new Set(puzzle.testCases.map((test) => test.category));
  for (const category of ["synonym", "negation", "wrong_answer", "ambiguous", "compound", "irrelevant"] as const) {
    if (!categories.has(category)) issues.push({ path: "testCases", code: "TEST_COVERAGE", message: `缺少${category}类标准测试` });
  }
  const host = new LocalPolicyHost(puzzle);
  for (const policy of puzzle.questionPolicies.filter((candidate) => candidate.standard)) {
    for (const question of policy.examples) {
      const answer = await host.answerQuestion({ gameId: "auto-check", questionId: randomUUID(), question, puzzle, previousAnswers: [] });
      if (answer.outcome !== policy.expectedAnswer) issues.push({ path: `questionPolicies.${policy.id}`, code: "STRATEGY_CONTRADICTION", message: `“${question}”实际判定为${answer.outcome}，声明为${policy.expectedAnswer}` });
    }
  }
  return issues;
}

export interface PlaytestTranscriptItem {
  question: string;
  expected?: JudgeOutcome;
  outcome: JudgeOutcome;
  eyeIds: string[];
}

export interface RulePlaytestResult {
  state: PublicGameState;
  transcript: PlaytestTranscriptItem[];
  finalAnswer: string;
  revealedHints: string[];
  metrics: PlaytestMetrics;
}

export async function runRulePlaytest(input: {
  puzzle: PuzzlePackage;
  questions: readonly string[];
  expectedOutcomes?: readonly JudgeOutcome[];
  finalAnswer: string;
  playtester: string;
  feedback: string;
  requestHints?: number;
  startedAt?: string;
  now?: string;
}): Promise<RulePlaytestResult> {
  const validation = validatePuzzle(input.puzzle, { profile: "publish" });
  if (!validation.ok) throw new Error(`试玩题目未通过发布校验：${validation.issues[0]?.message ?? "未知错误"}`);
  const now = input.now ?? new Date().toISOString();
  const startedAt = input.startedAt ?? now;
  const wallStartedAt = Date.now();
  const games = new MemoryGameRepository();
  const commands = new MemoryCommandRepository();
  const kernel = new RuleKernel(new Map([[`${input.puzzle.id}:${input.puzzle.version}`, input.puzzle]]), new LocalPolicyHost(input.puzzle), games, commands, { questionValidator: new PolicyQuestionValidator() });
  const gameId = randomUUID();
  await kernel.createGame({ gameId, ownerId: "playtester", puzzle: input.puzzle, playMode: "SOLO", hostKind: "AI", hostPlayerId: "playtester", hostDisplayName: input.playtester, now });
  const transcript: PlaytestTranscriptItem[] = [];
  let misjudgments = 0;
  let expectedVersion = 0;
  for (const [index, question] of input.questions.entries()) {
    const command: GameCommand = { commandId: randomUUID(), gameId, actorId: "playtester", expectedVersion, createdAt: now, type: "SUBMIT_QUESTION", question };
    let result: CommandResult;
    try {
      result = await kernel.execute(command, { role: "PLAYER", now });
      expectedVersion = result.state.version;
    } catch (error) {
      if (error instanceof DomainError && error.code === "QUESTION_REJECTED") {
        transcript.push({ question, ...(input.expectedOutcomes?.[index] ? { expected: input.expectedOutcomes[index] } : {}), outcome: "REPHRASE", eyeIds: [] });
        if (input.expectedOutcomes?.[index] && input.expectedOutcomes[index] !== "REPHRASE") misjudgments += 1;
        continue;
      }
      throw error;
    }
    const answer = result.state.answers.at(-1);
    const outcome: JudgeOutcome = answer?.outcome === "PARTIAL" ? "REPHRASE" : answer?.outcome ?? "REPHRASE";
    transcript.push({ question, ...(input.expectedOutcomes?.[index] ? { expected: input.expectedOutcomes[index] } : {}), outcome, eyeIds: answer?.eyeIds ?? [] });
    if (input.expectedOutcomes?.[index] && input.expectedOutcomes[index] !== outcome) misjudgments += 1;
  }
  for (let index = 0; index < (input.requestHints ?? 0); index += 1) {
    const hintResult = await kernel.execute({ commandId: randomUUID(), gameId, actorId: "playtester", expectedVersion, createdAt: now, type: "REQUEST_HINT" }, { role: "PLAYER", now });
    expectedVersion = hintResult.state.version;
  }
  const finalCommand: GameCommand = { commandId: randomUUID(), gameId, actorId: "playtester", expectedVersion, createdAt: now, type: "SUBMIT_FINAL_ANSWER", answer: input.finalAnswer };  const finalResult = await kernel.execute(finalCommand, { role: "PLAYER", now });
  const revealed = finalResult.state.status === "REVEAL" || finalResult.state.status === "REVIEW"
    ? finalResult
    : await kernel.execute({ commandId: randomUUID(), gameId, actorId: "playtester", expectedVersion: finalResult.state.version, createdAt: now, type: "REVEAL_SOLUTION" }, { role: "PLAYER", now });
  const completed = revealed.state.status === "REVIEW" || revealed.state.status === "REVEAL";
  const checked = transcript.filter((item) => item.expected !== undefined).length;
  const score = Math.max(0, Math.round(100 - (checked ? misjudgments / checked * 100 : 0) - (completed ? 0 : 40)));
  return {
    state: revealed.state,
    transcript,
    finalAnswer: input.finalAnswer,
    revealedHints: revealed.state.revealedHints.map((hint) => hint.text),
    metrics: {
      playtester: input.playtester,
      startedAt,
      completedAt: now,
      durationSeconds: Math.max(0, Math.round((Date.now() - wallStartedAt) / 1000)),
      completionRate: completed ? 1 : 0,
      averageQuestions: transcript.length,
      misjudgments,
      score,
      feedback: input.feedback,
    },
  };
}

export function snapshotHash(puzzle: PuzzlePackage): string {
  return createHash("sha256").update(stableStringify(puzzle)).digest("hex");
}

/** Hash of workflow-invariant content only: status/updatedAt change on transitions. */
export function evidenceHash(puzzle: PuzzlePackage): string {
  const { status: _status, updatedAt: _updatedAt, ...content } = puzzle;
  return createHash("sha256").update(stableStringify(content)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (typeof value === "object" && value !== null) return `{${Object.entries(value).filter(([, item]) => item !== undefined).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
  return JSON.stringify(value);
}
