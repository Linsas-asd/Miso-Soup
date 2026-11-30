import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { CommandRepository, GameRepository, StoredCommand } from "../../../packages/domain/src/game.ts";
import type { GameState } from "../../../packages/domain/src/game.ts";

abstract class JsonFileRepository<T> {
  private readonly values = new Map<string, T>();
  private queue: Promise<void> = Promise.resolve();
  private loaded = false;
  private readonly filePath: string;

  protected constructor(filePath: string) { this.filePath = filePath; }

  protected async load(): Promise<Map<string, T>> {
    if (this.loaded) return this.values;
    try {
      const parsed: unknown = JSON.parse(await readFile(this.filePath, "utf8"));
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (typeof entry === "object" && entry !== null && "key" in entry && "value" in entry && typeof entry.key === "string") this.values.set(entry.key, entry.value as T);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    this.loaded = true;
    return this.values;
  }

  protected async read(key: string): Promise<T | undefined> {
    return (await this.load()).get(key);
  }

  protected async write(key: string, value: T): Promise<void> {
    const operation = this.queue.then(async () => {
      await this.load();
      this.values.set(key, structuredClone(value));
      await mkdir(dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.tmp`;
      await writeFile(temporary, JSON.stringify([...this.values].map(([entryKey, entryValue]) => ({ key: entryKey, value: entryValue }))), "utf8");
      await rename(temporary, this.filePath);
    });
    this.queue = operation.catch(() => undefined);
    await operation;
  }
}

export class FileGameRepository extends JsonFileRepository<GameState> implements GameRepository {
  constructor(filePath: string) { super(filePath); }
  async get(gameId: string): Promise<GameState | undefined> { return this.read(gameId); }
  async put(state: GameState): Promise<void> { return this.write(state.gameId, state); }
}

export class FileCommandRepository extends JsonFileRepository<StoredCommand> implements CommandRepository {
  constructor(filePath: string) { super(filePath); }
  async get(commandId: string): Promise<StoredCommand | undefined> { return this.read(commandId); }
  async put(commandId: string, result: StoredCommand): Promise<void> { return this.write(commandId, result); }
}
