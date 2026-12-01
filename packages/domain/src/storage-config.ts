import { resolve } from "node:path";
import { PRIVATE_PUZZLES_FILENAME, PUBLISHED_PUZZLES_FILENAME } from "./published-puzzles.ts";

export const DEFAULT_PUBLISHED_PUZZLES_PATH = `data/admin/${PUBLISHED_PUZZLES_FILENAME}`;
export const DEFAULT_PRIVATE_STORE_PATH = `data/admin/${PRIVATE_PUZZLES_FILENAME}`;
export const DEFAULT_PLAYER_STORE_PATH = "data/player";

export interface PuzzleStorageConfig {
  publishedCatalogPath: string;
  privateStorePath: string;
  playerStorePath: string;
  catalogVersion?: string;
}

export type StorageEnvironment = Readonly<Record<string, string | undefined>>;

export function loadPuzzleStorageConfig(env: StorageEnvironment = process.env, cwd = process.cwd()): PuzzleStorageConfig {
  const publishedCatalogPath = resolve(cwd, env.PUZZLE_PUBLISHED_CATALOG_PATH?.trim() || DEFAULT_PUBLISHED_PUZZLES_PATH);
  const privateStorePath = resolve(cwd, env.PUZZLE_PRIVATE_STORE_PATH?.trim() || DEFAULT_PRIVATE_STORE_PATH);
  const playerStorePath = resolve(cwd, env.PLAYER_STORE_PATH?.trim() || env.PLAYER_DATA_DIR?.trim() || DEFAULT_PLAYER_STORE_PATH);
  if (publishedCatalogPath === privateStorePath) throw new Error("PUZZLE_PUBLISHED_CATALOG_PATH and PUZZLE_PRIVATE_STORE_PATH must be different files");
  const catalogVersion = env.CATALOG_VERSION?.trim() || undefined;
  if (catalogVersion && !Number.isFinite(Date.parse(catalogVersion))) throw new Error("CATALOG_VERSION must be an ISO date");
  return { publishedCatalogPath, privateStorePath, playerStorePath, ...(catalogVersion ? { catalogVersion } : {}) };
}
