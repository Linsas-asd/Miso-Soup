import { readFile } from "node:fs/promises";
import type { PuzzleCatalog, PuzzleCatalogItem } from "../../../packages/player-contracts/src/index.ts";

export interface PublishedPuzzleSource {
  load(): Promise<readonly PuzzleCatalogItem[]>;
}

export class FilePublishedPuzzleSource implements PublishedPuzzleSource {
  private readonly filePath: string;

  constructor(filePath: string) { this.filePath = filePath; }

  async load(): Promise<readonly PuzzleCatalogItem[]> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(this.filePath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("PUZZLE_CATALOG_UNAVAILABLE");
    }
    const items = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.puzzles) ? parsed.puzzles : [];
    return items.filter(isPublishedPuzzle).map((item) => ({
      id: item.id, version: item.version, title: item.title, surface: item.surface,
      ...(typeof item.difficulty === "string" ? { difficulty: item.difficulty } : {}),
      ...(typeof item.estimatedMinutes === "number" ? { estimatedMinutes: item.estimatedMinutes } : {}),
      ...(Array.isArray(item.tags) ? { tags: item.tags.filter((tag): tag is string => typeof tag === "string") } : {}),
    }));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPublishedPuzzle(value: unknown): value is Record<string, unknown> & { id: string; version: number; title: string; surface: string } {
  return isRecord(value) && value.status === "PUBLISHED" && typeof value.id === "string" && value.id.length > 0
    && Number.isInteger(value.version) && (value.version as number) > 0 && typeof value.title === "string" && typeof value.surface === "string";
}

export type { PuzzleCatalog, PuzzleCatalogItem };
