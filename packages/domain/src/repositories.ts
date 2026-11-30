import type { CommandRepository, GameRepository } from "./game.ts";

export class MemoryCommandRepository implements CommandRepository {
  private readonly commands = new Map<string, import("./game.ts").StoredCommand>();

  async get(commandId: string) { return this.commands.get(commandId); }
  async put(commandId: string, result: import("./game.ts").StoredCommand) { this.commands.set(commandId, result); }
}

export class MemoryGameRepository implements GameRepository {
  private readonly games = new Map<string, import("./game.ts").GameState>();

  async get(gameId: string) { return this.games.get(gameId); }
  async put(state: import("./game.ts").GameState) { this.games.set(state.gameId, structuredClone(state)); }
  async delete(gameId: string) { this.games.delete(gameId); }
}
