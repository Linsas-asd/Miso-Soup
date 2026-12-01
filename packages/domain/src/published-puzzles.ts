import { createHash } from "node:crypto";
import type { AgeRating, Difficulty, Genre, HorrorLevel, PublicPuzzle, PuzzleMetadata, Taste } from "./types.ts";
import { isRecord } from "./errors.ts";

export const PUBLISHED_PUZZLES_SCHEMA_VERSION = 1 as const;
export const PUBLISHED_PUZZLES_FILENAME = "published-puzzles.json";
export const PRIVATE_PUZZLES_FILENAME = "private-puzzles.json";

export interface PublishedPuzzleCatalog {
  schemaVersion: typeof PUBLISHED_PUZZLES_SCHEMA_VERSION;
  catalogVersion: string;
  puzzles: PublicPuzzle[];
  catalogHash: string;
}

export class PublishedPuzzleDocumentError extends Error {
  readonly code: "PUBLISHED_PUZZLES_INVALID" | "PUZZLE_CATALOG_UNAVAILABLE";

  constructor(code: "PUBLISHED_PUZZLES_INVALID" | "PUZZLE_CATALOG_UNAVAILABLE", message: string) {
    super(message);
    this.name = "PublishedPuzzleDocumentError";
    this.code = code;
  }
}

const difficulties: readonly Difficulty[] = ["beginner", "easy", "medium", "hard", "hell"];
const tastes: readonly Taste[] = ["clear", "warm", "red", "black"];
const genres: readonly Genre[] = ["daily", "campus", "workplace", "heartwarming", "suspense", "folklore", "scifi"];
const ages: readonly AgeRating[] = ["ALL", "12+", "16+", "18+"];
const horrorLevels: readonly HorrorLevel[] = ["none", "low", "standard"];

function invalid(path: string, message: string): never {
  throw new PublishedPuzzleDocumentError("PUBLISHED_PUZZLES_INVALID", `Invalid published puzzle document at ${path}: ${message}`);
}

function textLength(value: string): number {
  return Array.from(value.trim()).length;
}

function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function parseMetadata(value: unknown, path: string): PuzzleMetadata {
  if (!isRecord(value)) invalid(path, "metadata must be an object");
  if (!difficulties.includes(value.difficulty as Difficulty)) invalid(`${path}.difficulty`, "unknown difficulty");
  if (!tastes.includes(value.taste as Taste)) invalid(`${path}.taste`, "unknown taste");
  if (!Array.isArray(value.genres) || value.genres.length === 0 || !value.genres.every((genre) => genres.includes(genre as Genre))) {
    invalid(`${path}.genres`, "at least one valid genre is required");
  }
  if (!ages.includes(value.ageRating as AgeRating)) invalid(`${path}.ageRating`, "unknown age rating");
  if (!horrorLevels.includes(value.horrorLevel as HorrorLevel)) invalid(`${path}.horrorLevel`, "unknown horror level");
  if (!Number.isInteger(value.estimatedMinutes) || (value.estimatedMinutes as number) < 5 || (value.estimatedMinutes as number) > 60) {
    invalid(`${path}.estimatedMinutes`, "estimatedMinutes must be an integer from 5 to 60");
  }
  if (!isRecord(value.playerCount)) invalid(`${path}.playerCount`, "playerCount must be an object");
  const { min, max } = value.playerCount;
  if (!Number.isInteger(min) || !Number.isInteger(max) || (min as number) < 1 || (max as number) > 8 || (min as number) > (max as number)) {
    invalid(`${path}.playerCount`, "player count must satisfy 1 <= min <= max <= 8");
  }
  if (typeof value.themePackId !== "string" || !value.themePackId.trim()) invalid(`${path}.themePackId`, "themePackId is required");
  if (value.isTutorial !== undefined && typeof value.isTutorial !== "boolean") invalid(`${path}.isTutorial`, "isTutorial must be boolean");
  if ((value.taste === "red" || value.taste === "black") && value.ageRating !== "18+") {
    invalid(`${path}.ageRating`, "red/black puzzles must be rated 18+");
  }
  return {
    difficulty: value.difficulty as Difficulty,
    taste: value.taste as Taste,
    genres: [...value.genres] as Genre[],
    ageRating: value.ageRating as AgeRating,
    horrorLevel: value.horrorLevel as HorrorLevel,
    estimatedMinutes: value.estimatedMinutes as number,
    playerCount: { min: min as number, max: max as number },
    themePackId: value.themePackId,
    ...(value.isTutorial !== undefined ? { isTutorial: value.isTutorial as boolean } : {}),
  };
}

