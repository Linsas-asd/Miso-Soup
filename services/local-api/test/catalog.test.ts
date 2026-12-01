import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPublishedPuzzleCatalog, publicPuzzle } from "../../../packages/domain/src/index.ts";
import type { PuzzlePackage } from "../../../packages/domain/src/types.ts";
import { samplePuzzle } from "../../../packages/domain/src/sample-puzzle.ts";
import { createLocalApi, type LocalApi } from "../src/server.ts";
import { FilePlayableCatalogSource } from "../src/published-catalog.ts";

async function fixture(t: test.TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "turtle-v031-catalog-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const catalogPath = join(directory, "published-puzzles.json");
  const privatePath = join(directory, "private-puzzles.json");
  const source = new FilePlayableCatalogSource(catalogPath, privatePath, directory);
  let api: LocalApi | undefined;
  t.after(async () => { if (api) await api.close(); });
  async function start(puzzles: readonly PuzzlePackage[]): Promise<LocalApi> {
    await writeFixture(puzzles);
    const created = createLocalApi({ puzzles: [samplePuzzle], catalog: source });
    await new Promise<void>((resolve) => created.server.listen(0, "127.0.0.1", resolve));
    const address = created.server.address();
    assert.ok(address && typeof address !== "string");
    api = created;
    return Object.assign(created, { baseUrl: `http://127.0.0.1:${address.port}` });
  }
  async function writeFixture(active: readonly PuzzlePackage[], historical: readonly PuzzlePackage[] = active): Promise<void> {
    const catalog = createPublishedPuzzleCatalog(active.map((puzzle) => publicPuzzle(puzzle, "2026-11-30T00:00:00.000Z")), "2026-11-30T00:00:00.000Z");
    await writeFile(catalogPath, JSON.stringify(catalog));
    await writeFile(privatePath, JSON.stringify({ schemaVersion: 1, puzzles: historical }));
  }
  return { directory, catalogPath, privatePath, start, writeFixture };
}

