import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileGameRepository } from "../src/persistence.ts";
import { MemoryGameRepository } from "../../../packages/domain/src/repositories.ts";
import type { GameState } from "../../../packages/domain/src/game.ts";

function state(version: number): GameState {
  return { gameId: "game_saved", ownerId: "local_player", puzzleId: "puz_locked_recorder", puzzleVersion: 1, mode: "classic", playMode: "SOLO", status: "PLAYING", version, createdAt: "2026-11-30T00:00:00.000Z", updatedAt: "2026-11-30T00:00:00.000Z", players: [], host: { kind: "AI", connected: true }, turnSeconds: 60, answers: [], hintLevel: version, hitEyeIds: [], flags: { paused: false, hostHandoverRequired: false, aiDegraded: false, waitingForPlayers: false } };
}

test("save keeps a previous valid backup and refuses to overwrite corruption", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mitang-save-"));
  const file = join(directory, "games.json");
  try {
    const first = new FileGameRepository(file);
    await first.put(state(1));
    await first.put(state(2));
    assert.equal((await new FileGameRepository(file).get("game_saved"))?.version, 2);
    await writeFile(file, "{broken", "utf8");
    const damaged = new FileGameRepository(file);
    assert.equal((await damaged.health()).ok, false);
    assert.equal((await damaged.health()).hasBackup, true);
    await assert.rejects(damaged.put(state(3)), /存档已损坏/);
    await damaged.recoverFromBackup();
    assert.equal((await damaged.health()).ok, true);
    assert.equal((await damaged.get("game_saved"))?.version, 1);
    await damaged.clear();
    assert.equal(await damaged.get("game_saved"), undefined);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), []);
    await assert.rejects(access(`${file}.bak`), { code: "ENOENT" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
