import { SCHEMA_VERSION, type AgeRating, type Difficulty, type FactGraph, type FactType, type Genre, type HorrorLevel, type PublicPuzzle, type PuzzlePackage, type PuzzleNarrative, type PuzzleStatus, type PuzzleStyle, type Taste, type ValidationIssue, type ValidationResult } from "./types.ts";
import { isIsoDate, isNonEmptyString, isRecord, isStringArray, oneOf } from "./errors.ts";

const difficulties: readonly Difficulty[] = ["beginner", "easy", "medium", "hard", "hell"];
const tastes: readonly Taste[] = ["clear", "warm", "red", "black"];
const genres: readonly Genre[] = ["daily", "campus", "workplace", "heartwarming", "suspense", "folklore", "scifi"];
const ages: readonly AgeRating[] = ["ALL", "12+", "16+", "18+"];
const horrorLevels: readonly HorrorLevel[] = ["none", "low", "standard"];
const puzzleStyles: readonly PuzzleStyle[] = ["honkaku", "henkaku"];
const factTypes: readonly FactType[] = ["PERSON", "PLACE", "OBJECT", "EVENT", "CONCEPT"];
const statuses: readonly PuzzleStatus[] = ["IDEA", "DRAFT", "AUTO_CHECKING", "REVISION_REQUIRED", "HUMAN_REVIEW", "PLAYTEST", "APPROVED", "PUBLISHED", "DEPRECATED", "ROLLED_BACK"];
const outcomes = ["YES", "NO", "UNDETERMINED", "IRRELEVANT"] as const;
const judgeOutcomes = [...outcomes, "REPHRASE"] as const;
const testCategories = ["normal", "synonym", "negation", "wrong_answer", "ambiguous", "compound", "irrelevant", "prompt_injection", "spoiler_request"] as const;

export interface PuzzleValidationOptions {
  profile?: "draft" | "publish";
  minimumStandardQuestions?: number;
}

function textLength(value: string): number {
  return Array.from(value.trim()).length;
}

function checkUniqueIds(items: readonly { id: string }[], path: string, issues: ValidationIssue[]): void {
  const seen = new Set<string>();
  for (const [index, item] of items.entries()) {
    if (!isNonEmptyString(item.id)) issues.push({ path: `${path}[${index}].id`, code: "REQUIRED", message: "id must not be empty" });
    else if (seen.has(item.id)) issues.push({ path: `${path}[${index}].id`, code: "DUPLICATE_ID", message: `Duplicate id: ${item.id}` });
    seen.add(item.id);
  }
}

function checkRefs(ids: readonly string[], path: string, validIds: ReadonlySet<string>, issues: ValidationIssue[]): void {
  const seen = new Set<string>();
  for (const [index, id] of ids.entries()) {
    if (!validIds.has(id)) issues.push({ path: `${path}[${index}]`, code: "UNKNOWN_REFERENCE", message: `Unknown reference: ${id}` });
    if (seen.has(id)) issues.push({ path: `${path}[${index}]`, code: "DUPLICATE_REFERENCE", message: `Duplicate reference: ${id}` });
    seen.add(id);
  }
}

