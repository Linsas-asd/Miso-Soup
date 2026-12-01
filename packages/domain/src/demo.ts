import { RuleKernel } from "./rule-kernel.ts";
import { LocalPolicyHost } from "./host-strategy.ts";
import { MemoryCommandRepository, MemoryGameRepository } from "./repositories.ts";
import { samplePuzzle } from "./sample-puzzle.ts";
import type { CommandContext, GameCommand } from "./game.ts";
import { DomainError } from "./errors.ts";

const games = new MemoryGameRepository();
const commands = new MemoryCommandRepository();
const kernel = new RuleKernel(new Map([[`${samplePuzzle.id}:${samplePuzzle.version}`, samplePuzzle]]), new LocalPolicyHost(samplePuzzle), games, commands);
const now = "2026-11-30T00:00:00.000Z";
const player = "player_demo";
const context: CommandContext = { role: "PLAYER", now };
let version = 0;
let commandNumber = 0;
let lastCommand: GameCommand | undefined;

async function run(type: GameCommand["type"], payload: Record<string, unknown> = {}): Promise<void> {
  commandNumber += 1;
  lastCommand = { commandId: `cmd_${commandNumber}`, gameId: "game_demo", actorId: player, expectedVersion: version, createdAt: now, type, ...payload } as GameCommand;
  const result = await kernel.execute(lastCommand, context);
  version = result.state.version;
  console.log(`${type}: v${version}, status=${result.state.status}${result.decision ? `, answer=${result.decision}` : ""}`);
}

await kernel.createGame({ gameId: "game_demo", ownerId: player, puzzle: samplePuzzle, playMode: "SOLO", hostKind: "AI", hostPlayerId: player, hostDisplayName: "测试玩家", now });
await run("SUBMIT_QUESTION", { question: "林舟是这家公司的夜班保安吗" });
await run("SUBMIT_QUESTION", { question: "相关雨伞里有录音设备吗" });
await run("REQUEST_HINT");
await run("SUBMIT_FINAL_ANSWER", { answer: "林舟是夜班保安。老板长期要挟他，雨伞里藏着录音设备。林舟锁门保存证据并报警。" });
if (!lastCommand) throw new Error("Demo did not execute a command");
const replay = await kernel.execute(lastCommand, context);
console.log(`duplicate=${replay.duplicate}, status=${replay.state.status}`);
try {
  await kernel.execute({ commandId: "cmd_stale", gameId: "game_demo", actorId: player, expectedVersion: 0, createdAt: now, type: "REQUEST_HINT" }, context);
} catch (error) {
  if (error instanceof DomainError) console.log(`stale command rejected: ${error.code}`);
}
