import assert from "node:assert/strict";
import test from "node:test";
import { autoCheckPuzzle, LocalPolicyHost, MemoryCommandRepository, MemoryGameRepository, RuleKernel, validatePuzzle } from "../src/index.ts";
import { PolicyQuestionValidator } from "../src/host-strategy.ts";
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
  const kernel = new RuleKernel(new Map([[`${puzzle.id}:${puzzle.version}`, puzzle]]), new LocalPolicyHost(puzzle), new MemoryGameRepository(), new MemoryCommandRepository(), { questionValidator: { validate: (question) => question.trim() ? { ok: true } : { ok: false, code: "EMPTY_QUESTION", message: "empty" } } });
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

test("all fifteen built-in puzzles pass publication validation and carry regression cases", () => {
  assert.equal(builtInPuzzles.length, 15);
  assert.equal(builtInPuzzles.filter((item) => item.metadata.isTutorial).length, 1);
  for (const puzzle of builtInPuzzles) {
    const result = validatePuzzle(puzzle, { profile: "publish" });
    assert.equal(result.ok, true, `${puzzle.title}: ${JSON.stringify(result.issues)}`);
    assert.ok(puzzle.questionPolicies.length >= 20);
    assert.ok(puzzle.testCases.length >= 20);
  }
});

test("all built-in puzzles pass narrative, causal and standard-test automatic checks", async () => {
  for (const puzzle of builtInPuzzles) {
    assert.deepEqual(await autoCheckPuzzle(puzzle), [], puzzle.title);
    assert.deepEqual(new Set(puzzle.questionPolicies.map((policy) => policy.expectedAnswer)), new Set(["YES", "NO", "UNDETERMINED", "IRRELEVANT"]), puzzle.title);
    const categories = new Set(puzzle.testCases.map((test) => test.category));
    for (const category of ["synonym", "negation", "wrong_answer", "ambiguous", "compound", "irrelevant"] as const) assert.ok(categories.has(category), `${puzzle.title}: ${category}`);
  }
});

test("every built-in policy example returns its declared formal answer", async () => {
  for (const puzzle of builtInPuzzles) {
    const host = new LocalPolicyHost(puzzle, new PolicyQuestionValidator());
    for (const policy of puzzle.questionPolicies) {
      for (const question of policy.examples) {
        const answer = await host.answerQuestion({ gameId: "policy-regression", questionId: `${policy.id}-${question}`, question, puzzle, previousAnswers: [] });
        assert.equal(answer.outcome, policy.expectedAnswer, `${puzzle.title}: ${question}`);
        assert.deepEqual(answer.evidenceFactIds, policy.evidenceFactIds);
      }
    }
  }
});

test("built-in hint ladders are reachable and canonical solutions pass while surfaces do not", async () => {
  for (const puzzle of builtInPuzzles) {
    assert.ok(puzzle.hints.reduce((total, hint) => total + hint.cost, 0) <= 3, `${puzzle.title}: hint cost exceeds solo budget`);
    const host = new LocalPolicyHost(puzzle);
    const solution = await host.scoreFinalAnswer({ gameId: "solution-regression", answer: puzzle.solution, puzzle, alreadyHitEyeIds: [] });
    assert.equal(solution.passed, true, `${puzzle.title}: canonical solution missed ${puzzle.eyes.filter((eye) => !solution.matchedEyeIds.includes(eye.id)).map((eye) => eye.id).join(", ")}`);
    const surface = await host.scoreFinalAnswer({ gameId: "surface-regression", answer: puzzle.surface, puzzle, alreadyHitEyeIds: [] });
    assert.equal(surface.passed, false, `${puzzle.title}: surface alone must not win`);
  }
});

test("V0.2.1 fixes lock direction and reviewed narrative contradictions", async () => {
  const cases: [string, string, string][] = [
    ["puz_locked_recorder", "办公室门被从外面锁住", "否"],
    ["puz_locked_recorder", "办公室门被老板从内侧反锁", "是"],
    ["puz_empty_rocking_chair", "母亲把女儿认成了丈夫", "否"],
    ["puz_empty_rocking_chair", "母亲把女儿认成了年轻时的自己", "是"],
    ["puz_elevator_13", "邻居想购买这个按钮", "无法判断"],
    ["puz_midnight_bakery", "老板是医院医生", "无法判断"],
    ["puz_midnight_bakery", "面包标价一百元", "否"],
    ["puz_last_train", "爷爷提前坐上了返程车", "是"],
    ["puz_last_train", "爷爷生病住院", "无法判断"],
  ];
  for (const [puzzleId, question, expected] of cases) {
    const puzzle = builtInPuzzles.find((item) => item.id === puzzleId)!;
    const host = new LocalPolicyHost(puzzle);
    const answer = await host.answerQuestion({ gameId: "semantic-regression", questionId: question, question, puzzle, previousAnswers: [] });
    assert.equal(answer.outcome, expected === "是" ? "YES" : expected === "否" ? "NO" : expected === "无法判断" ? "UNDETERMINED" : "IRRELEVANT", `${puzzle.title}: ${question}`);
  }
  for (const id of ["puz_locked_recorder", "puz_empty_rocking_chair"]) {
    const puzzle = builtInPuzzles.find((item) => item.id === id)!;
    assert.deepEqual(new Set(puzzle.questionPolicies.map((policy) => policy.expectedAnswer)), new Set(["YES", "NO", "UNDETERMINED", "IRRELEVANT"]));
  }
  const elevator = builtInPuzzles.find((item) => item.id === "puz_elevator_13")!;
  assert.ok(elevator.surface.includes("星星"));
  assert.ok(!elevator.surface.includes("女儿的名字"));
  assert.ok(!elevator.eyes.flatMap((eye) => eye.answerAnchors).includes("雨天不打伞"));
});
