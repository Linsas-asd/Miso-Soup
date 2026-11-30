import { readFile } from "node:fs/promises";
import { DEFAULT_PUBLISHED_PUZZLES_PATH, parsePublishedPuzzleDocument, PublishedPuzzleDocumentError } from "../../../packages/domain/src/index.ts";
import type { PuzzleCatalog, PuzzleCatalogItem } from "../../../packages/player-contracts/src/index.ts";

export interface PublishedPuzzleSource {
  load(): Promise<readonly PuzzleCatalogItem[]>;
}

export class FilePublishedPuzzleSource implements PublishedPuzzleSource {
  private readonly filePath: string;

  constructor(filePath = DEFAULT_PUBLISHED_PUZZLES_PATH) { this.filePath = filePath; }

  async load(): Promise<readonly PuzzleCatalogItem[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new PublishedPuzzleDocumentError("PUZZLE_CATALOG_UNAVAILABLE", "Published puzzle catalog is unavailable.");
    }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); }
    catch { throw new PublishedPuzzleDocumentError("PUBLISHED_PUZZLES_INVALID", "Invalid published puzzle document: file is not valid JSON."); }
    return parsePublishedPuzzleDocument(parsed);
  }
}

export type { PuzzleCatalog, PuzzleCatalogItem };
