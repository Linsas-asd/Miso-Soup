import assert from "node:assert/strict";
import test from "node:test";
import { LocalPolicyHost, MemoryCommandRepository, MemoryGameRepository, RuleKernel, validatePuzzle } from "../src/index.ts";
import { extraPuzzles } from "../../../services/local-api/src/extra-puzzles.ts";
import { samplePuzzle } from "../src/sample-puzzle.ts";
import { builtInPuzzles } from "../../../services/local-api/src/builtin-puzzles.ts";
import type { GameCommand, GameState, PublicGameState } from "../src/game.ts";
import { publicState } from "../src/game.ts";

function command(state: PublicGameState, type: GameCommand["type"], payload: Record<string, unknown>): GameCommand {
  return { commandId: `cmd_${state.version}_${type}`, gameId: state.gameId, actorId: "player", expectedVersion: state.version, createdAt: "2026-11-30T00:00:00.000Z", type, ...payload } as GameCommand;
}

test("V0.2 vocabulary is fixed and PARTIAL is rejected by the new schema", async () => {
  const invalid = structuredClone(samplePuzzle) as unknown as Record<string, unknown>;
  const policies = invalid.questionPolicies as { expectedAnswer: string }[];
  policies[0]!.expectedAnswer = "PARTIAL";
  assert.ok(validatePuzzle(invalid, { profile: "publish" }).issues.some((issue) => issue.code === "ENUM"));

  const puzzle = extraPuzzles[0]!;
  const kernel = new RuleKernel(new Map([[puzzle.id, puzzle]]), new LocalPolicyHost(puzzle), new MemoryGameRepository(), new MemoryCommandRepository(), { questionValidator: { validate: (question) => question.trim() ? { ok: true } : { ok: false, code: "EMPTY_QUESTION", message: "empty" } } });
  let state = await kernel.createGame({ gameId: "vocabulary", ownerId: "player", puzzle, playMode: "SOLO", hostKind: "AI", hostPlayerId: "player", hostDisplayName: "玩家", now: "2026-11-30T00:00:00.000Z" });
  assert.equal(state.turnDeadlineAt, undefined);
  for (const [index, question] of ["老人夜间看不清吗", "最后一盏灯是红色的吗", "当天正在下雨吗", "老人是来借钱的吗"].entries()) {
    state = (await kernel.execute(command(state, "SUBMIT_QUESTION", { question }), { role: "PLAYER" })).state;
    assert.equal(state.answers.at(-1)?.displayAnswer, ["是", "无法判断", "不重要", "否"][index]);
    assert.equal(state.turnDeadlineAt, undefined);
  }
  await assert.rejects(kernel.execute(command(state, "PASS_TURN", {}), { role: "PLAYER" }), /单人模式不限时/);
});

test("legacy PARTIAL history is preserved but never counted as a V0.2 formal decision", () => {
  const puzzle = extraPuzzles[0]!;
  const state: GameState = { gameId: "legacy", ownerId: "player", puzzleId: puzzle.id, puzzleVersion: 1, mode: "classic", playMode: "SOLO", status: "PLAYING", version: 1, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z", players: [], host: { kind: "AI", connected: true }, turnSeconds: 60, answers: [{ questionId: "old_1", playerId: "player", question: "旧问题", outcome: "PARTIAL", displayAnswer: "是也不是", answeredAt: "2026-11-01T00:00:00.000Z", needsReview: true, formal: true }], hintLevel: 0, hitEyeIds: [], flags: { paused: false, hostHandoverRequired: false, aiDegraded: false, waitingForPlayers: false } };
  const answer = publicState(state, puzzle).answers[0];
  assert.equal(answer?.outcome, "PARTIAL");
  assert.equal(answer?.displayAnswer, "是也不是");
  assert.equal(answer?.formal, false);
});

test("all seven built-in puzzles pass publication validation and carry regression cases", () => {
  assert.equal(builtInPuzzles.length, 7);
  assert.equal(builtInPuzzles.filter((item) => item.metadata.isTutorial).length, 1);
  for (const puzzle of builtInPuzzles) {
    const result = validatePuzzle(puzzle, { profile: "publish" });
    assert.equal(result.ok, true, `${puzzle.title}: ${JSON.stringify(result.issues)}`);
    assert.ok(puzzle.questionPolicies.length >= 20);
    assert.ok(puzzle.testCases.length >= 20);
  }
});
