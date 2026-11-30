import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalApi, type LocalApiOptions } from "../src/server.ts";
import { FileCommandRepository, FileGameRepository } from "../src/persistence.ts";
import { builtInPuzzles } from "../src/builtin-puzzles.ts";
import { samplePuzzle } from "../../../packages/domain/src/index.ts";
import type { GameState } from "../../../packages/domain/src/game.ts";

async function withServer(run: (base: string) => Promise<void>, options: LocalApiOptions = {}): Promise<void> {
  const api = createLocalApi(options);
  await new Promise<void>((resolve) => api.server.listen(0, "127.0.0.1", resolve));
  const address = api.server.address();
  assert.ok(address && typeof address !== "string");
  try { await run(`http://127.0.0.1:${address.port}`); }
  finally { await api.close(); }
}

async function request(base: string, path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${base}${path}`, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
}

function commandBody(command: Record<string, unknown>, expectedVersion: number, commandId: string): string {
  return JSON.stringify({ ...command, commandId, expectedVersion, createdAt: "2026-11-30T00:00:00.000Z" });
}

async function expectStatus(response: Response, status: number): Promise<void> {
  assert.equal(response.status, status, response.status === status ? "" : await response.text());
}

async function createGame(base: string, puzzleId = samplePuzzle.id): Promise<{ id: string; version: number }> {
  const response = await request(base, "/api/games", { method: "POST", body: JSON.stringify({ puzzleId, displayName: "测试玩家" }) });
  await expectStatus(response, 201);
  const body = await response.json() as { data: { state: { gameId: string; version: number }; puzzle: Record<string, unknown> } };
  assert.equal("solution" in body.data.puzzle, false);
  assert.equal("factGraph" in body.data.puzzle, false);
  return { id: body.data.state.gameId, version: body.data.state.version };
}

test("health and public puzzle endpoints expose the catalog without hidden content", async () => {
  await withServer(async (base) => {
    assert.equal((await request(base, "/api/health")).status, 200);
    const response = await request(base, "/api/puzzles");
    const text = await response.text();
    await expectStatus(response, 200);
    assert.equal(text.includes(samplePuzzle.solution), false);
    assert.equal(text.includes("factGraph"), false);
    const body = JSON.parse(text) as { data: { id: string; suggestedQuestions: string[] }[] };
    assert.deepEqual(body.data.map((puzzle) => puzzle.id), builtInPuzzles.map((puzzle) => puzzle.id));
    assert.ok(body.data.every((puzzle) => puzzle.suggestedQuestions.length > 0));
  });
});

test("solo command flow reaches reveal and returns review only after reveal", async () => {
  await withServer(async (base) => {
    const game = await createGame(base);
    const blocked = await request(base, `/api/games/${game.id}/reveal`);
    assert.equal(blocked.status, 400);
    for (const [index, question] of ["林舟是夜班保安吗", "雨伞里有录音设备吗"].entries()) {
      const response = await request(base, `/api/games/${game.id}/commands`, { method: "POST", body: commandBody({ type: "SUBMIT_QUESTION", question }, game.version + index, `question_${index}`) });
      await expectStatus(response, 200);
    }
    const final = await request(base, `/api/games/${game.id}/commands`, { method: "POST", body: commandBody({ type: "SUBMIT_FINAL_ANSWER", answer: "林舟是夜班保安，老板长期要挟他。雨伞里有录音设备，林舟锁门保存证据并报警。" }, 2, "final_answer") });
    await expectStatus(final, 200);
    const reveal = await request(base, `/api/games/${game.id}/reveal`);
    assert.equal(reveal.status, 200);
    const body = await reveal.json() as { data: { solution: string; result: string } };
    assert.equal(body.data.solution, samplePuzzle.solution);
    assert.equal(body.data.result, "WIN");
  });
});

test("second puzzle is selectable and playable through the same rules API", async () => {
  await withServer(async (base) => {
    const puzzle = builtInPuzzles[1];
    assert.ok(puzzle);
    const game = await createGame(base, puzzle.id);
    const questions = ["丈夫已经去世", "母亲患有阿尔茨海默病", "母亲叫出了女儿的乳名", "女儿选择陪伴母亲"];
    for (const [index, question] of questions.entries()) {
      const response = await request(base, `/api/games/${game.id}/commands`, { method: "POST", body: commandBody({ type: "SUBMIT_QUESTION", question: `${question}吗` }, index, `chair_question_${index}`) });
      await expectStatus(response, 200);
    }
    const final = await request(base, `/api/games/${game.id}/commands`, { method: "POST", body: commandBody({ type: "SUBMIT_FINAL_ANSWER", answer: "母亲患阿尔茨海默病，记忆停留在过去。她等待丈夫生前习惯的位置，保留丈夫的摇椅和旧锁，把女儿认成别人。女儿选择陪伴母亲，保护她的记忆。" }, 4, "chair_final_answer") });
    await expectStatus(final, 200);
    const reveal = await request(base, `/api/games/${game.id}/reveal`);
    assert.equal(reveal.status, 200);
    const body = await reveal.json() as { data: { solution: string; result: string; keyEyes: { hit: boolean }[] } };
    assert.equal(body.data.solution, puzzle.solution);
    assert.equal(body.data.result, "WIN");
    assert.ok(body.data.keyEyes.every((eye) => eye.hit));
  });
});

test("stale commands conflict and exact retries remain idempotent", async () => {
  await withServer(async (base) => {
    const game = await createGame(base);
    const payload = commandBody({ type: "REQUEST_HINT" }, 0, "hint_command");
    const first = await request(base, `/api/games/${game.id}/commands`, { method: "POST", body: payload });
    const duplicate = await request(base, `/api/games/${game.id}/commands`, { method: "POST", body: payload });
    assert.equal((await duplicate.json() as { data: { duplicate: boolean } }).data.duplicate, true);
    const stale = await request(base, `/api/games/${game.id}/commands`, { method: "POST", body: commandBody({ type: "REQUEST_HINT" }, 0, "stale_command") });
    assert.equal(stale.status, 409);
    assert.equal(first.status, 200);
  });
});

test("a committed command is recovered when a crash leaves the game snapshot behind", async () => {
  const directory = await mkdtemp(join(tmpdir(), "turtle-soup-recovery-test-"));
  const games = join(directory, "games.json");
  const commands = join(directory, "commands.json");
  try {
    let gameId = "";
    const payload = commandBody({ type: "REQUEST_HINT" }, 0, "crash_hint");
    await withServer(async (base) => {
      const game = await createGame(base);
      gameId = game.id;
      await expectStatus(await request(base, `/api/games/${game.id}/commands`, { method: "POST", body: payload }), 200);
    }, { games: new FileGameRepository(games), commands: new FileCommandRepository(commands) });
    await writeFile(games, "[]", "utf8");
    await withServer(async (base) => {
      const state = await request(base, `/api/games/${gameId}`);
      await expectStatus(state, 200);
      const body = await state.json() as { data: { state: { version: number; revealedHints: unknown[] } } };
      assert.equal(body.data.state.version, 1);
      assert.equal(body.data.state.revealedHints.length, 1);
      const duplicate = await request(base, `/api/games/${gameId}/commands`, { method: "POST", body: payload });
      await expectStatus(duplicate, 200);
      assert.equal((await duplicate.json() as { data: { duplicate: boolean } }).data.duplicate, true);
    }, { games: new FileGameRepository(games, new FileCommandRepository(commands)), commands: new FileCommandRepository(commands) });
    const saved = JSON.parse(await readFile(games, "utf8")) as { value: { version: number } }[];
    assert.equal(saved[0]?.value.version, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a failed game snapshot write is repaired before an idempotent retry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "turtle-soup-write-recovery-test-"));
  const gamesPath = join(directory, "games.json");
  const commandsPath = join(directory, "commands.json");
  const commands = new FileCommandRepository(commandsPath);
  class FailNextSnapshot extends FileGameRepository {
    failNext = false;
    override async put(state: GameState): Promise<void> {
      if (this.failNext) { this.failNext = false; throw new Error("simulated snapshot write failure"); }
      await super.put(state);
    }
  }
  try {
    const games = new FailNextSnapshot(gamesPath, commands);
    let gameId = "";
    const payload = commandBody({ type: "REQUEST_HINT" }, 0, "retry_after_write_failure");
    await withServer(async (base) => {
      const game = await createGame(base);
      gameId = game.id;
      games.failNext = true;
      const failed = await request(base, `/api/games/${game.id}/commands`, { method: "POST", body: payload });
      assert.equal(failed.status, 500);
      const retry = await request(base, `/api/games/${game.id}/commands`, { method: "POST", body: payload });
      await expectStatus(retry, 200);
      assert.equal((await retry.json() as { data: { duplicate: boolean; state: { version: number } } }).data.duplicate, true);
      const state = await request(base, `/api/games/${game.id}`);
      const body = await state.json() as { data: { state: { version: number } } };
      assert.equal(body.data.state.version, 1);
    }, { games, commands });
    assert.ok(gameId);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("API rejects host-only commands, invalid JSON and disallowed origins", async () => {
  await withServer(async (base) => {
    const game = await createGame(base);
    const forbidden = await request(base, `/api/games/${game.id}/commands`, { method: "POST", body: commandBody({ type: "ANSWER_QUESTION" }, 0, "host_forbidden") });
    assert.equal(forbidden.status, 400);
    const invalid = await request(base, "/api/games", { method: "POST", body: "{" });
    assert.equal(invalid.status, 400);
    const origin = await fetch(`${base}/api/health`, { headers: { Origin: "https://example.com" } });
    assert.equal(origin.status, 400);
  }, { webOrigin: "http://127.0.0.1:5173" });
});

test("game and command repositories persist across API restarts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "turtle-soup-test-"));
  const games = join(directory, "games.json");
  const commands = join(directory, "commands.json");
  try {
    let gameId = "";
    await withServer(async (base) => {
      const game = await createGame(base);
      gameId = game.id;
      const hint = await request(base, `/api/games/${game.id}/commands`, { method: "POST", body: commandBody({ type: "REQUEST_HINT" }, 0, "persisted_hint") });
      await expectStatus(hint, 200);
    }, { games: new FileGameRepository(games), commands: new FileCommandRepository(commands) });
    await withServer(async (base) => {
      const state = await request(base, `/api/games/${gameId}`);
      await expectStatus(state, 200);
      const body = await state.json() as { data: { state: { version: number; revealedHints: unknown[] } } };
      assert.equal(body.data.state.version, 1);
      assert.equal(body.data.state.revealedHints.length, 1);
      const duplicate = await request(base, `/api/games/${gameId}/commands`, { method: "POST", body: commandBody({ type: "REQUEST_HINT" }, 0, "persisted_hint") });
      await expectStatus(duplicate, 200);
      assert.equal((await duplicate.json() as { data: { duplicate: boolean } }).data.duplicate, true);
    }, { games: new FileGameRepository(games), commands: new FileCommandRepository(commands) });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