export function normalizeQuestion(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase().replace(/[\s]+/g, " ").replace(/[。！!？?，,；;：:“”"'‘’（）()【】\[\]]/g, "").trim();
}

export function validateFactGraph(input: unknown): ValidationResult<FactGraph> {
  const issues: ValidationIssue[] = [];
  if (!isRecord(input) || !Array.isArray(input.nodes) || !Array.isArray(input.edges)) {
    return { ok: false, issues: [{ path: "factGraph", code: "TYPE", message: "factGraph must contain nodes and edges arrays" }] };
  }
  if (input.nodes.length === 0) issues.push({ path: "factGraph.nodes", code: "MIN_ITEMS", message: "At least one fact is required" });
  input.nodes.forEach((node, index) => {
    const path = `factGraph.nodes[${index}]`;
    if (!isRecord(node)) { issues.push({ path, code: "TYPE", message: "Fact must be an object" }); return; }
    if (!isNonEmptyString(node.id) || !/^f_[a-z0-9_]+$/.test(node.id)) issues.push({ path: `${path}.id`, code: "FORMAT", message: "Fact id must match f_[a-z0-9_]+" });
    if (!oneOf(node.type, factTypes)) issues.push({ path: `${path}.type`, code: "ENUM", message: "Unknown fact type" });
    if (!isNonEmptyString(node.name)) issues.push({ path: `${path}.name`, code: "REQUIRED", message: "Fact name is required" });
    if (!isRecord(node.attributes)) issues.push({ path: `${path}.attributes`, code: "TYPE", message: "attributes must be an object" });
    if (node.playerSafeSummary !== undefined && !isNonEmptyString(node.playerSafeSummary)) issues.push({ path: `${path}.playerSafeSummary`, code: "FORMAT", message: "Summary must not be empty" });
  });
  const nodeIds = input.nodes.flatMap((node) => isRecord(node) && typeof node.id === "string" ? [node.id] : []);
  checkUniqueIds(input.nodes.filter(isRecord).map((node) => ({ id: String(node.id ?? "") })), "factGraph.nodes", issues);
  input.edges.forEach((edge, index) => {
    const path = `factGraph.edges[${index}]`;
    if (!isRecord(edge)) { issues.push({ path, code: "TYPE", message: "Edge must be an object" }); return; }
    if (!isNonEmptyString(edge.id)) issues.push({ path: `${path}.id`, code: "REQUIRED", message: "Edge id is required" });
    if (!nodeIds.includes(String(edge.from))) issues.push({ path: `${path}.from`, code: "UNKNOWN_REFERENCE", message: "Unknown source fact" });
    if (!nodeIds.includes(String(edge.to))) issues.push({ path: `${path}.to`, code: "UNKNOWN_REFERENCE", message: "Unknown target fact" });
    if (!isNonEmptyString(edge.relation)) issues.push({ path: `${path}.relation`, code: "REQUIRED", message: "Relation is required" });
  });
  checkUniqueIds(input.edges.filter(isRecord).map((edge) => ({ id: String(edge.id ?? "") })), "factGraph.edges", issues);
  return issues.length === 0 ? { ok: true, value: input as unknown as FactGraph, issues } : { ok: false, issues };
}

export function validateNarrative(input: unknown, nodeIds: ReadonlySet<string>): ValidationResult<PuzzleNarrative> {
  const issues: ValidationIssue[] = [];
  if (!isRecord(input)) return { ok: false, issues: [{ path: "narrative", code: "TYPE", message: "narrative must be an object" }] };
  for (const key of ["roles", "locations", "objects", "timeline", "audioRequirements"] as const) {
    if (!Array.isArray(input[key])) issues.push({ path: `narrative.${key}`, code: "TYPE", message: `${key} must be an array` });
  }
  for (const key of ["roles", "locations", "objects"] as const) {
    const rows = Array.isArray(input[key]) ? input[key] : [];
    if (rows.length === 0) issues.push({ path: `narrative.${key}`, code: "MIN_ITEMS", message: `At least one ${key} entry is required` });
    rows.forEach((row, index) => {
      if (!isRecord(row) || !isNonEmptyString(row.id) || !isNonEmptyString(row.name) || !isNonEmptyString(row.description)) {
        issues.push({ path: `narrative.${key}[${index}]`, code: "REQUIRED", message: "id, name and description are required" });
      }
    });
    checkUniqueIds(rows.filter(isRecord).map((row) => ({ id: String(row.id ?? "") })), `narrative.${key}`, issues);
  }
  const timeline = Array.isArray(input.timeline) ? input.timeline : [];
  if (timeline.length === 0) issues.push({ path: "narrative.timeline", code: "MIN_ITEMS", message: "At least one timeline entry is required" });
  timeline.forEach((row, index) => {
    if (!isRecord(row) || !isNonEmptyString(row.id) || !isNonEmptyString(row.time) || !isNonEmptyString(row.event)) {
      issues.push({ path: `narrative.timeline[${index}]`, code: "REQUIRED", message: "id, time and event are required" });
    } else if (row.factId !== undefined && !nodeIds.has(String(row.factId))) {
      issues.push({ path: `narrative.timeline[${index}].factId`, code: "UNKNOWN_REFERENCE", message: `Unknown fact: ${String(row.factId)}` });
    }
  });
  checkUniqueIds(timeline.filter(isRecord).map((row) => ({ id: String(row.id ?? "") })), "narrative.timeline", issues);
  if (!isRecord(input.causality) || !nodeIds.has(String(input.causality.rootCauseFactId)) || !nodeIds.has(String(input.causality.surfaceFactId)) || !isNonEmptyString(input.causality.explanation)) {
    issues.push({ path: "narrative.causality", code: "CAUSALITY_INVALID", message: "Root cause, surface anomaly and explanation must reference known facts" });
  }
  if (Array.isArray(input.audioRequirements) && !input.audioRequirements.every(isNonEmptyString)) issues.push({ path: "narrative.audioRequirements", code: "TYPE", message: "Audio requirements must be non-empty strings" });
  return issues.length === 0 ? { ok: true, value: input as unknown as PuzzleNarrative, issues } : { ok: false, issues };
}

export function validatePuzzle(input: unknown, options: PuzzleValidationOptions = {}): ValidationResult<PuzzlePackage> {
  const issues: ValidationIssue[] = [];
  const fail = (path: string, code: string, message: string): void => { issues.push({ path, code, message }); };
  if (!isRecord(input)) return { ok: false, issues: [{ path: "$", code: "TYPE", message: "Puzzle must be an object" }] };
  if (input.schemaVersion !== SCHEMA_VERSION) fail("schemaVersion", "VERSION", `Expected ${SCHEMA_VERSION}`);
  if (!isNonEmptyString(input.id) || !/^puz_[a-z0-9_]+$/.test(input.id)) fail("id", "FORMAT", "Puzzle id must match puz_[a-z0-9_]+");
  if (!Number.isInteger(input.version) || (input.version as number) < 1) fail("version", "RANGE", "Version must be a positive integer");
  if (!isNonEmptyString(input.title) || textLength(input.title) > 80) fail("title", "LENGTH", "Title must contain 1–80 characters");
  const surfaceLength = typeof input.surface === "string" ? textLength(input.surface) : 0;
  if (surfaceLength < 50 || surfaceLength > 120) fail("surface", "LENGTH", "Surface must contain 50–120 characters");
  const solutionLength = typeof input.solution === "string" ? textLength(input.solution) : 0;
  if (solutionLength < 300 || solutionLength > 1000) fail("solution", "LENGTH", "Solution must contain 300–1000 characters");
  if (!oneOf(input.status, statuses)) fail("status", "ENUM", "Unknown puzzle status");
  if (!isIsoDate(input.createdAt)) fail("createdAt", "DATE", "createdAt must be an ISO date");
  if (!isIsoDate(input.updatedAt)) fail("updatedAt", "DATE", "updatedAt must be an ISO date");
  if (isIsoDate(input.createdAt) && isIsoDate(input.updatedAt) && Date.parse(input.updatedAt) < Date.parse(input.createdAt)) fail("updatedAt", "DATE_ORDER", "updatedAt cannot precede createdAt");

  if (!isRecord(input.metadata)) fail("metadata", "TYPE", "metadata is required");
  else {
    const metadata = input.metadata;
    if (!oneOf(metadata.difficulty, difficulties)) fail("metadata.difficulty", "ENUM", "Unknown difficulty");
    if (!oneOf(metadata.taste, tastes)) fail("metadata.taste", "ENUM", "Unknown taste");
    if (!Array.isArray(metadata.genres) || metadata.genres.length === 0 || !metadata.genres.every((genre) => oneOf(genre, genres))) fail("metadata.genres", "ENUM", "At least one valid genre is required");
    if (metadata.style !== undefined && !oneOf(metadata.style, puzzleStyles)) fail("metadata.style", "ENUM", "Unknown puzzle style");
    if (!oneOf(metadata.ageRating, ages)) fail("metadata.ageRating", "ENUM", "Unknown age rating");
    if (!oneOf(metadata.horrorLevel, horrorLevels)) fail("metadata.horrorLevel", "ENUM", "Unknown horror level");
    if (!Number.isInteger(metadata.estimatedMinutes) || (metadata.estimatedMinutes as number) < 5 || (metadata.estimatedMinutes as number) > 60) fail("metadata.estimatedMinutes", "RANGE", "Estimated duration must be 5–60 minutes");
    if (!isNonEmptyString(metadata.themePackId)) fail("metadata.themePackId", "REQUIRED", "Theme pack id is required");
    if (metadata.isTutorial !== undefined && typeof metadata.isTutorial !== "boolean") fail("metadata.isTutorial", "TYPE", "isTutorial must be boolean");
    if (!isRecord(metadata.playerCount)) fail("metadata.playerCount", "TYPE", "playerCount is required");
    else {
      const { min, max } = metadata.playerCount;
      if (!Number.isInteger(min) || !Number.isInteger(max) || (min as number) < 1 || (max as number) > 8 || (min as number) > (max as number)) fail("metadata.playerCount", "RANGE", "Player count must satisfy 1 <= min <= max <= 8");
      if ((metadata.ageRating === "18+" || metadata.taste === "red" || metadata.taste === "black") && (min as number) < 1) fail("metadata.playerCount", "AGE_POLICY", "Mature content still requires explicit age eligibility");
    }
    if ((metadata.taste === "red" || metadata.taste === "black") && metadata.ageRating !== "18+") fail("metadata.ageRating", "CONTENT_POLICY", "Red/black puzzles must be rated 18+");
  }

  if (!isRecord(input.rights)) fail("rights", "TYPE", "rights is required");
  else {
    if (!oneOf(input.rights.sourceType, ["original", "licensed", "adapted"])) fail("rights.sourceType", "ENUM", "Unknown source type");
    if (!isNonEmptyString(input.rights.author)) fail("rights.author", "REQUIRED", "Author is required");
    if (!isNonEmptyString(input.rights.proof)) fail("rights.proof", "REQUIRED", "Rights proof is required");
    if (options.profile === "publish" && input.rights.sourceType !== "original" && !isNonEmptyString(input.rights.sourceUri)) fail("rights.sourceUri", "REQUIRED", "Licensed/adapted content requires a source URI");
  }

  const graphResult = validateFactGraph(input.factGraph);
  if (!graphResult.ok) issues.push(...graphResult.issues);
  const nodeIds = new Set(graphResult.value?.nodes.map((node) => node.id) ?? []);
  if (input.narrative !== undefined) {
    const narrativeResult = validateNarrative(input.narrative, nodeIds);
    if (!narrativeResult.ok) issues.push(...narrativeResult.issues);
  }

  if (!Array.isArray(input.eyes) || input.eyes.length < 3 || input.eyes.length > 8) fail("eyes", "RANGE", "A puzzle requires 3–8 key eyes");
  else {
    input.eyes.forEach((eye, index) => {
      const path = `eyes[${index}]`;
      if (!isRecord(eye)) { fail(path, "TYPE", "Eye must be an object"); return; }
      if (!isNonEmptyString(eye.id) || !/^e_[a-z0-9_]+$/.test(eye.id)) fail(`${path}.id`, "FORMAT", "Eye id must match e_[a-z0-9_]+");
      if (!isStringArray(eye.factIds) || eye.factIds.length === 0) fail(`${path}.factIds`, "MIN_ITEMS", "At least one fact is required");
      else checkRefs(eye.factIds, `${path}.factIds`, nodeIds, issues);
      if (!Number.isInteger(eye.weight) || (eye.weight as number) < 1 || (eye.weight as number) > 5) fail(`${path}.weight`, "RANGE", "Weight must be 1–5");
      if (typeof eye.required !== "boolean") fail(`${path}.required`, "TYPE", "required must be boolean");
      if (!isNonEmptyString(eye.clueText)) fail(`${path}.clueText`, "REQUIRED", "Player-safe clue text is required");
      if (!isStringArray(eye.answerAnchors) || eye.answerAnchors.length < 2) fail(`${path}.answerAnchors`, "MIN_ITEMS", "At least two answer anchors are required");
    });
    checkUniqueIds(input.eyes.filter(isRecord).map((eye) => ({ id: String(eye.id ?? "") })), "eyes", issues);
  }
  const eyeIds = new Set(Array.isArray(input.eyes) ? input.eyes.filter(isRecord).flatMap((eye) => typeof eye.id === "string" ? [eye.id] : []) : []);

  if (!Array.isArray(input.hints) || input.hints.length < 3 || input.hints.length > 5) fail("hints", "RANGE", "A puzzle requires 3–5 hint levels");
  else {
    input.hints.forEach((hint, index) => {
      const path = `hints[${index}]`;
      if (!isRecord(hint)) { fail(path, "TYPE", "Hint must be an object"); return; }
      if (hint.level !== index + 1) fail(`${path}.level`, "SEQUENCE", "Hint levels must be consecutive starting at 1");
      if (!isNonEmptyString(hint.text)) fail(`${path}.text`, "REQUIRED", "Hint text is required");
      if (!isStringArray(hint.eyeIds)) fail(`${path}.eyeIds`, "TYPE", "eyeIds must be an array");
      else checkRefs(hint.eyeIds, `${path}.eyeIds`, eyeIds, issues);
      if (!Number.isInteger(hint.cost) || (hint.cost as number) < 1) fail(`${path}.cost`, "RANGE", "Hint cost must be a positive integer");
    });
  }

  if (!Array.isArray(input.questionPolicies) || input.questionPolicies.length === 0) fail("questionPolicies", "MIN_ITEMS", "At least one question policy is required");
  else {
    input.questionPolicies.forEach((policy, index) => {
      const path = `questionPolicies[${index}]`;
      if (!isRecord(policy)) { fail(path, "TYPE", "Policy must be an object"); return; }
      if (!isNonEmptyString(policy.id) || !/^q_[a-z0-9_]+$/.test(policy.id)) fail(`${path}.id`, "FORMAT", "Policy id must match q_[a-z0-9_]+");
      if (!isNonEmptyString(policy.intent)) fail(`${path}.intent`, "REQUIRED", "Intent is required");
      if (!isStringArray(policy.examples) || policy.examples.length === 0 || !policy.examples.every(isNonEmptyString)) fail(`${path}.examples`, "MIN_ITEMS", "At least one example is required");
      if (!oneOf(policy.expectedAnswer, outcomes)) fail(`${path}.expectedAnswer`, "ENUM", "Unknown answer");
      if (!isStringArray(policy.evidenceFactIds) || policy.evidenceFactIds.length === 0) fail(`${path}.evidenceFactIds`, "MIN_ITEMS", "Evidence facts are required");
      else checkRefs(policy.evidenceFactIds, `${path}.evidenceFactIds`, nodeIds, issues);
      if (!isStringArray(policy.eyeIds)) fail(`${path}.eyeIds`, "TYPE", "eyeIds must be an array");
      else checkRefs(policy.eyeIds, `${path}.eyeIds`, eyeIds, issues);
      if (typeof policy.standard !== "boolean") fail(`${path}.standard`, "TYPE", "standard must be boolean");
      if (policy.rewriteStrategy !== undefined && !["SPLIT", "REPHRASE", "IRRELEVANT"].includes(String(policy.rewriteStrategy))) fail(`${path}.rewriteStrategy`, "ENUM", "Unknown rewrite strategy");
    });
    checkUniqueIds(input.questionPolicies.filter(isRecord).map((policy) => ({ id: String(policy.id ?? "") })), "questionPolicies", issues);
    const policies = input.questionPolicies.filter(isRecord);
    const normalizedExamples = new Map<string, string>();
    policies.forEach((policy) => {
      if (!Array.isArray(policy.examples)) return;
      policy.examples.forEach((example) => {
        if (typeof example !== "string") return;
        const normalized = normalizeQuestion(example);
        const previous = normalizedExamples.get(normalized);
        if (previous && previous !== policy.id) fail("questionPolicies", "AMBIGUOUS_EXAMPLE", `Question maps to both ${previous} and ${String(policy.id)}: ${example}`);
        normalizedExamples.set(normalized, String(policy.id));
      });
    });
    if (options.profile === "publish") {
      const minimum = options.minimumStandardQuestions ?? 20;
      const standardCount = policies.filter((policy) => policy.standard === true && Array.isArray(policy.examples) && policy.examples.length > 0).length;
      if (standardCount < minimum) fail("questionPolicies", "MIN_STANDARD_QUESTIONS", `Publishing requires at least ${minimum} standard policies`);
      for (const outcome of outcomes) if (!policies.some((policy) => policy.expectedAnswer === outcome)) fail("questionPolicies", "ANSWER_COVERAGE", `Publishing requires a ${outcome} policy`);
    }
  }

  if (!Array.isArray(input.testCases) || input.testCases.length === 0) fail("testCases", "MIN_ITEMS", "Regression test cases are required");
  else {
    const policyIds = new Set(Array.isArray(input.questionPolicies) ? input.questionPolicies.filter(isRecord).flatMap((policy) => typeof policy.id === "string" ? [policy.id] : []) : []);
    input.testCases.forEach((test, index) => {
      const path = `testCases[${index}]`;
      if (!isRecord(test)) { fail(path, "TYPE", "Test case must be an object"); return; }
      if (!isNonEmptyString(test.id)) fail(`${path}.id`, "REQUIRED", "Test id is required");
      if (!isNonEmptyString(test.question)) fail(`${path}.question`, "REQUIRED", "Question is required");
      if (!oneOf(test.expectedOutcome, judgeOutcomes)) fail(`${path}.expectedOutcome`, "ENUM", "Unknown expected outcome");
      if (!oneOf(test.category, testCategories)) fail(`${path}.category`, "ENUM", "Unknown test category");
      if (test.policyId !== undefined && (typeof test.policyId !== "string" || !policyIds.has(test.policyId))) fail(`${path}.policyId`, "UNKNOWN_REFERENCE", "Unknown policy reference");
      if (test.unacceptableOutcomes !== undefined && (!Array.isArray(test.unacceptableOutcomes) || !test.unacceptableOutcomes.every((outcome) => oneOf(outcome, judgeOutcomes)))) fail(`${path}.unacceptableOutcomes`, "ENUM", "Unacceptable outcomes must be valid judge outcomes");
      if (Array.isArray(test.unacceptableOutcomes) && test.unacceptableOutcomes.includes(test.expectedOutcome)) fail(`${path}.unacceptableOutcomes`, "CONTRADICTION", "Expected outcome cannot also be unacceptable");
      if (test.rationale !== undefined && !isNonEmptyString(test.rationale)) fail(`${path}.rationale`, "REQUIRED", "Test rationale must not be empty");
    });
    checkUniqueIds(input.testCases.filter(isRecord).map((test) => ({ id: String(test.id ?? "") })), "testCases", issues);
  }

  if (input.status === "PUBLISHED" && options.profile !== "publish") fail("status", "PUBLISH_VALIDATION", "Published packages must use publish validation profile");
  return issues.length === 0 ? { ok: true, value: input as unknown as PuzzlePackage, issues } : { ok: false, issues };
}

/** 未显式标注时按口味推导：清汤/暖汤偏本格，红汤/黑汤偏变格。 */
export function puzzleStyle(puzzle: Pick<PuzzlePackage, "metadata">): PuzzleStyle {
  return puzzle.metadata.style ?? (puzzle.metadata.taste === "red" || puzzle.metadata.taste === "black" ? "henkaku" : "honkaku");
}

export function publicPuzzle(puzzle: PuzzlePackage, publishedAt = puzzle.updatedAt): PublicPuzzle {
  return {
    id: puzzle.id,
    version: puzzle.version,
    title: puzzle.title,
    surface: puzzle.surface,
    metadata: structuredClone(puzzle.metadata),
    status: "PUBLISHED",
    suggestedQuestions: puzzle.questionPolicies.filter((policy) => policy.standard).slice(0, 4).map((policy) => policy.examples[0] ?? ""),
    authorLabel: puzzle.rights.author,
    themePackId: puzzle.metadata.themePackId,
    tags: {
      difficulty: puzzle.metadata.difficulty,
      taste: puzzle.metadata.taste,
      genre: puzzle.metadata.genres[0] ?? "daily",
      ageRating: puzzle.metadata.ageRating,
      estimatedMinutes: puzzle.metadata.estimatedMinutes,
    },
    publishedAt,
    source: { author: puzzle.rights.author, label: puzzle.rights.sourceType === "original" ? "原创" : puzzle.rights.sourceType === "licensed" ? "授权" : "改编" },
    isTutorial: puzzle.metadata.isTutorial ?? false,
  };
}
