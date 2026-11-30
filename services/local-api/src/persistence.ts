import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { CommandRepository, GameRepository, StoredCommand } from "../../../packages/domain/src/game.ts";
import type { GameState } from "../../../packages/domain/src/game.ts";

export interface StorageHealth { ok: boolean; error?: string; hasBackup: boolean; }

abstract class JsonFileRepository<T> {
  private readonly values = new Map<string, T>();
  private queue: Promise<void> = Promise.resolve();
  private loaded = false;
  private loadError?: string;
  private backupAvailable = false;
  private readonly filePath: string;
  private readonly validate: (value: unknown) => value is T;

  protected constructor(filePath: string, validate: (value: unknown) => value is T) { this.filePath = filePath; this.validate = validate; }

  protected async load(): Promise<Map<string, T>> {
    if (this.loaded) return this.values;
    try {
      const parsed: unknown = JSON.parse(await readFile(this.filePath, "utf8"));
      if (!Array.isArray(parsed)) throw new Error("存档根节点必须是数组");
      for (const entry of parsed) {
        if (typeof entry !== "object" || entry === null || !("key" in entry) || !("value" in entry) || typeof entry.key !== "string" || !this.validate(entry.value)) throw new Error("存档条目结构无效");
        this.values.set(entry.key, entry.value);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.loadError = error instanceof Error ? error.message : String(error);
    }
    try { await readFile(`${this.filePath}.bak`, "utf8"); this.backupAvailable = true; } catch { this.backupAvailable = false; }
    this.loaded = true;
    return this.values;
  }

  protected async read(key: string): Promise<T | undefined> { return (await this.load()).get(key); }

  protected async write(key: string, value: T): Promise<void> {
    const operation = this.queue.then(async () => {
      await this.load();
      if (this.loadError) throw new Error("存档已损坏，请先恢复备份或清空存档");
      this.values.set(key, structuredClone(value));
      await mkdir(dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.tmp`;
      await writeFile(temporary, JSON.stringify([...this.values].map(([entryKey, entryValue]) => ({ key: entryKey, value: entryValue }))), "utf8");
      try { await copyFile(this.filePath, `${this.filePath}.bak`); this.backupAvailable = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      await rename(temporary, this.filePath);
    });
    this.queue = operation.catch(() => undefined);
    await operation;
  }

  async health(): Promise<StorageHealth> { await this.load(); return { ok: !this.loadError, ...(this.loadError ? { error: this.loadError } : {}), hasBackup: this.backupAvailable }; }

  async recoverFromBackup(): Promise<void> {
    const operation = this.queue.then(async () => {
      await readFile(`${this.filePath}.bak`, "utf8");
      await rename(`${this.filePath}.bak`, this.filePath);
      this.values.clear(); this.loaded = false; this.loadError = undefined; this.backupAvailable = false;
      await this.load();
      if (this.loadError) throw new Error("备份也无法读取，请清空存档后重新开始");
    });
    this.queue = operation.catch(() => undefined);
    await operation;
  }

  async clear(): Promise<void> {
    const operation = this.queue.then(async () => {
      await this.load();
      this.values.clear();
      await mkdir(dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.tmp`;
      await writeFile(temporary, "[]", "utf8");
      await rename(temporary, this.filePath);
      await rm(`${this.filePath}.bak`, { force: true });
      this.loadError = undefined; this.backupAvailable = false;
    });
    this.queue = operation.catch(() => undefined);
    await operation;
  }
}

function isGameState(value: unknown): value is GameState {
  if (typeof value !== "object" || value === null) return false;
  const state = value as Partial<GameState>;
  return typeof state.gameId === "string" && typeof state.puzzleId === "string" && typeof state.version === "number" && Array.isArray(state.answers) && Array.isArray(state.players);
}

function isStoredCommand(value: unknown): value is StoredCommand {
  return typeof value === "object" && value !== null && typeof (value as Partial<StoredCommand>).gameId === "string" && typeof (value as Partial<StoredCommand>).requestHash === "string" && typeof (value as Partial<StoredCommand>).result === "object";
}

export class FileGameRepository extends JsonFileRepository<GameState> implements GameRepository {
  private recovery?: Promise<void>;
  private readonly commands?: FileCommandRepository;

  constructor(filePath: string, commands?: FileCommandRepository) { super(filePath, isGameState); this.commands = commands; }

  private recoverPendingCommands(): Promise<void> {
    this.recovery ??= (async () => {
      const pending = await this.commands?.committedStates() ?? [];
      for (const state of pending) {
        const current = await this.read(state.gameId);
        if (!current || current.version < state.version) await this.write(state.gameId, state);
      }
    })().catch((error: unknown) => { this.recovery = undefined; throw error; });
    return this.recovery;
  }

  async get(gameId: string): Promise<GameState | undefined> { await this.recoverPendingCommands(); return this.read(gameId); }
  async put(state: GameState): Promise<void> { await this.recoverPendingCommands(); return this.write(state.gameId, state); }
}

export class FileCommandRepository extends JsonFileRepository<StoredCommand> implements CommandRepository {
  constructor(filePath: string) { super(filePath, isStoredCommand); }
  async get(commandId: string): Promise<StoredCommand | undefined> { return this.read(commandId); }
  async put(commandId: string, result: StoredCommand): Promise<void> { return this.write(commandId, result); }
  async committedStates(): Promise<GameState[]> {
    const values = await this.load();
    return [...values.values()].flatMap((entry) => entry.state && isGameState(entry.state) ? [entry.state] : []);
  }
}
