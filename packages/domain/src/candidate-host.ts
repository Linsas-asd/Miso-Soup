import { FactGraphIndex } from "./fact-graph.ts";
import { LocalPolicyHost, PolicyQuestionValidator } from "./host-strategy.ts";
import { normalizeQuestion } from "./puzzle-schema.ts";
import type { AnswerOutcome, PuzzlePackage } from "./types.ts";
import type {
  FinalAnswerInput,
  FinalAnswerScore,
  HostAnswer,
  HostExecution,
  HostQuestionInput,
  HostStrategy,
  QuestionValidator,
} from "./game.ts";

/**
 * A model/provider only ever proposes a candidate interpretation. It never
 * decides the verdict: `verifyCandidateIntent` maps the proposal onto the
 * puzzle's own question policies and fact graph, and the rule kernel records
 * the final outcome.
 */
export interface CandidateIntent {
  intent: string;
  outcome?: AnswerOutcome;
  policyId?: string;
  evidenceFactIds: string[];
  confidence: number;
}

export interface CandidateIntentProvider {
  readonly id: string;
  readonly model: string;
  suggest(input: { question: string; puzzle: PuzzlePackage; timeoutMs: number }): Promise<CandidateIntent | undefined>;
}

export interface CandidateHostOptions {
  configVersion: number;
  providerId: string;
  model: string;
  timeoutMs: number;
  validator?: QuestionValidator;
  fallback?: HostStrategy;
}

function execution(
  path: HostExecution["path"],
  options: { configVersion: number; providerId: string; model: string },
  startedAt: number,
  degradedReason?: string,
): HostExecution {
  return {
    path,
    configVersion: options.configVersion,
    provider: options.providerId,
    model: options.model,
    latencyMs: Math.max(0, Date.now() - startedAt),
    ...(degradedReason ? { degradedReason } : {}),
  };
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * Strict verification of a candidate intent against the puzzle's own rules.
 * Rejects fabricated evidence, unknown policies and contradictory outcomes.
 */
export function verifyCandidateIntent(puzzle: PuzzlePackage, candidate: CandidateIntent): HostAnswer {
  const confidence = Number.isFinite(candidate.confidence) ? Math.min(1, Math.max(0, candidate.confidence)) : 0;
  const cited = unique(candidate.evidenceFactIds.map((id) => id.trim()).filter(Boolean));
  if (cited.length === 0) {
    return { outcome: "REPHRASE", confidence: 0, evidenceFactIds: [], needsReview: true, reason: "NO_EVIDENCE" };
  }
  const graph = new FactGraphIndex(puzzle.factGraph);
  const known = new Set(puzzle.factGraph.nodes.map((node) => node.id));
  const unknown = cited.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    return { outcome: "REPHRASE", confidence: 0, evidenceFactIds: [], needsReview: true, reason: "EVIDENCE_NOT_FOUND" };
  }
  try {
    for (const id of cited) graph.get(id);
  } catch {
    return { outcome: "REPHRASE", confidence: 0, evidenceFactIds: [], needsReview: true, reason: "EVIDENCE_NOT_FOUND" };
  }

  if (candidate.policyId) {
    const policy = puzzle.questionPolicies.find((entry) => entry.id === candidate.policyId);
    if (!policy) return { outcome: "REPHRASE", confidence: 0, evidenceFactIds: [], needsReview: true, reason: "UNKNOWN_POLICY" };
    if (!cited.every((id) => policy.evidenceFactIds.includes(id))) {
      return { outcome: "REPHRASE", confidence: 0, evidenceFactIds: [], needsReview: true, reason: "EVIDENCE_MISMATCH" };
    }
    if (candidate.outcome && candidate.outcome !== policy.expectedAnswer) {
      return { outcome: "REPHRASE", confidence: 0, evidenceFactIds: [], needsReview: true, reason: "OUTCOME_CONFLICT" };
    }
    return {
      outcome: policy.expectedAnswer,
      confidence,
      evidenceFactIds: policy.evidenceFactIds,
      policyId: policy.id,
      needsReview: confidence < 0.9,
    };
  }

  const citedSet = new Set(cited);
  const matching = puzzle.questionPolicies.filter((policy) => policy.evidenceFactIds.length === citedSet.size && policy.evidenceFactIds.every((id) => citedSet.has(id)));
  if (matching.length === 0) {
    return { outcome: "REPHRASE", confidence: 0, evidenceFactIds: [], needsReview: true, reason: "EVIDENCE_NOT_MATCHED" };
  }
  const answers = new Set(matching.map((policy) => policy.expectedAnswer));
  if (answers.size > 1) {
    return { outcome: "REPHRASE", confidence: 0, evidenceFactIds: [], needsReview: true, reason: "AMBIGUOUS_EVIDENCE" };
  }
  const policy = matching[0]!;
  if (candidate.outcome && candidate.outcome !== policy.expectedAnswer) {
    return { outcome: "REPHRASE", confidence: 0, evidenceFactIds: [], needsReview: true, reason: "OUTCOME_CONFLICT" };
  }
  return {
    outcome: policy.expectedAnswer,
    confidence,
    evidenceFactIds: policy.evidenceFactIds,
    policyId: policy.id,
    needsReview: matching.length > 1 || confidence < 0.9,
  };
}