function parsePublicPuzzle(value: unknown, index: number): PublicPuzzle {
  const path = `puzzles[${index}]`;
  if (!isRecord(value)) invalid(path, "puzzle must be an object");
  if (value.status !== "PUBLISHED") invalid(`${path}.status`, "status must be PUBLISHED");
  if (typeof value.id !== "string" || !/^puz_[a-z0-9_]+$/.test(value.id)) invalid(`${path}.id`, "id must match puz_[a-z0-9_]+");
  if (!Number.isInteger(value.version) || (value.version as number) < 1) invalid(`${path}.version`, "version must be a positive integer");
  if (typeof value.title !== "string" || textLength(value.title) < 1 || textLength(value.title) > 80) invalid(`${path}.title`, "title must contain 1–80 characters");
  if (typeof value.surface !== "string" || textLength(value.surface) < 50 || textLength(value.surface) > 120) invalid(`${path}.surface`, "surface must contain 50–120 characters");
  if (!Array.isArray(value.suggestedQuestions) || value.suggestedQuestions.length > 4 || !value.suggestedQuestions.every((question) => typeof question === "string" && question.trim())) {
    invalid(`${path}.suggestedQuestions`, "suggestedQuestions must contain at most four non-empty strings");
  }
  if (typeof value.isTutorial !== "boolean") invalid(`${path}.isTutorial`, "isTutorial must be boolean");
  if (typeof value.authorLabel !== "string" || textLength(value.authorLabel) < 1 || textLength(value.authorLabel) > 120) invalid(`${path}.authorLabel`, "authorLabel must contain 1–120 characters");
  if (typeof value.themePackId !== "string" || !value.themePackId.trim()) invalid(`${path}.themePackId`, "themePackId is required");
  if (!isRecord(value.tags)) invalid(`${path}.tags`, "tags must be an object");
  if (!difficulties.includes(value.tags.difficulty as Difficulty) || !tastes.includes(value.tags.taste as Taste)
    || !genres.includes(value.tags.genre as Genre) || !ages.includes(value.tags.ageRating as AgeRating)
    || !Number.isInteger(value.tags.estimatedMinutes) || (value.tags.estimatedMinutes as number) < 5 || (value.tags.estimatedMinutes as number) > 60) {
    invalid(`${path}.tags`, "tags contain an invalid or missing value");
  }
  if (!isIsoDate(value.publishedAt)) invalid(`${path}.publishedAt`, "publishedAt must be an ISO date");
  let source: PublicPuzzle["source"];
  if (value.source !== undefined) {
    if (!isRecord(value.source) || typeof value.source.author !== "string" || !value.source.author.trim() || !["原创", "授权", "改编"].includes(String(value.source.label))) invalid(`${path}.source`, "source must contain author and a supported label");
    else source = { author: value.source.author, label: value.source.label as NonNullable<PublicPuzzle["source"]>["label"] };
  }
  const metadata = parseMetadata(value.metadata, `${path}.metadata`);
  if (value.themePackId !== metadata.themePackId) invalid(`${path}.themePackId`, "themePackId must match metadata.themePackId");
  return {
    id: value.id,
    version: value.version as number,
    title: value.title,
    surface: value.surface,
    metadata,
    status: "PUBLISHED",
    suggestedQuestions: [...value.suggestedQuestions] as string[],
    authorLabel: value.authorLabel,
    themePackId: value.themePackId as string,
    tags: {
      difficulty: value.tags.difficulty as Difficulty,
      taste: value.tags.taste as Taste,
      genre: value.tags.genre as Genre,
      ageRating: value.tags.ageRating as AgeRating,
      estimatedMinutes: value.tags.estimatedMinutes as number,
    },
    publishedAt: value.publishedAt,
    ...(source ? { source } : {}),
    isTutorial: value.isTutorial,
  };
}

export function publishedCatalogHash(catalog: Omit<PublishedPuzzleCatalog, "catalogHash">): string {
  return createHash("sha256").update(stableStringify({
    schemaVersion: catalog.schemaVersion,
    catalogVersion: catalog.catalogVersion,
    puzzles: catalog.puzzles,
  })).digest("hex");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

export function createPublishedPuzzleCatalog(puzzles: readonly PublicPuzzle[], catalogVersion: string): PublishedPuzzleCatalog {
  if (!isIsoDate(catalogVersion)) invalid("catalogVersion", "catalogVersion must be an ISO date");
  const candidate = { schemaVersion: PUBLISHED_PUZZLES_SCHEMA_VERSION, catalogVersion, puzzles: structuredClone([...puzzles]) };
  const parsed = parsePublishedPuzzleCatalog({ ...candidate, catalogHash: publishedCatalogHash(candidate) });
  return parsed;
}

export function parsePublishedPuzzleCatalog(value: unknown): PublishedPuzzleCatalog {
  if (!isRecord(value)) invalid("$", "document must be an object");
  if (value.schemaVersion !== PUBLISHED_PUZZLES_SCHEMA_VERSION) invalid("schemaVersion", "schemaVersion must be 1");
  if (!isIsoDate(value.catalogVersion)) invalid("catalogVersion", "catalogVersion must be an ISO date");
  if (!Array.isArray(value.puzzles)) invalid("puzzles", "puzzles must be an array");
  const puzzles = value.puzzles.map(parsePublicPuzzle);
  const ids = new Set<string>();
  for (const puzzle of puzzles) {
    if (ids.has(puzzle.id)) invalid(`puzzles.${puzzle.id}`, "duplicate puzzle id");
    ids.add(puzzle.id);
  }
  const candidate = { schemaVersion: PUBLISHED_PUZZLES_SCHEMA_VERSION, catalogVersion: value.catalogVersion, puzzles };
  if (typeof value.catalogHash !== "string" || !/^[a-f0-9]{64}$/.test(value.catalogHash)) invalid("catalogHash", "catalogHash must be a SHA-256 hex digest");
  if (value.catalogHash !== publishedCatalogHash(candidate)) invalid("catalogHash", "catalog hash does not match the published payload");
  return { ...candidate, catalogHash: value.catalogHash };
}

export function parsePublishedPuzzleDocument(value: unknown): PublicPuzzle[] {
  return parsePublishedPuzzleCatalog(value).puzzles;
}
