import assert from "node:assert/strict";
import test from "node:test";
import {
  CandidateIntentHost,
  HeuristicCandidateProvider,
  LocalPolicyHost,
  MemoryCommandRepository,
  MemoryGameRepository,
  PolicyQuestionValidator,
  RuleKernel,
  createHostConfigVersion,
  defaultHostConfig,
  maskSecret,
  publicHostConfig,
  puzzleStyle,
  resolveHostConfig,
  samplePuzzle,
  validateHostConfigDocument,
  verifyCandidateIntent,
  validatePuzzle,
  type CandidateIntent,
  type CandidateIntentProvider,
  type CreateGameInput,
} from "../src/index.ts";

const now = "2026-12-01T00:00:00.000Z";

function candidate(overrides: Partial<CandidateIntent> = {}): CandidateIntent {
  return { intent: "林舟是本案涉及的人物", policyId: "q_lin_is_person", evidenceFactIds: ["f_lin"], confidence: 0.95, ...overrides };
}

test("candidate intent is accepted only when it matches a real policy and its evidence", () => {
  const answer = verifyCandidateIntent(samplePuzzle, candidate());
  assert.equal(answer.outcome, "YES");
  assert.equal(answer.policyId, "q_lin_is_person");
  assert.deepEqual(answer.evidenceFactIds, ["f_lin"]);
  assert.equal(answer.needsReview, false);
});

test("fabricated evidence, unknown policies and contradictory outcomes are rejected", () => {
  assert.equal(verifyCandidateIntent(samplePuzzle, candidate({ evidenceFactIds: ["f_missing"] })).reason, "EVIDENCE_NOT_FOUND");
  assert.equal(verifyCandidateIntent(samplePuzzle, candidate({ policyId: "q_nope" })).reason, "UNKNOWN_POLICY");
  assert.equal(verifyCandidateIntent(samplePuzzle, candidate({ evidenceFactIds: ["f_guard"] })).reason, "EVIDENCE_MISMATCH");
  assert.equal(verifyCandidateIntent(samplePuzzle, candidate({ outcome: "NO" })).reason, "OUTCOME_CONFLICT");
  assert.equal(verifyCandidateIntent(samplePuzzle, candidate({ evidenceFactIds: [], policyId: undefined })).reason, "NO_EVIDENCE");
  assert.equal(verifyCandidateIntent(samplePuzzle, candidate({ policyId: undefined, intent: "自由发挥", evidenceFactIds: ["f_guard", "f_boss"] })).reason, "EVIDENCE_NOT_MATCHED");
});

test("evidence-only candidates are accepted when exactly one policy owns that evidence set", () => {
  const answer = verifyCandidateIntent(samplePuzzle, { intent: "外面在下雨", evidenceFactIds: ["f_rain"], confidence: 0.8 });
  assert.equal(answer.outcome, "YES");
  assert.equal(answer.policyId, "q_rain_outside");
  assert.equal(answer.needsReview, true);
});

test("ambiguous evidence sets with conflicting answers request a rewrite instead of guessing", () => {
  const conflicting = samplePuzzle.questionPolicies.filter((entry) => entry.evidenceFactIds.length === 1 && entry.evidenceFactIds[0] === "f_lin");
  const answers = new Set(conflicting.map((entry) => entry.expectedAnswer));
  assert.ok(answers.size > 1, "fixture must contain conflicting policies for the same fact");
  assert.equal(verifyCandidateIntent(samplePuzzle, { intent: "含混", evidenceFactIds: ["f_lin"], confidence: 0.9 }).reason, "AMBIGUOUS_EVIDENCE");
});

function questionInput() {
  return { gameId: "game_v04", questionId: "q1", question: "林舟是本案涉及的人物吗", puzzle: samplePuzzle, previousAnswers: [] };
}

test("assisted host records the configuration version and provider path", async () => {
  const provider: CandidateIntentProvider = { id: "fake", model: "fake-model", suggest: async () => candidate() };
  const host = new CandidateIntentHost(samplePuzzle, provider, { configVersion: 4, providerId: "openai-compatible", model: "fake-model", timeoutMs: 500 });
  const answer = await host.answerQuestion(questionInput());
  assert.equal(answer.outcome, "YES");
  assert.equal(answer.execution?.path, "assisted");
  assert.equal(answer.execution?.configVersion, 4);
  assert.equal(answer.execution?.provider, "openai-compatible");
});

test("provider timeout and provider failure degrade to the local rule host with a reason", async () => {
  const slow: CandidateIntentProvider = { id: "slow", model: "slow", suggest: () => new Promise((resolve) => setTimeout(() => resolve(candidate()), 300)) };
  const timeoutHost = new CandidateIntentHost(samplePuzzle, slow, { configVersion: 2, providerId: "openai-compatible", model: "slow", timeoutMs: 40 });
  const timedOut = await timeoutHost.answerQuestion(questionInput());
  assert.equal(timedOut.outcome, "YES");
  assert.equal(timedOut.execution?.path, "fallback");
  assert.equal(timedOut.execution?.degradedReason, "PROVIDER_TIMEOUT");

  const broken: CandidateIntentProvider = { id: "broken", model: "broken", suggest: async () => { throw new Error("ECONNREFUSED"); } };
  const brokenHost = new CandidateIntentHost(samplePuzzle, broken, { configVersion: 2, providerId: "openai-compatible", model: "broken", timeoutMs: 500 });
  const failed = await brokenHost.answerQuestion(questionInput());
  assert.equal(failed.outcome, "YES");
  assert.equal(failed.execution?.degradedReason, "PROVIDER_UNAVAILABLE");
});

