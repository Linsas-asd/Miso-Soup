import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parsePublishedPuzzleCatalog, PublishedPuzzleDocumentError, type PublishedPuzzleCatalog } from "../../../packages/domain/src/index.ts";
import type { PuzzleCatalog, PuzzleCatalogItem } from "../../../packages/player-contracts/src/index.ts";

export interface CatalogLoadResult {
  puzzles: readonly PuzzleCatalogItem[];
  status: "live" | "cached" | "empty" | "unavailable";
  catalogVersion?: string;
  catalogHash?: string;
  error?: string;
}

export interface PublishedPuzzleSource {
  load(): Promise<readonly PuzzleCatalogItem[]>;
  loadWithStatus?(): Promise<CatalogLoadResult>;
}

export class FilePublishedPuzzleSource implements PublishedPuzzleSource {
  private readonly filePath: string;
  private readonly cachePath?: string;
  private lastValid?: PublishedPuzzleCatalog;

  constructor(filePath: string, cachePath?: string) {
    this.filePath = resolve(filePath);
    this.cachePath = cachePath ? resolve(cachePath) : undefined;
  }

  private async readCatalog(filePath: string): Promise<PublishedPuzzleCatalog> {
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new PublishedPuzzleDocumentError("PUZZLE_CATALOG_UNAVAILABLE", "Published puzzle catalog is unavailable.");
      throw error;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); }
    catch { throw new PublishedPuzzleDocumentError("PUBLISHED_PUZZLES_INVALID", "Invalid published puzzle document: file is not valid JSON."); }
    return parsePublishedPuzzleCatalog(parsed);
  }

  private async persistCache(catalog: PublishedPuzzleCatalog): Promise<void> {
    this.lastValid = catalog;
    if (!this.cachePath) return;
    await mkdir(dirname(this.cachePath), { recursive: true });
    const temporary = `${this.cachePath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(catalog, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, this.cachePath);
  }

  private fallback(): CatalogLoadResult | undefined {
    const catalog = this.lastValid;
    return catalog ? { puzzles: catalog.puzzles, status: "cached", catalogVersion: catalog.catalogVersion, catalogHash: catalog.catalogHash } : undefined;
  }

  async loadWithStatus(): Promise<CatalogLoadResult> {
    try {
      const catalog = await this.readCatalog(this.filePath);
      await this.persistCache(catalog);
      return { puzzles: catalog.puzzles, status: "live", catalogVersion: catalog.catalogVersion, catalogHash: catalog.catalogHash };
    } catch (error) {
      const fallback = this.fallback();
      if (fallback) return fallback;
      if (this.cachePath) {
        try {
          const catalog = await this.readCatalog(this.cachePath);
          this.lastValid = catalog;
          return { puzzles: catalog.puzzles, status: "cached", catalogVersion: catalog.catalogVersion, catalogHash: catalog.catalogHash };
        } catch { /* use the explicit unavailable result below */ }
      }
      if (error instanceof PublishedPuzzleDocumentError && error.code === "PUZZLE_CATALOG_UNAVAILABLE") return { puzzles: [], status: "empty" };
      return { puzzles: [], status: "unavailable", error: error instanceof Error ? error.message : "Published puzzle catalog is unavailable" };
    }
  }

  async load(): Promise<readonly PuzzleCatalogItem[]> {
    const result = await this.loadWithStatus();
    if (result.status === "unavailable") throw new PublishedPuzzleDocumentError("PUBLISHED_PUZZLES_INVALID", result.error ?? "Invalid published puzzle document");
    return result.puzzles;
  }
}

export type { PuzzleCatalog, PuzzleCatalogItem };
