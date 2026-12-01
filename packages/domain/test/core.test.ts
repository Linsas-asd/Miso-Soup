import assert from "node:assert/strict";
import test from "node:test";
import { DomainError, FactGraphIndex, LocalPolicyHost, PolicyQuestionValidator, RuleKernel, MemoryCommandRepository, MemoryGameRepository, normalizeQuestion, samplePuzzle, validateFactGraph, validatePuzzle } from "../src/index.ts";
import type { CommandContext, CreateGameInput, GameCommand, PublicGameState } from "../src/index.ts";

const now = "2026-11-30T00:00:00.000Z";

function createHarness(playMode: "SOLO" | "MULTIPLAYER" = "SOLO", hostKind: "AI" | "HUMAN" = "AI") {
  const games = new MemoryGameRepository();
  const commands = new MemoryCommandRepository();
  const kernel = new RuleKernel(new Map([[`${samplePuzzle.id}:${samplePuzzle.version}`, samplePuzzle]]), new LocalPolicyHost(samplePuzzle), games, commands);
  const input: CreateGameInput = { gameId: "game_test", ownerId: "host", puzzle: samplePuzzle, playMode, hostKind, hostPlayerId: playMode === "SOLO" ? "host" : "p1", hostDisplayName: "玩家", now };
  return { games, commands, kernel, input };
}

function envelope(kernel: RuleKernel, state: PublicGameState, actorId: string, type: GameCommand["type"], payload: Record<string, unknown> = {}, commandId = `cmd_${state.version}_${type}`): GameCommand {
  return { commandId, gameId: state.gameId, actorId, expectedVersion: state.version, createdAt: now, type, ...payload } as GameCommand;
}

const playerContext: CommandContext = { role: "PLAYER", now };
const hostContext: CommandContext = { role: "HOST", now };
const systemContext: CommandContext = { role: "SYSTEM", now };

test("published sample passes strict schema and reference validation", () => {
  const result = validatePuzzle(samplePuzzle, { profile: "publish" });
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assert.ok(samplePuzzle.questionPolicies.length >= 20);
});

test("schema rejects red content without adult rating", () => {
  const value = structuredClone(samplePuzzle);
  value.metadata.taste = "red";
  value.metadata.ageRating = "12+";
  const result = validatePuzzle(value);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.code === "CONTENT_POLICY"));
});

test("schema rejects ambiguous question mappings and dangling facts", () => {
  const value = structuredClone(samplePuzzle);
  value.questionPolicies[1]!.examples = [samplePuzzle.questionPolicies[0]!.examples[0]!];
  value.eyes[0]!.factIds.push("f_missing");
  const result = validatePuzzle(value);
  assert.ok(result.issues.some((issue) => issue.code === "AMBIGUOUS_EXAMPLE"));
  assert.ok(result.issues.some((issue) => issue.code === "UNKNOWN_REFERENCE"));
});

test("fact graph finds causal paths and rejects unknown facts", () => {
  const graph = new FactGraphIndex(samplePuzzle.factGraph);
  assert.deepEqual(graph.path("f_blackmail", "f_argument"), ["f_blackmail", "f_argument"]);
  assert.ok(graph.relatedIds("f_boss").includes("f_lin"));
  assert.throws(() => graph.get("f_missing"), DomainError);
  assert.equal(validateFactGraph({ nodes: [], edges: [] }).ok, false);
});

test("question validator distinguishes open and compound questions", () => {
  const validator = new PolicyQuestionValidator();
  assert.equal(validator.validate("林舟是保安吗").ok, true);
  assert.equal(validator.validate("凶手是谁").ok, false);
  assert.equal(validator.validate("林舟是保安吗，并且下雨了吗").ok, false);
});