/**
 * Host that asks a provider for a candidate intent, then lets the rule chain
 * decide. Any provider error, timeout, empty or invalid candidate degrades to
 * the local policy host and the degradation is recorded on the answer.
 */
export class CandidateIntentHost implements HostStrategy {
  readonly id: string;
  private readonly puzzle: PuzzlePackage;
  private readonly provider: CandidateIntentProvider;
  private readonly options: CandidateHostOptions;
  private readonly validator: QuestionValidator;
  private readonly local: HostStrategy;

  constructor(puzzle: PuzzlePackage, provider: CandidateIntentProvider, options: CandidateHostOptions) {
    this.puzzle = puzzle;
    this.provider = provider;
    this.options = options;
    this.id = `assisted:${options.providerId}:${options.model}`;
    this.validator = options.validator ?? new PolicyQuestionValidator();
    this.local = options.fallback ?? new LocalPolicyHost(puzzle, this.validator);
  }

  private localAnswer(input: HostQuestionInput, startedAt: number, reason: string): Promise<HostAnswer> {
    return this.local.answerQuestion(input).then((answer) => ({
      ...answer,
      execution: execution(answer.execution?.path === "local" ? "local" : "fallback", this.options, startedAt, reason),
    }));
  }

  async answerQuestion(input: HostQuestionInput): Promise<HostAnswer> {
    const startedAt = Date.now();
    const validation = this.validator.validate(input.question);
    if (!validation.ok) {
      return {
        outcome: "REPHRASE",
        confidence: 1,
        evidenceFactIds: [],
        needsReview: false,
        reason: validation.code,
        execution: execution("local", this.options, startedAt, validation.code),
      };
    }
    let candidate: CandidateIntent | undefined;
    try {
      candidate = await Promise.race([
        this.provider.suggest({ question: input.question, puzzle: input.puzzle, timeoutMs: this.options.timeoutMs }),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error("PROVIDER_TIMEOUT")), this.options.timeoutMs);
          if (typeof timer === "object" && "unref" in timer) timer.unref();
        }),
      ]);
    } catch (error) {
      const reason = error instanceof Error && error.message === "PROVIDER_TIMEOUT" ? "PROVIDER_TIMEOUT" : "PROVIDER_UNAVAILABLE";
      return this.localAnswer(input, startedAt, reason);
    }
    if (!candidate) return this.localAnswer(input, startedAt, "NO_CANDIDATE");
    const verified = verifyCandidateIntent(input.puzzle, candidate);
    if (verified.outcome === "REPHRASE" && verified.reason !== "AMBIGUOUS_EVIDENCE" && verified.reason !== "OUTCOME_CONFLICT") {
      return this.localAnswer(input, startedAt, verified.reason ?? "CANDIDATE_REJECTED");
    }
    return { ...verified, execution: execution("assisted", this.options, startedAt) };
  }

  scoreFinalAnswer(input: FinalAnswerInput): Promise<FinalAnswerScore> {
    return this.local.scoreFinalAnswer(input);
  }
}

