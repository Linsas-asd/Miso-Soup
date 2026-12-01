import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createPublishedPuzzleCatalog, parsePublishedPuzzleCatalog, publicPuzzle, validatePuzzle, type PublicPuzzle, type PublishedPuzzleCatalog } from "../../../packages/domain/src/index.ts";
import type { PuzzlePackage } from "../../../packages/domain/src/types.ts";

export interface PlayableCatalog {
  catalog: PublishedPuzzleCatalog;
  puzzles: PuzzlePackage[];
  publicPuzzles: PublicPuzzle[];
  status: "live" | "cached" | "builtin-fallback";
  message?: string;
}

export interface PlayableCatalogSource {
  load(fallback: readonly PuzzlePackage[]): Promise<PlayableCatalog>;
}

export class FilePlayableCatalogSource implements PlayableCatalogSource {
  private lastValid?: PlayableCatalog;
  private readonly catalogPath: string;
  private readonly privateStorePath: string;
  private readonly cacheDirectory?: string;

  constructor(catalogPath: string, privateStorePath: string, cacheDirectory?: string) {
    this.catalogPath = catalogPath;
    this.privateStorePath = privateStorePath;
    this.cacheDirectory = cacheDirectory;
  }

  private async read(filePath: string): Promise<unknown> {
    return JSON.parse(await readFile(filePath, "utf8")) as unknown;
  }

  private async atomicJson(filePath: string, value: unknown): Promise<void> {
    await mkdir(join(filePath, ".."), { recursive: true });
    const temporary = `${filePath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, filePath);
  }

  private async validate(catalogValue: unknown, privateDocument: unknown): Promise<PlayableCatalog> {
    const catalog = parsePublishedPuzzleCatalog(catalogValue);
    if (typeof privateDocument !== "object" || privateDocument === null || !("schemaVersion" in privateDocument) || privateDocument.schemaVersion !== 1 || !("puzzles" in privateDocument) || !Array.isArray(privateDocument.puzzles)) {
      throw new Error("Private puzzle store must contain {schemaVersion:1,puzzles:[...]}");
    }
    const privatePuzzles = privateDocument.puzzles.map((value) => {
      const result = validatePuzzle(value, { profile: "publish" });
      if (!result.ok || !result.value) throw new Error(`Invalid private puzzle snapshot: ${result.issues[0]?.message ?? "unknown"}`);
      return result.value;
    });
    const puzzles = privatePuzzles;
    const publicPuzzles: PublicPuzzle[] = [];
    for (const item of catalog.puzzles) {
      const matches = privatePuzzles.filter((puzzle) => puzzle.id === item.id && puzzle.version === item.version);
      if (matches.length !== 1) throw new Error(`Published puzzle ${item.id} v${item.version} must have exactly one private snapshot`);
      const puzzle = matches[0]!;
      const projection = createPublishedPuzzleCatalog([publicPuzzle(puzzle, item.publishedAt)], catalog.catalogVersion).puzzles[0]!;
      if (JSON.stringify(projection) !== JSON.stringify(item)) throw new Error(`Published projection does not match private snapshot for ${item.id} v${item.version}`);
      publicPuzzles.push(item);
    }
    return { catalog, puzzles, publicPuzzles, status: "live" };
  }

  async load(fallback: readonly PuzzlePackage[]): Promise<PlayableCatalog> {
    try {
      const catalogValue = await this.read(this.catalogPath);
      const privateDocument = await this.read(this.privateStorePath);
      const result = await this.validate(catalogValue, privateDocument);
      this.lastValid = result;
      if (this.cacheDirectory) await Promise.all([
        this.atomicJson(join(this.cacheDirectory, "published-catalog-cache.json"), catalogValue),
        this.atomicJson(join(this.cacheDirectory, "private-puzzles-cache.json"), privateDocument),
      ]);
      return result;
    } catch (error) {
      if (this.lastValid) return { ...this.lastValid, status: "cached", message: "发布目录不可用，继续使用最近一次有效快照。" };
      if (this.cacheDirectory) {
        try {
          const result = await this.validate(await this.read(join(this.cacheDirectory, "published-catalog-cache.json")), await this.read(join(this.cacheDirectory, "private-puzzles-cache.json")));
          this.lastValid = result;
          return { ...result, status: "cached", message: "发布目录不可用，已从本地缓存恢复最近一次有效快照。" };
        } catch { /* use built-in fallback */ }
      }
      const publicPuzzles = fallback.map((puzzle) => publicPuzzle(puzzle));
      const catalog = createPublishedPuzzleCatalog(publicPuzzles, "2026-11-30T00:00:00.000Z");
      return {
        catalog,
        puzzles: structuredClone([...fallback]),
        publicPuzzles,
        status: "builtin-fallback",
        message: `发布目录不可用，已回退内置题库：${error instanceof Error ? error.message : "unknown error"}`,
      };
    }
  }
}