test("solo flow answers, reveals hints, scores and wins", async () => {
  const { kernel, input } = createHarness();
  let state = await kernel.createGame(input);
  assert.equal(state.totalClues, state.clueProgress.length);
  assert.ok(state.clueProgress.every((clue) => !clue.discovered));
  state = (await kernel.execute(envelope(kernel, state, "host", "SUBMIT_QUESTION", { question: "林舟是这家公司的夜班保安吗" }), playerContext)).state;
  assert.equal(state.answers.at(-1)?.outcome, "YES");
  assert.ok(state.answers.at(-1)?.eyeIds?.length);
  assert.ok(state.clueProgress.some((clue) => clue.discovered && state.answers.at(-1)?.eyeIds?.includes(clue.id)));
  state = (await kernel.execute(envelope(kernel, state, "host", "SUBMIT_QUESTION", { question: "相关雨伞里有录音设备吗" }), playerContext)).state;
  assert.equal(state.answers.at(-1)?.outcome, "YES");
  assert.ok(state.clueTexts.some((text) => text.includes("录音")));
  state = (await kernel.execute(envelope(kernel, state, "host", "REQUEST_HINT"), playerContext)).state;
  assert.equal(state.revealedHints.length, 1);
  state = (await kernel.execute(envelope(kernel, state, "host", "SUBMIT_FINAL_ANSWER", { answer: "林舟是夜班保安，老板长期威胁他。雨伞里有录音设备，林舟锁门保存证据并报警。" }), playerContext)).state;
  assert.equal(state.status, "REVEAL");
  assert.equal(state.result, "WIN");
  const serialized = JSON.stringify(state);
  assert.equal(serialized.includes(samplePuzzle.solution), false);
  assert.equal(serialized.includes("factGraph"), false);
});

test("duplicate command is idempotent and stale command is rejected", async () => {
  const { kernel, input } = createHarness();
  let state = await kernel.createGame(input);
  const command = envelope(kernel, state, "host", "REQUEST_HINT");
  const first = await kernel.execute(command, playerContext);
  const duplicate = await kernel.execute(command, playerContext);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.state.version, first.state.version);
  await assert.rejects(kernel.execute({ ...command, commandId: "different", expectedVersion: 0 }, playerContext), (error: unknown) => error instanceof DomainError && error.code === "VERSION_CONFLICT");
  state = first.state;
  await assert.rejects(kernel.execute({ ...command, createdAt: "2026-11-30T00:01:00.000Z" }, playerContext), (error: unknown) => error instanceof DomainError && error.code === "IDEMPOTENCY_CONFLICT");
});

test("unknown questions rephrase without consuming the turn", async () => {
  const { kernel, input } = createHarness();
  let state = await kernel.createGame(input);
  const before = state.currentPlayerId;
  state = (await kernel.execute(envelope(kernel, state, "host", "SUBMIT_QUESTION", { question: "林舟喜欢蓝色吗" }), playerContext)).state;
  assert.equal(state.answers.at(-1)?.outcome, "REPHRASE");
  assert.equal(state.currentPlayerId, before);
});

test("multiplayer enforces turn order and minimum players", async () => {
  const { kernel, input } = createHarness("MULTIPLAYER");
  let state = await kernel.createGame(input);
  state = (await kernel.execute(envelope(kernel, state, "p2", "JOIN_GAME", { displayName: "玩家二" }), playerContext)).state;
  for (const playerId of ["p1", "p2"]) state = (await kernel.execute(envelope(kernel, state, playerId, "READY", { ready: true }), playerContext)).state;
  state = (await kernel.execute(envelope(kernel, state, "host", "START_GAME"), playerContext)).state;
  assert.equal(state.status, "PLAYING");
  assert.equal(state.currentPlayerId, "p1");
  await assert.rejects(kernel.execute(envelope(kernel, state, "p2", "SUBMIT_QUESTION", { question: "林舟是保安吗" }), playerContext), (error: unknown) => error instanceof DomainError && error.code === "NOT_YOUR_TURN");
});

test("human host answers only pending questions with valid evidence", async () => {
  const { kernel, input } = createHarness("MULTIPLAYER", "HUMAN");
  let state = await kernel.createGame(input);
  state = (await kernel.execute(envelope(kernel, state, "p2", "JOIN_GAME", { displayName: "玩家二" }), playerContext)).state;
  for (const playerId of ["p1", "p2"]) state = (await kernel.execute(envelope(kernel, state, playerId, "READY", { ready: true }), playerContext)).state;
  state = (await kernel.execute(envelope(kernel, state, "host", "START_GAME"), playerContext)).state;
  state = (await kernel.execute(envelope(kernel, state, "p1", "SUBMIT_QUESTION", { question: "林舟是这家公司的夜班保安吗" }), playerContext)).state;
  assert.equal(state.status, "ANSWER_REVIEW");
  await assert.rejects(kernel.execute(envelope(kernel, state, "host", "ANSWER_QUESTION", { outcome: "YES", evidenceFactIds: ["f_missing"] }), hostContext), (error: unknown) => error instanceof DomainError && error.code === "UNKNOWN_FACT");
  state = (await kernel.execute(envelope(kernel, state, "host", "ANSWER_QUESTION", { outcome: "YES", evidenceFactIds: ["f_lin"] }), hostContext)).state;
  assert.equal(state.status, "PLAYING");
  assert.equal(state.currentPlayerId, "p2");
});

