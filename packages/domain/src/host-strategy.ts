import { DomainError } from "./errors.ts";
import { FactGraphIndex } from "./fact-graph.ts";
import { normalizeQuestion } from "./puzzle-schema.ts";
import type { FinalAnswerInput, FinalAnswerScore, HostAnswer, HostQuestionInput, HostStrategy, QuestionValidator } from "./game.ts";
import type { PuzzlePackage } from "./types.ts";

export class PolicyQuestionValidator implements QuestionValidator {
  validate(question: string): { ok: true } | { ok: false; code: "OPEN_QUESTION" | "COMPOUND_QUESTION" | "EMPTY_QUESTION" | "TOO_LONG"; message: string } {
    const text = question.trim();
    if (!text) return { ok: false, code: "EMPTY_QUESTION", message: "问题不能为空" };
    if (Array.from(text).length > 200) return { ok: false, code: "TOO_LONG", message: "问题不能超过 200 字" };
    if (/(^|[，,。；;\s])(?:并且|而且|同时|另外|然后).*(?:[?？]|吗|么)/u.test(text) || (text.match(/[?？]/g)?.length ?? 0) > 1) {
      return { ok: false, code: "COMPOUND_QUESTION", message: "请把问题拆开，一次只询问一个事实" };
    }
    if (/^(?:谁|为什么|为何|如何|怎样|哪个人|哪件事|是什么|多少|几个)/u.test(text) || /(?:是谁|是什么|为什么|如何|怎样|哪里|哪个)/u.test(text)) {
      return { ok: false, code: "OPEN_QUESTION", message: "请改成是非问题，一次只询问一个可以确认的事实" };
    }
    return { ok: true };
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

function matchPolicy(puzzle: PuzzlePackage, question: string) {
  const normalized = normalizeQuestion(question);
  const exact = puzzle.questionPolicies.find((candidate) => candidate.examples.some((example) => normalizeQuestion(example) === normalized));
  if (exact) return exact;
  let best: { policy: PuzzlePackage["questionPolicies"][number]; score: number } | undefined;
  for (const policy of puzzle.questionPolicies) {
    for (const example of policy.examples) {
      const score = similarity(normalized, normalizeQuestion(example));
      if (score >= 0.82 && (!best || score > best.score)) best = { policy, score };
    }
  }
  return best?.policy;
}

function bigrams(value: string): string[] {
  const normalized = normalizeQuestion(value);
  return Array.from({ length: Math.max(0, normalized.length - 1) }, (_, index) => normalized.slice(index, index + 2));
}

/**
 * Terms that belong to this puzzle's own vocabulary. Used to tell a genuinely
 * off-topic question ("什么午饭好吃") from a domain question phrased in a way
 * the policy matcher does not recognise yet.
 */
function buildDomainTerms(puzzle: PuzzlePackage): Set<string> {
  const corpus = [
    ...puzzle.factGraph.nodes.map((node) => node.name),
    ...puzzle.eyes.map((eye) => eye.clueText),
    ...puzzle.questionPolicies.map((policy) => `${policy.intent} ${policy.examples[0] ?? ""}`),
  ].join(" ");
  return new Set(bigrams(corpus));
}

export class LocalPolicyHost implements HostStrategy {
  readonly id = "local-policy-v1";
  private readonly graph: FactGraphIndex;
  private readonly puzzle: PuzzlePackage;
  private readonly validator: QuestionValidator;
  private readonly domainTerms: Set<string>;

  constructor(puzzle: PuzzlePackage, validator: QuestionValidator = new PolicyQuestionValidator()) {
    this.puzzle = puzzle;
    this.validator = validator;
    this.graph = new FactGraphIndex(puzzle.factGraph);
    this.domainTerms = buildDomainTerms(puzzle);
  }

  private isOffTopic(question: string): boolean {
    return !bigrams(question).some((pair) => this.domainTerms.has(pair));
  }

  async answerQuestion(input: HostQuestionInput): Promise<HostAnswer> {
    const validation = this.validator.validate(input.question);
    if (!validation.ok) return { outcome: "REPHRASE", confidence: 1, evidenceFactIds: [], needsReview: false, reason: validation.code };
    const policy = matchPolicy(input.puzzle, input.question);
    if (!policy) {
      if (this.isOffTopic(input.question)) return { outcome: "IRRELEVANT", confidence: 1, evidenceFactIds: [], needsReview: false, reason: "NO_DOMAIN_OVERLAP" };
      return { outcome: "REPHRASE", confidence: 0, evidenceFactIds: [], needsReview: true, reason: "NO_POLICY_MATCH" };
    }
    const verification = this.graph.verifyPolicy(policy);
    if (!verification.ok) throw new DomainError("EVIDENCE_INVALID", "Policy references missing evidence", { missing: verification.missing });
    return {
      outcome: policy.expectedAnswer,
      confidence: 1,
      evidenceFactIds: policy.evidenceFactIds,
      policyId: policy.id,
      needsReview: false,
    };
  }

  async scoreFinalAnswer(input: FinalAnswerInput): Promise<FinalAnswerScore> {
    const normalized = normalizeQuestion(input.answer);
    const matchedEyeIds = this.puzzle.eyes.filter((eye) => eye.answerAnchors.some((anchor) => {
      const value = normalizeQuestion(anchor);
      return value.length >= 2 && normalized.includes(value);
    })).map((eye) => eye.id);
    const totalWeight = this.puzzle.eyes.reduce((sum, eye) => sum + eye.weight, 0);
    const matchedWeight = this.puzzle.eyes.filter((eye) => matchedEyeIds.includes(eye.id)).reduce((sum, eye) => sum + eye.weight, 0);
    const coverage = totalWeight === 0 ? 0 : matchedWeight / totalWeight;
    const requiredCoverage = this.puzzle.eyes.filter((eye) => eye.required && !matchedEyeIds.includes(eye.id)).reduce((sum, eye) => sum + eye.weight, 0) / totalWeight;
    const passed = requiredCoverage === 0 && coverage >= 0.8;
    return {
      passed,
      matchedEyeIds,
      coverage,
      requiredCoverage,
      contradictedFactIds: [],
      feedback: passed ? "WIN" : coverage >= 0.5 ? "CLOSE" : "INCOMPLETE",
    };
  }
}