function similarity(left: string, right: string): number {
  if (left === right) return 1;
  if (left.length < 4 || right.length < 4) return 0;
  const pairs = (value: string): Set<string> => new Set(Array.from({ length: value.length - 1 }, (_, index) => value.slice(index, index + 2)));
  const a = pairs(left);
  const b = pairs(right);
  const intersection = [...a].filter((pair) => b.has(pair)).length;
  return (2 * intersection) / (a.size + b.size);
}

/**
 * Deterministic offline substitute for a real model. It only reshuffles the
 * puzzle's own policy examples, so evaluation can separate "the pipeline works"
 * from "a vendor model is accurate". Results must be labelled as substitute.
 */
export class HeuristicCandidateProvider implements CandidateIntentProvider {
  readonly id = "stub-heuristic-v1";
  readonly model = "stub-heuristic-v1";

  async suggest(input: { question: string; puzzle: PuzzlePackage; timeoutMs: number }): Promise<CandidateIntent | undefined> {
    const normalized = normalizeQuestion(input.question);
    let best: { policy: PuzzlePackage["questionPolicies"][number]; score: number } | undefined;
    for (const policy of input.puzzle.questionPolicies) {
      for (const example of policy.examples) {
        const score = similarity(normalized, normalizeQuestion(example));
        if (score >= 0.6 && (!best || score > best.score)) best = { policy, score };
      }
    }
    if (!best) return undefined;
    return {
      intent: best.policy.intent,
      outcome: best.policy.expectedAnswer,
      policyId: best.policy.id,
      evidenceFactIds: [...best.policy.evidenceFactIds],
      confidence: best.score >= 0.98 ? 0.95 : best.score >= 0.82 ? 0.86 : 0.7,
    };
  }
}

/**
 * Minimal OpenAI-compatible candidate provider. Only policy intents, examples
 * and fact identifiers (no names, no solution) leave the process; the raw model
 * reply is discarded after parsing.
 */
export class HttpCandidateIntentProvider implements CandidateIntentProvider {
  readonly id: string;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: { baseUrl: string; apiKey: string; model: string; id?: string; fetchImpl?: typeof fetch }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.id = options.id ?? "openai-compatible";
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async suggest(input: { question: string; puzzle: PuzzlePackage; timeoutMs: number }): Promise<CandidateIntent | undefined> {
    const policies = input.puzzle.questionPolicies.map((policy) => ({
      id: policy.id,
      intent: policy.intent,
      examples: policy.examples.slice(0, 3),
      factIds: policy.evidenceFactIds,
    }));
    const facts = input.puzzle.factGraph.nodes.map((node) => ({ id: node.id, type: node.type }));
    const body = {
      model: this.model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: "你是海龟汤主持人的意图识别器，只返回候选意图，不裁决。必须输出 JSON：{\"policyId\":string,\"intent\":string,\"evidenceFactIds\":string[],\"confidence\":number}。只能引用给定 factIds 和 policy id，禁止编造。无法匹配时输出 {\"intent\":\"\",\"evidenceFactIds\":[],\"confidence\":0}。",
        },
        {
          role: "user",
          content: JSON.stringify({ question: input.question, policies, facts }),
        },
      ],
    };
    const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(input.timeoutMs),
    });
    if (!response.ok) throw new Error(`PROVIDER_HTTP_${response.status}`);
    const payload: unknown = await response.json();
    if (typeof payload !== "object" || payload === null) return undefined;
    const choices = (payload as { choices?: unknown }).choices;
    if (!Array.isArray(choices) || choices.length === 0) return undefined;
    const message = (choices[0] as { message?: { content?: unknown } }).message;
    if (!message || typeof message.content !== "string") return undefined;
    let parsed: unknown;
    try { parsed = JSON.parse(message.content); } catch { return undefined; }
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const value = parsed as Record<string, unknown>;
    const evidence = Array.isArray(value.evidenceFactIds) ? value.evidenceFactIds.filter((id): id is string => typeof id === "string") : [];
    const confidence = typeof value.confidence === "number" ? value.confidence : 0;
    if (typeof value.intent !== "string" || !value.intent.trim() || evidence.length === 0) return undefined;
    return {
      intent: value.intent.trim().slice(0, 200),
      ...(typeof value.policyId === "string" && value.policyId ? { policyId: value.policyId } : {}),
      evidenceFactIds: evidence,
      confidence,
    };
  }
}