test("strict majority ends game and host handover is explicit", async () => {
  const { kernel, input } = createHarness("MULTIPLAYER", "HUMAN");
  let state = await kernel.createGame(input);
  state = (await kernel.execute(envelope(kernel, state, "p2", "JOIN_GAME", { displayName: "玩家二" }), playerContext)).state;
  for (const playerId of ["p1", "p2"]) state = (await kernel.execute(envelope(kernel, state, playerId, "READY", { ready: true }), playerContext)).state;
  state = (await kernel.execute(envelope(kernel, state, "host", "START_GAME"), playerContext)).state;
  state = (await kernel.execute(envelope(kernel, state, "p1", "START_VOTE"), playerContext)).state;
  state = (await kernel.execute(envelope(kernel, state, "p1", "CAST_VOTE", { agree: true }), playerContext)).state;
  state = (await kernel.execute(envelope(kernel, state, "p2", "CAST_VOTE", { agree: true }), playerContext)).state;
  assert.equal(state.result, "ABANDONED");
  const second = createHarness("MULTIPLAYER", "HUMAN");
  let handover = await second.kernel.createGame(second.input);
  handover = (await second.kernel.execute(envelope(second.kernel, handover, "host", "LEAVE_GAME"), hostContext)).state;
  assert.equal(handover.flags.hostHandoverRequired, true);
  handover = (await second.kernel.execute(envelope(second.kernel, handover, "host", "HANDOVER_HOST", { to: "AI" }), hostContext)).state;
  assert.equal(handover.host.kind, "AI");
});

test("concurrent commands with same version admit exactly one", async () => {
  const { kernel, input } = createHarness();
  const state = await kernel.createGame(input);
  const first = envelope(kernel, state, "host", "REQUEST_HINT", {}, "concurrent_1");
  const second = envelope(kernel, state, "host", "REQUEST_HINT", {}, "concurrent_2");
  const results = await Promise.allSettled([kernel.execute(first, playerContext), kernel.execute(second, playerContext)]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const rejected = results.find((result) => result.status === "rejected");
  assert.ok(rejected && rejected.status === "rejected" && rejected.reason instanceof DomainError && rejected.reason.code === "VERSION_CONFLICT");
});

test("paused game rejects gameplay until host handover", async () => {
  const { kernel, input } = createHarness("MULTIPLAYER", "HUMAN");
  let state = await kernel.createGame(input);
  state = (await kernel.execute(envelope(kernel, state, "p2", "JOIN_GAME", { displayName: "玩家二" }), playerContext)).state;
  for (const playerId of ["p1", "p2"]) state = (await kernel.execute(envelope(kernel, state, playerId, "READY", { ready: true }), playerContext)).state;
  state = (await kernel.execute(envelope(kernel, state, "host", "START_GAME"), playerContext)).state;
  state = (await kernel.execute(envelope(kernel, state, "host", "LEAVE_GAME"), hostContext)).state;
  await assert.rejects(kernel.execute(envelope(kernel, state, "p1", "SUBMIT_QUESTION", { question: "林舟是保安吗" }), playerContext), (error: unknown) => error instanceof DomainError && error.code === "GAME_PAUSED");
  state = (await kernel.execute(envelope(kernel, state, "host", "HANDOVER_HOST", { to: "AI" }), hostContext)).state;
  state = (await kernel.execute(envelope(kernel, state, "p1", "SUBMIT_QUESTION", { question: "林舟是夜班保安吗" }), playerContext)).state;
  assert.equal(state.status, "PLAYING");
});

test("question normalization removes punctuation and case", () => {
  assert.equal(normalizeQuestion("  林舟是保安吗？ "), "林舟是保安吗");
});