async function request(baseUrl: string, path: string, method = "GET", body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, { method, headers: { "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, body: await response.json() as any };
}

test("published catalog validation ignores JSON property order in safe projections", async (t) => {
  const f = await fixture(t);
  const reordered: PuzzlePackage = { ...structuredClone(samplePuzzle), metadata: { themePackId: samplePuzzle.metadata.themePackId, playerCount: { ...samplePuzzle.metadata.playerCount }, estimatedMinutes: samplePuzzle.metadata.estimatedMinutes, horrorLevel: samplePuzzle.metadata.horrorLevel, ageRating: samplePuzzle.metadata.ageRating, genres: [...samplePuzzle.metadata.genres], taste: samplePuzzle.metadata.taste, difficulty: samplePuzzle.metadata.difficulty } };
  const api = await f.start([reordered]);
  const baseUrl = (api as LocalApi & { baseUrl: string }).baseUrl;
  const response = await request(baseUrl, "/api/catalog-status");
  assert.equal(response.status, 200);
  assert.equal(response.body.data.status, "live");
});

test("published catalog exposes only safe fields and creates a pinned puzzle version", async (t) => {
  const f = await fixture(t);
  const api = await f.start([samplePuzzle]);
  const baseUrl = (api as LocalApi & { baseUrl: string }).baseUrl;
  const catalog = await request(baseUrl, "/api/puzzles");
  assert.equal(catalog.status, 200);
  assert.equal(catalog.body.data.length, 1);
  const text = JSON.stringify(catalog.body);
  for (const hidden of [samplePuzzle.solution, samplePuzzle.rights.proof, "factGraph", "questionPolicies", "testCases"]) assert.equal(text.includes(hidden), false);
  for (const field of ["id", "version", "title", "surface", "authorLabel", "themePackId", "tags", "publishedAt"]) assert.ok(field in catalog.body.data[0]);
  assert.equal(catalog.body.data[0].themePackId, samplePuzzle.metadata.themePackId);
  const created = await request(baseUrl, "/api/games", "POST", { puzzleId: samplePuzzle.id, puzzleVersion: 1, displayName: "目录测试" });
  assert.equal(created.status, 201);
  assert.equal(created.body.data.state.puzzleId, samplePuzzle.id);
  assert.equal(created.body.data.state.puzzleVersion, 1);
  assert.equal((await request(baseUrl, `/api/games/${created.body.data.state.gameId}/reveal`)).status, 400);
});

test("catalog update keeps old games on v1 while new games use v2", async (t) => {
  const f = await fixture(t);
  const api = await f.start([samplePuzzle]);
  const baseUrl = (api as LocalApi & { baseUrl: string }).baseUrl;
  const first = await request(baseUrl, "/api/games", "POST", { puzzleId: samplePuzzle.id, puzzleVersion: 1, displayName: "旧版玩家" });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const v2: PuzzlePackage = { ...structuredClone(samplePuzzle), version: 2, title: "雨夜的门锁·修订", updatedAt: "2026-11-30T01:00:00.000Z" };
  await f.writeFixture([v2], [samplePuzzle, v2]);
  const second = await request(baseUrl, "/api/games", "POST", { puzzleId: samplePuzzle.id, puzzleVersion: 2, displayName: "新版玩家" });
  assert.equal(second.status, 201);
  assert.equal(second.body.data.state.puzzleVersion, 2);
  assert.equal((await request(baseUrl, "/api/games", "POST", { puzzleId: samplePuzzle.id, puzzleVersion: 1, displayName: "不能选旧版" })).status, 400);
  const oldResponse = await request(baseUrl, `/api/games/${first.body.data.state.gameId}`);
  assert.equal(oldResponse.status, 200, JSON.stringify(oldResponse.body));
  const oldState = oldResponse.body.data.state;
  const answered = await request(baseUrl, `/api/games/${first.body.data.state.gameId}/commands`, "POST", {
    type: "SUBMIT_QUESTION", question: samplePuzzle.questionPolicies[0]!.examples[0], commandId: crypto.randomUUID(), expectedVersion: oldState.version, createdAt: new Date().toISOString(),
  });
  assert.equal(answered.status, 200);
  assert.equal(answered.body.data.state.puzzleVersion, 1);
  assert.equal(answered.body.data.state.answers.at(-1).outcome, samplePuzzle.questionPolicies[0]!.expectedAnswer);
});

test("deprecation blocks new games but pinned games still complete; rollback restores selected version", async (t) => {
  const f = await fixture(t);
  const v2: PuzzlePackage = { ...structuredClone(samplePuzzle), version: 2, title: "雨夜的门锁·第二版", updatedAt: "2026-11-30T01:00:00.000Z" };
  const api = await f.start([v2]);
  const baseUrl = (api as LocalApi & { baseUrl: string }).baseUrl;
  const game = await request(baseUrl, "/api/games", "POST", { puzzleId: samplePuzzle.id, puzzleVersion: 2, displayName: "固定版本" });
  await f.writeFixture([], [samplePuzzle, v2]);
  assert.equal((await request(baseUrl, "/api/games", "POST", { puzzleId: samplePuzzle.id, displayName: "下架后" })).status, 400);
  let state = (await request(baseUrl, `/api/games/${game.body.data.state.gameId}`)).body.data.state;
  const answer = await request(baseUrl, `/api/games/${game.body.data.state.gameId}/commands`, "POST", {
    type: "SUBMIT_QUESTION", question: samplePuzzle.questionPolicies[0]!.examples[0], commandId: crypto.randomUUID(), expectedVersion: state.version, createdAt: new Date().toISOString(),
  });
  assert.equal(answer.status, 200);
  state = answer.body.data.state;
  const final = await request(baseUrl, `/api/games/${game.body.data.state.gameId}/commands`, "POST", {
    type: "SUBMIT_FINAL_ANSWER", answer: samplePuzzle.solution, commandId: crypto.randomUUID(), expectedVersion: state.version, createdAt: new Date().toISOString(),
  });
  assert.equal(final.status, 200, JSON.stringify(final.body));
  assert.equal((await request(baseUrl, `/api/games/${game.body.data.state.gameId}/reveal`)).body.data.solution, samplePuzzle.solution);
  await f.writeFixture([samplePuzzle], [samplePuzzle, v2]);
  const rolledBack = await request(baseUrl, "/api/games", "POST", { puzzleId: samplePuzzle.id, puzzleVersion: 1, displayName: "回滚后" });
  assert.equal(rolledBack.status, 201);
  assert.equal(rolledBack.body.data.state.puzzleVersion, 1);
});

test("invalid catalog retains last valid snapshot and corrupt first load falls back explicitly", async (t) => {
  const f = await fixture(t);
  const api = await f.start([samplePuzzle]);
  const baseUrl = (api as LocalApi & { baseUrl: string }).baseUrl;
  assert.equal((await request(baseUrl, "/api/puzzles")).status, 200);
  await writeFile(f.catalogPath, "broken");
  const retained = await request(baseUrl, "/api/puzzles");
  assert.equal(retained.body.data.length, 1);
  assert.equal((await request(baseUrl, "/api/catalog-status")).body.data.status, "cached");
  const directory = await mkdtemp(join(tmpdir(), "turtle-v031-fallback-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fallback = createLocalApi({ puzzles: [samplePuzzle], catalog: new FilePlayableCatalogSource(join(directory, "missing.json"), join(directory, "missing-private.json")) });
  await new Promise<void>((resolve) => fallback.server.listen(0, "127.0.0.1", resolve));
  t.after(() => fallback.close());
  const address = fallback.server.address();
  assert.ok(address && typeof address !== "string");
  const response = await request(`http://127.0.0.1:${address.port}`, "/api/catalog-status");
  assert.equal(response.body.data.status, "builtin-fallback");
  assert.equal(response.body.data.puzzleCount, 1);
  assert.match(response.body.data.message, /回退内置题库/);
});

test("private snapshots stay outside renderer API and published hash verifies on disk", async (t) => {
  const f = await fixture(t);
  const api = await f.start([samplePuzzle]);
  const baseUrl = (api as LocalApi & { baseUrl: string }).baseUrl;
  const document = JSON.parse(await readFile(f.catalogPath, "utf8")) as { catalogHash: string; puzzles: Record<string, unknown>[] };
  assert.match(document.catalogHash, /^[a-f0-9]{64}$/);
  assert.equal(document.puzzles[0]?.authorLabel, samplePuzzle.rights.author);
  const privateDocument = JSON.parse(await readFile(f.privatePath, "utf8")) as { puzzles: PuzzlePackage[] };
  assert.equal(privateDocument.puzzles[0]?.solution, samplePuzzle.solution);
  const status = await request(baseUrl, "/api/catalog-status");
  assert.equal(status.body.data.catalogHash, document.catalogHash);
  assert.equal(JSON.stringify(status.body).includes(samplePuzzle.solution), false);
});