test("format problems never reach the provider", async () => {
  let called = 0;
  const provider: CandidateIntentProvider = { id: "counting", model: "counting", suggest: async () => { called += 1; return candidate(); } };
  const host = new CandidateIntentHost(samplePuzzle, provider, { configVersion: 1, providerId: "openai-compatible", model: "counting", timeoutMs: 200 });
  const answer = await host.answerQuestion({ ...questionInput(), question: "林舟是谁" });
  assert.equal(answer.outcome, "REPHRASE");
  assert.equal(called, 0);
});

test("heuristic substitute is deterministic and labelled as a stub", async () => {
  const provider = new HeuristicCandidateProvider();
  const first = await provider.suggest({ question: "林舟是本案涉及的人物吗", puzzle: samplePuzzle, timeoutMs: 100 });
  assert.equal(first?.policyId, "q_lin_is_person");
  assert.equal(provider.id, "stub-heuristic-v1");
  assert.equal(await provider.suggest({ question: "完全不相关的问题", puzzle: samplePuzzle, timeoutMs: 100 }), undefined);
});

test("rule kernel pins host config per game and stores execution on each answer", async () => {
  const games = new MemoryGameRepository();
  const commands = new MemoryCommandRepository();
  const provider: CandidateIntentProvider = { id: "fake", model: "fake-model", suggest: async () => candidate() };
  const host = new CandidateIntentHost(samplePuzzle, provider, { configVersion: 7, providerId: "openai-compatible", model: "fake-model", timeoutMs: 500 });
  const kernel = new RuleKernel(new Map([[`${samplePuzzle.id}:${samplePuzzle.version}`, samplePuzzle]]), host, games, commands, { questionValidator: new PolicyQuestionValidator() });
  const input: CreateGameInput = {
    gameId: "game_pinned", ownerId: "p", puzzle: samplePuzzle, playMode: "SOLO", hostKind: "AI", hostPlayerId: "p", hostDisplayName: "玩家", now,
    hostConfig: { version: 7, provider: "openai-compatible", model: "fake-model" },
  };
  const state = await kernel.createGame(input);
  assert.equal(state.hostConfigVersion, 7);
  const result = await kernel.execute({ commandId: "cmd_v04_1", gameId: state.gameId, actorId: "p", expectedVersion: 0, createdAt: now, type: "SUBMIT_QUESTION", question: "林舟是本案涉及的人物吗" }, { role: "PLAYER", now });
  const answer = result.state.answers.at(-1);
  assert.equal(answer?.execution?.path, "assisted");
  assert.equal(answer?.execution?.configVersion, 7);
});

test("local host still decides final answers when an assisted host is configured", async () => {
  const provider: CandidateIntentProvider = { id: "fake", model: "fake-model", suggest: async () => candidate() };
  const host = new CandidateIntentHost(samplePuzzle, provider, { configVersion: 3, providerId: "openai-compatible", model: "fake-model", timeoutMs: 200 });
  const score = await host.scoreFinalAnswer({ gameId: "g", answer: "林舟不是女性", puzzle: samplePuzzle, alreadyHitEyeIds: [] });
  const local = await new LocalPolicyHost(samplePuzzle).scoreFinalAnswer({ gameId: "g", answer: "林舟不是女性", puzzle: samplePuzzle, alreadyHitEyeIds: [] });
  assert.deepEqual(score, local);
});

test("host config is versioned, validated and secrets are masked at the API boundary", () => {
  const document = defaultHostConfig(now);
  assert.equal(document.activeVersion, 1);
  assert.equal(resolveHostConfig(document)?.provider, "local-policy");

  const next = createHostConfigVersion(document, {
    label: "远程主持", provider: "openai-compatible", model: "gpt-test", baseUrl: "https://example.test/v1",
    capabilities: ["narration", "question"], timeoutMs: 4_000, enabled: true, createdBy: "admin@example.test", note: "",
  });
  assert.equal(next.versions.at(-1)?.version, 2);
  const activated = { ...next, previousActiveVersion: 1, activeVersion: 2 };
  assert.equal(validateHostConfigDocument(activated).ok, true);
  assert.equal(resolveHostConfig(activated, 1)?.model, "local-policy-v1");

  const secrets = { schemaVersion: 1 as const, entries: [{ version: 2, apiKey: "sk-live-abcdefgh" }] };
  const view = publicHostConfig(activated, secrets);
  assert.equal(view.versions[1]?.hasSecret, true);
  assert.equal(view.versions[1]?.secretHint, "••••efgh");
  assert.equal(JSON.stringify(view).includes("sk-live-abcdefgh"), false);
  assert.equal(maskSecret("abc"), "••••");

  const broken = createHostConfigVersion(document, {
    label: "缺地址", provider: "openai-compatible", model: "m", capabilities: ["question"], timeoutMs: 1_000, enabled: true, createdBy: "a", note: "",
  });
  assert.equal(validateHostConfigDocument(broken).ok, false);
});

test("puzzle style derives from taste unless explicitly declared", () => {
  assert.equal(puzzleStyle(samplePuzzle), "honkaku");
  const red = structuredClone(samplePuzzle);
  red.metadata.taste = "red";
  red.metadata.ageRating = "18+";
  assert.equal(puzzleStyle(red), "henkaku");
  const declared = structuredClone(red);
  declared.metadata.style = "honkaku";
  assert.equal(puzzleStyle(declared), "honkaku");
  assert.equal(validatePuzzle(declared, { profile: "publish" }).ok, true);
  const invalid = structuredClone(samplePuzzle) as unknown as { metadata: Record<string, unknown> };
  invalid.metadata.style = "unknown";
  assert.equal(validatePuzzle(invalid).ok, false);
});
