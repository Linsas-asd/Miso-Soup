import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parsePublishedPuzzleDocument, publicPuzzle, PUBLISHED_PUZZLES_FILENAME, validatePuzzle } from "../../../packages/domain/src/index.ts";
import type { AdminAuditEntry } from "../../../packages/admin-contracts/src/index.ts";
import type { PuzzlePackage } from "../../../packages/domain/src/types.ts";

export interface AdminRepository {
  init(): Promise<void>;
  listPuzzles(): Promise<PuzzlePackage[]>;
  getPuzzle(id: string): Promise<PuzzlePackage | undefined>;
  savePuzzle(puzzle: PuzzlePackage): Promise<void>;
  listAudit(limit?: number): Promise<AdminAuditEntry[]>;
  appendAudit(entry: AdminAuditEntry): Promise<void>;
}

export class MemoryAdminRepository implements AdminRepository {
  private readonly puzzles = new Map<string, PuzzlePackage>();
  private readonly audit: AdminAuditEntry[] = [];

  async init(): Promise<void> {}

  async listPuzzles(): Promise<PuzzlePackage[]> {
    return structuredClone([...this.puzzles.values()].sort((a, b) => a.id.localeCompare(b.id)));
  }

  async getPuzzle(id: string): Promise<PuzzlePackage | undefined> {
    const puzzle = this.puzzles.get(id);
    return puzzle ? structuredClone(puzzle) : undefined;
  }

  async savePuzzle(puzzle: PuzzlePackage): Promise<void> {
    this.puzzles.set(puzzle.id, structuredClone(puzzle));
  }

  async listAudit(limit = 100): Promise<AdminAuditEntry[]> {
    return structuredClone(this.audit.slice(0, Math.max(0, limit)));
  }

  async appendAudit(entry: AdminAuditEntry): Promise<void> {
    this.audit.unshift(structuredClone(entry));
  }
}

function isAuditEntry(value: unknown): value is AdminAuditEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Partial<AdminAuditEntry>;
  return typeof entry.id === "string" && typeof entry.at === "string" && Number.isFinite(Date.parse(entry.at))
    && typeof entry.actor?.id === "string" && typeof entry.actor?.email === "string"
    && entry.object?.type === "puzzle" && typeof entry.object.id === "string" && Number.isInteger(entry.object.version)
    && typeof entry.action === "string" && typeof entry.reason === "string" && typeof entry.traceId === "string";
}

async function atomicJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, filePath);
}

export class FileAdminRepository implements AdminRepository {
  private readonly puzzles = new Map<string, PuzzlePackage>();
  private readonly audit: AdminAuditEntry[] = [];
  private queue: Promise<void> = Promise.resolve();
  private loadPromise?: Promise<void>;

  readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  private load(): Promise<void> {
    this.loadPromise ??= this.loadNow();
    return this.loadPromise;
  }

  private async loadNow(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(resolve(this.dataDir, "puzzles.json"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("Admin puzzles.json must contain an array");
    for (const value of parsed) {
      const status = typeof value === "object" && value !== null && "status" in value ? value.status : undefined;
      const result = validatePuzzle(value, { profile: status === "PUBLISHED" ? "publish" : "draft" });
      if (!result.ok || !result.value) throw new Error("Admin puzzles.json contains an invalid puzzle");
      if (this.puzzles.has(result.value.id)) throw new Error(`Duplicate admin puzzle: ${result.value.id}`);
      this.puzzles.set(result.value.id, structuredClone(result.value));
    }
    try {
      const lines = (await readFile(resolve(this.dataDir, "audit.jsonl"), "utf8")).split("\n").filter(Boolean);
      for (const line of lines) {
        const entry: unknown = JSON.parse(line);
        if (!isAuditEntry(entry)) throw new Error("Invalid admin audit entry");
        this.audit.push(entry);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  async init(): Promise<void> {
    await this.load();
    await this.persistPublished();
  }

  private async persistPublished(): Promise<void> {
    const puzzles = [...this.puzzles.values()]
      .filter((puzzle) => puzzle.status === "PUBLISHED")
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(publicPuzzle);
    const document = { schemaVersion: 1 as const, puzzles };
    parsePublishedPuzzleDocument(document);
    await atomicJson(resolve(this.dataDir, PUBLISHED_PUZZLES_FILENAME), document);
  }

  async listPuzzles(): Promise<PuzzlePackage[]> {
    await this.load();
    return structuredClone([...this.puzzles.values()].sort((a, b) => a.id.localeCompare(b.id)));
  }

  async getPuzzle(id: string): Promise<PuzzlePackage | undefined> {
    await this.load();
    const puzzle = this.puzzles.get(id);
    return puzzle ? structuredClone(puzzle) : undefined;
  }

  async savePuzzle(puzzle: PuzzlePackage): Promise<void> {
    const operation = this.queue.then(async () => {
      await this.load();
      const previous = this.puzzles.get(puzzle.id);
      this.puzzles.set(puzzle.id, structuredClone(puzzle));
      try {
        await atomicJson(resolve(this.dataDir, "puzzles.json"), [...this.puzzles.values()]);
        await this.persistPublished();
      } catch (error) {
        if (previous) this.puzzles.set(puzzle.id, previous);
        else this.puzzles.delete(puzzle.id);
        throw error;
      }
    });
    this.queue = operation.catch(() => undefined);
    await operation;
  }

  async listAudit(limit = 100): Promise<AdminAuditEntry[]> {
    await this.load();
    return structuredClone(this.audit.slice().reverse().slice(0, Math.max(0, limit)));
  }

  async appendAudit(entry: AdminAuditEntry): Promise<void> {
    const operation = this.queue.then(async () => {
      await this.load();
      await mkdir(this.dataDir, { recursive: true });
      await appendFile(resolve(this.dataDir, "audit.jsonl"), `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
      this.audit.push(structuredClone(entry));
    });
    this.queue = operation.catch(() => undefined);
    await operation;
  }
}
