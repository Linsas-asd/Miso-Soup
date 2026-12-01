import { appendFile, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  createPublishedPuzzleCatalog,
  emptyKnowledgeBase,
  parsePublishedPuzzleCatalog,
  publicPuzzle,
  snapshotHash,
  validatePuzzle,
  type KnowledgeBaseDocument,
  type KnowledgeRecord,
  type PlaytestMetrics,
  type PlaytestTranscriptItem,
  type PublishedPuzzleCatalog,
  type PuzzleStorageConfig,
  type StateTransitionEvent,
  type ValidationIssue,
} from "../../../packages/domain/src/index.ts";
import type { AdminAuditEntry } from "../../../packages/admin-contracts/src/index.ts";
import type { PuzzlePackage } from "../../../packages/domain/src/types.ts";

export interface AutoCheckRecord {
  version: number;
  contentHash: string;
  at: string;
  issues: ValidationIssue[];
}

export interface PlaytestRecord {
  version: number;
  contentHash: string;
  metrics: PlaytestMetrics;
  transcript: PlaytestTranscriptItem[];
  finalAnswer?: string;
  revealedHints?: string[];
}

/** Extra administrative evidence is kept with, not inside, public puzzle packages. */
export type StoredKnowledgeRecord = KnowledgeRecord & {
  versions?: PuzzlePackage[];
  autoChecks?: AutoCheckRecord[];
  reviewVersion?: number;
  reviewContentHash?: string;
  playtests?: PlaytestRecord[];
  playtestVersion?: number;
  playtestContentHash?: string;
  playtestTranscript?: PlaytestTranscriptItem[];
  playtestFinalAnswer?: string;
  playtestHints?: string[];
  approval?: { version: number; contentHash: string; at: string };
  /** Authorship linkage used to forbid self-review. */
  authorReviewerId?: string;
  authorLabel?: string;
  /** The independent reviewer conclusion that satisfied the human-review gate. */
  reviewerReview?: {
    assignmentId: string;
    reviewerId: string;
    reviewerEmail: string;
    decidedAt: string;
    decision: "PASS" | "REVISE" | "REJECT";
  };
};

export interface StoredKnowledgeBaseDocument extends Omit<KnowledgeBaseDocument, "records"> {
  records: Record<string, StoredKnowledgeRecord>;
}

export interface PrivatePuzzlesDocument {
  schemaVersion: 1;
  puzzles: PuzzlePackage[];
}

export interface AdminOverview {
  totalPuzzles: number;
  totalIdeas: number;
  statusCounts: Record<string, number>;
  ideaCounts: Record<string, number>;
  catalogVersion: string;
  catalogHash: string;
  publishedCount: number;
}

export interface KnowledgeChange<T> {
  value: T;
  audit: AdminAuditEntry;
  privatePuzzles?: PuzzlePackage[];
  catalogVersion?: string;
}

interface RepositoryState {
  document: StoredKnowledgeBaseDocument;
  privatePuzzles: PuzzlePackage[];
  audit: AdminAuditEntry[];
}

export interface AdminRepository {
  init(): Promise<void>;
  listPuzzles(): Promise<PuzzlePackage[]>;
  getPuzzle(id: string): Promise<PuzzlePackage | undefined>;
  savePuzzle(puzzle: PuzzlePackage): Promise<void>;
  getKnowledgeBase(): Promise<StoredKnowledgeBaseDocument>;
  getPrivatePuzzles(): Promise<PuzzlePackage[]>;
  getOverview(): Promise<AdminOverview>;
  commitKnowledge<T>(change: (document: StoredKnowledgeBaseDocument, privatePuzzles: PuzzlePackage[]) => Promise<KnowledgeChange<T>> | KnowledgeChange<T>): Promise<T>;
  listAudit(limit?: number): Promise<AdminAuditEntry[]>;
  appendAudit(entry: AdminAuditEntry): Promise<void>;
}

export function newKnowledgeRecord(): StoredKnowledgeRecord {
  return { transitions: [], publishedVersions: [], versions: [], autoChecks: [], playtests: [] };
}

export function appendTransition(record: StoredKnowledgeRecord, event: StateTransitionEvent): void {
  record.transitions.push(event);
}

export function buildCatalog(document: StoredKnowledgeBaseDocument, privatePuzzles: PuzzlePackage[], catalogVersion: string): PublishedPuzzleCatalog {
  const active = Object.entries(document.records).flatMap(([puzzleId, record]) => {
    if (record.activePublishedVersion === undefined) return [];
    const version = record.publishedVersions.find((candidate) => candidate.version === record.activePublishedVersion);
    const snapshot = privatePuzzles.find((candidate) => candidate.id === puzzleId && candidate.version === record.activePublishedVersion);
    if (!version || !snapshot || snapshotHash(snapshot) !== version.snapshotHash) {
      throw new Error(`Active published version is missing or modified: ${puzzleId}@${record.activePublishedVersion}`);
    }
    return [{ snapshot, publishedAt: version.publishedAt }];
  });
  active.sort((left, right) => left.snapshot.id.localeCompare(right.snapshot.id));
  return createPublishedPuzzleCatalog(active.map(({ snapshot, publishedAt }) => publicPuzzle(snapshot, publishedAt)), catalogVersion);
}

function validatePrivateSnapshots(puzzles: PuzzlePackage[]): void {
  const seen = new Map<string, string>();
  for (const puzzle of puzzles) {
    const result = validatePuzzle(puzzle, { profile: "publish" });
    if (!result.ok || puzzle.status !== "PUBLISHED") throw new Error("Private puzzle store may contain only valid immutable published packages");
    const hash = snapshotHash(puzzle);
    const key = `${puzzle.id}@${puzzle.version}`;
    if (seen.has(key) && seen.get(key) !== hash) throw new Error(`Conflicting private snapshot: ${key}`);
    seen.set(key, hash);
  }
}

function parseKnowledgeDocument(value: unknown): StoredKnowledgeBaseDocument {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("knowledge.json must contain an object");
  const candidate = value as Partial<StoredKnowledgeBaseDocument>;
  if (candidate.schemaVersion !== 1 || !Array.isArray(candidate.ideas) || !Array.isArray(candidate.puzzles)
    || typeof candidate.records !== "object" || candidate.records === null || Array.isArray(candidate.records)) {
    throw new Error("knowledge.json must contain schemaVersion:1, ideas, puzzles and records");
  }
  const ids = new Set<string>();
  for (const puzzle of candidate.puzzles) {
    const status = typeof puzzle === "object" && puzzle !== null && "status" in puzzle ? puzzle.status : undefined;
    const result = validatePuzzle(puzzle, { profile: status === "PUBLISHED" ? "publish" : "draft" });
    if (!result.ok || !result.value) throw new Error("knowledge.json contains an invalid puzzle");
    if (ids.has(result.value.id)) throw new Error(`Duplicate knowledge puzzle: ${result.value.id}`);
    ids.add(result.value.id);
  }
  for (const [id, record] of Object.entries(candidate.records)) {
    if (!ids.has(id) || !record || !Array.isArray(record.transitions) || !Array.isArray(record.publishedVersions)) {
      throw new Error(`knowledge.json contains an invalid record: ${id}`);
    }
    for (const version of record.versions ?? []) {
      const result = validatePuzzle(version, { profile: version.status === "PUBLISHED" ? "publish" : "draft" });
      if (!result.ok || !result.value || result.value.id !== id) throw new Error(`knowledge.json contains an invalid version snapshot: ${id}`);
    }
  }
  return structuredClone(candidate as StoredKnowledgeBaseDocument);
}

export abstract class BaseAdminRepository implements AdminRepository {
  protected document: StoredKnowledgeBaseDocument = structuredClone(emptyKnowledgeBase());
  protected privatePuzzles: PuzzlePackage[] = [];
  protected auditEntries: AdminAuditEntry[] = [];
  protected catalog: PublishedPuzzleCatalog;
  protected catalogVersion: string;
  protected queue: Promise<void> = Promise.resolve();
  private loadPromise?: Promise<void>;

  constructor(catalogVersion: string) {
    this.catalogVersion = catalogVersion;
    this.catalog = buildCatalog(this.document, this.privatePuzzles, catalogVersion);
  }

  protected abstract loadState(): Promise<RepositoryState>;
  protected abstract persistState(document: StoredKnowledgeBaseDocument, privatePuzzles: PuzzlePackage[], catalog: PublishedPuzzleCatalog, audit?: AdminAuditEntry): Promise<void>;
  protected abstract persistAudit(entry: AdminAuditEntry): Promise<void>;

  private load(): Promise<void> {
    this.loadPromise ??= this.loadNow();
    return this.loadPromise;
  }

  private async loadNow(): Promise<void> {
    const state = await this.loadState();
    this.document = state.document;
    this.privatePuzzles = state.privatePuzzles;
    this.auditEntries = state.audit;
    try {
      this.catalog = buildCatalog(this.document, this.privatePuzzles, this.catalogVersion);
    } catch (error) {
      // A crash between artifact renames can leave active metadata newer than its
      // snapshot. Recover by dropping only the inconsistent active pointer; the
      // published immutable snapshots and audit trail remain untouched.
      for (const record of Object.values(this.document.records)) {
        if (record.activePublishedVersion === undefined) continue;
        const published = record.publishedVersions.find((item) => item.version === record.activePublishedVersion);
        const snapshot = published && this.privatePuzzles.find((item) => item.id === published.puzzleId && item.version === record.activePublishedVersion);
        if (!published || !snapshot || snapshotHash(snapshot) !== published.snapshotHash) delete record.activePublishedVersion;
      }
      this.catalog = buildCatalog(this.document, this.privatePuzzles, this.catalogVersion);
      console.warn(JSON.stringify({ event: "admin_catalog_active_pointer_recovered", message: error instanceof Error ? error.message : String(error) }));
    }
  }

  async init(): Promise<void> {
    await this.load();
    await this.persistState(this.document, this.privatePuzzles, this.catalog);
  }

  async listPuzzles(): Promise<PuzzlePackage[]> {
    await this.load();
    return structuredClone([...this.document.puzzles].sort((a, b) => a.id.localeCompare(b.id)));
  }

  async getPuzzle(id: string): Promise<PuzzlePackage | undefined> {
    await this.load();
    const puzzle = this.document.puzzles.find((candidate) => candidate.id === id);
    return puzzle ? structuredClone(puzzle) : undefined;
  }

  async getKnowledgeBase(): Promise<StoredKnowledgeBaseDocument> {
    await this.load();
    return structuredClone(this.document);
  }

  async getPrivatePuzzles(): Promise<PuzzlePackage[]> {
    await this.load();
    return structuredClone(this.privatePuzzles);
  }

  async getOverview(): Promise<AdminOverview> {
    await this.load();
    const statusCounts: Record<string, number> = {};
    for (const puzzle of this.document.puzzles) statusCounts[puzzle.status] = (statusCounts[puzzle.status] ?? 0) + 1;
    const ideaCounts: Record<string, number> = {};
    for (const idea of this.document.ideas) ideaCounts[idea.status] = (ideaCounts[idea.status] ?? 0) + 1;
    return {
      totalPuzzles: this.document.puzzles.length,
      totalIdeas: this.document.ideas.length,
      statusCounts,
      ideaCounts,
      catalogVersion: this.catalog.catalogVersion,
      catalogHash: this.catalog.catalogHash,
      publishedCount: this.catalog.puzzles.length,
    };
  }

  private assertPrivateAppendOnly(previous: PuzzlePackage[], next: PuzzlePackage[]): void {
    const old = new Map(previous.map((puzzle) => [`${puzzle.id}@${puzzle.version}`, snapshotHash(puzzle)]));
    const nextKeys = new Set<string>();
    for (const puzzle of next) {
      const key = `${puzzle.id}@${puzzle.version}`;
      nextKeys.add(key);
      if (old.has(key) && old.get(key) !== snapshotHash(puzzle)) throw new Error(`Published snapshot is immutable: ${key}`);
    }
    for (const key of old.keys()) {
      if (!nextKeys.has(key)) throw new Error(`Published snapshot cannot be deleted: ${key}`);
    }
  }

  async commitKnowledge<T>(change: (document: StoredKnowledgeBaseDocument, privatePuzzles: PuzzlePackage[]) => Promise<KnowledgeChange<T>> | KnowledgeChange<T>): Promise<T> {
    const operation = this.queue.then(async () => {
      await this.load();
      const previous = { document: structuredClone(this.document), privatePuzzles: structuredClone(this.privatePuzzles), audit: [...this.auditEntries], catalog: this.catalog };
      try {
        const changedDocument = structuredClone(this.document);
        const result = await change(changedDocument, structuredClone(this.privatePuzzles));
        this.document = changedDocument;
        const privatePuzzles = result.privatePuzzles ?? this.privatePuzzles;
        validatePrivateSnapshots(privatePuzzles);
        this.assertPrivateAppendOnly(this.privatePuzzles, privatePuzzles);
        const catalog = buildCatalog(this.document, privatePuzzles, result.catalogVersion ?? this.catalog.catalogVersion);
        await this.persistState(this.document, privatePuzzles, catalog, result.audit);
        this.privatePuzzles = structuredClone(privatePuzzles);
        this.catalog = catalog;
        this.auditEntries.unshift(structuredClone(result.audit));
        return result.value;
      } catch (error) {
        this.document = previous.document;
        this.privatePuzzles = previous.privatePuzzles;
        this.auditEntries = previous.audit;
        this.catalog = previous.catalog;
        throw error;
      }
    });
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async savePuzzle(puzzle: PuzzlePackage): Promise<void> {
    await this.commitKnowledge((document) => {
      const index = document.puzzles.findIndex((candidate) => candidate.id === puzzle.id);
      if (index < 0) {
        const record = newKnowledgeRecord();
        document.records[puzzle.id] = record;
        document.puzzles.push(structuredClone(puzzle));
        record.versions?.push(structuredClone(puzzle));
      } else {
        const previous = document.puzzles[index]!;
        if (!["DRAFT", "REVISION_REQUIRED"].includes(previous.status)) throw new Error("Only editable drafts can be saved");
        const saved = { ...structuredClone(puzzle), id: previous.id, version: previous.version + 1, status: previous.status, createdAt: previous.createdAt };
        document.puzzles[index] = saved;
        const record = document.records[puzzle.id] ?? newKnowledgeRecord();
        record.versions ??= [];
        record.versions.push(structuredClone(saved));
        document.records[puzzle.id] = record;
      }
      return { value: undefined, audit: repositoryAudit(puzzle, "SAVE_DRAFT", "Repository save") };
    });
  }

  async listAudit(limit = 100): Promise<AdminAuditEntry[]> {
    await this.load();
    return structuredClone(this.auditEntries.slice(0, Math.max(0, limit)));
  }

  async appendAudit(entry: AdminAuditEntry): Promise<void> {
    const operation = this.queue.then(async () => {
      await this.load();
      await this.persistAudit(entry);
      this.auditEntries.unshift(structuredClone(entry));
    });
    this.queue = operation.then(() => undefined, () => undefined);
    await operation;
  }
}

export function repositoryAudit(puzzle: Pick<PuzzlePackage, "id" | "version">, action: AdminAuditEntry["action"], reason: string): AdminAuditEntry {
  return { id: randomUUID(), actor: { id: "system", email: "system@localhost" }, at: new Date().toISOString(), object: { type: "puzzle", id: puzzle.id, version: puzzle.version }, action, reason, traceId: randomUUID() };
}

export class MemoryAdminRepository extends BaseAdminRepository {
  constructor(catalogVersion = "2026-11-30T00:00:00.000Z") { super(catalogVersion); }
  protected async loadState(): Promise<RepositoryState> {
    return { document: this.document, privatePuzzles: this.privatePuzzles, audit: this.auditEntries };
  }
  protected async persistState(document: StoredKnowledgeBaseDocument, privatePuzzles: PuzzlePackage[], catalog: PublishedPuzzleCatalog): Promise<void> {
    this.document = document;
    this.privatePuzzles = privatePuzzles;
    this.catalog = catalog;
  }
  protected async persistAudit(): Promise<void> {}
}

export function isAuditEntry(value: unknown): value is AdminAuditEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Partial<AdminAuditEntry>;
  const object = entry.object;
  const objectValid = object && typeof object.id === "string" && Number.isInteger(object.version)
    && (object.type === "puzzle" || object.type === "admin" || object.type === "host-config" || object.type === "reviewer"
      || object.type === "assignment" || object.type === "assist-config" || object.type === "assist-run"
      || (object.type === "idea" && object.version === 1));
  return typeof entry.id === "string" && typeof entry.at === "string" && Number.isFinite(Date.parse(entry.at))
    && typeof entry.actor?.id === "string" && typeof entry.actor?.email === "string"
    && Boolean(objectValid) && typeof entry.action === "string" && typeof entry.reason === "string" && typeof entry.traceId === "string";
}

async function atomicWriteText(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, filePath);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

async function atomicJson(filePath: string, value: unknown): Promise<void> {
  await atomicWriteText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function readOptional(filePath: string): Promise<string | undefined> {
  try { return await readFile(filePath, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

/** Writes every changed artifact before renaming any; restores exact prior bytes on failure. */
export async function atomicWriteGroup(files: { path: string; content: string }[]): Promise<void> {
  const unique = [...new Map(files.map((file) => [file.path, file])).values()];
  const previous = await Promise.all(unique.map(async (file) => ({ path: file.path, previous: await readOptional(file.path) })));
  const staged: string[] = [];
  const renamed: string[] = [];
  try {
    for (const file of unique) {
      await mkdir(dirname(file.path), { recursive: true });
      const temporary = `${file.path}.${process.pid}.${randomUUID()}.tmp`;
      staged.push(temporary);
      await writeFile(temporary, file.content, { encoding: "utf8", mode: 0o600 });
    }
    for (const [index, file] of unique.entries()) {
      await mkdir(dirname(file.path), { recursive: true });
      await rename(staged[index]!, file.path);
      renamed.push(file.path);
    }
  } catch (error) {
    for (const file of [...renamed].reverse()) {
      const original = previous.find((candidate) => candidate.path === file)?.previous;
      if (original === undefined) await unlink(file).catch(() => undefined);
      else await atomicWriteText(file, original);
    }
    throw error;
  } finally {
    await Promise.all(staged.map((file) => unlink(file).catch(() => undefined)));
  }
}

function serialize(value: unknown): string { return `${JSON.stringify(value, null, 2)}\n`; }

export class FileAdminRepository extends BaseAdminRepository {
  readonly dataDir: string;
  readonly storage: PuzzleStorageConfig;
  private readonly configuredCatalogVersion?: string;

  constructor(dataDir: string, storage: Partial<PuzzleStorageConfig> = {}, catalogVersion?: string) {
    super(catalogVersion ?? storage.catalogVersion ?? "1970-01-01T00:00:00.000Z");
    this.configuredCatalogVersion = catalogVersion ?? storage.catalogVersion;
    this.dataDir = resolve(dataDir);
    this.storage = {
      publishedCatalogPath: resolve(storage.publishedCatalogPath ?? resolve(this.dataDir, "published-puzzles.json")),
      privateStorePath: resolve(storage.privateStorePath ?? resolve(this.dataDir, "private-puzzles.json")),
      playerStorePath: resolve(storage.playerStorePath ?? resolve(this.dataDir, "../player")),
      ...(storage.catalogVersion ?? catalogVersion ? { catalogVersion: storage.catalogVersion ?? catalogVersion } : {}),
    };
  }

  protected async loadState(): Promise<RepositoryState> {
    const catalogRaw = await readOptional(this.storage.publishedCatalogPath);
    if (catalogRaw !== undefined && this.configuredCatalogVersion === undefined) {
      const catalog = parsePublishedPuzzleCatalog(JSON.parse(catalogRaw));
      this.catalogVersion = catalog.catalogVersion;
    }
    let document: StoredKnowledgeBaseDocument;
    const legacyPublished: PuzzlePackage[] = [];
    const knowledgeRaw = await readOptional(resolve(this.dataDir, "knowledge.json"));
    if (knowledgeRaw !== undefined) document = parseKnowledgeDocument(JSON.parse(knowledgeRaw));
    else {
      const legacyRaw = await readOptional(resolve(this.dataDir, "puzzles.json"));
      document = structuredClone(emptyKnowledgeBase());
      if (legacyRaw !== undefined) {
        const legacy: unknown = JSON.parse(legacyRaw);
        if (!Array.isArray(legacy)) throw new Error("Admin puzzles.json must contain an array");
        for (const value of legacy) {
          const status = typeof value === "object" && value !== null && "status" in value ? value.status : undefined;
          const result = validatePuzzle(value, { profile: status === "PUBLISHED" ? "publish" : "draft" });
          if (!result.ok || !result.value) throw new Error("Admin puzzles.json contains an invalid puzzle");
          if (document.puzzles.some((puzzle) => puzzle.id === result.value!.id)) throw new Error(`Duplicate admin puzzle: ${result.value.id}`);
          document.puzzles.push(result.value);
          const record: StoredKnowledgeRecord = { ...newKnowledgeRecord(), versions: [structuredClone(result.value)] };
          if (result.value.status === "PUBLISHED") {
            legacyPublished.push(structuredClone(result.value));
            record.publishedVersions.push({ puzzleId: result.value.id, version: result.value.version, publishedAt: result.value.updatedAt, snapshotHash: snapshotHash(result.value) });
            record.activePublishedVersion = result.value.version;
          }
          document.records[result.value.id] = record;
        }
      }
    }
    const privateRaw = await readOptional(this.storage.privateStorePath);
    const privatePuzzles: PuzzlePackage[] = [];
    if (privateRaw !== undefined) {
      const parsed = JSON.parse(privateRaw) as Partial<PrivatePuzzlesDocument>;
      if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.puzzles)) throw new Error("private-puzzles.json must contain schemaVersion:1 and puzzles");
      privatePuzzles.push(...parsed.puzzles);
    }
    for (const snapshot of legacyPublished) {
      if (!privatePuzzles.some((puzzle) => puzzle.id === snapshot.id && puzzle.version === snapshot.version)) privatePuzzles.push(snapshot);
    }
    validatePrivateSnapshots(privatePuzzles);
    const audit: AdminAuditEntry[] = [];
    const auditRaw = await readOptional(resolve(this.dataDir, "audit.jsonl"));
    if (auditRaw !== undefined) {
      for (const line of auditRaw.split("\n").filter(Boolean)) {
        const entry: unknown = JSON.parse(line);
        if (!isAuditEntry(entry)) throw new Error("Invalid admin audit entry");
        audit.unshift(entry);
      }
    }
    return { document, privatePuzzles, audit };
  }

  protected async persistState(document: StoredKnowledgeBaseDocument, privatePuzzles: PuzzlePackage[], catalog: PublishedPuzzleCatalog, audit?: AdminAuditEntry): Promise<void> {
    parsePublishedPuzzleCatalog(catalog);
    const auditPath = resolve(this.dataDir, "audit.jsonl");
    const auditText = audit ? `${JSON.stringify(audit)}\n` : undefined;
    // Order matters: private immutable snapshots must exist before public catalog
    // entries, and knowledge.json is the last state artifact. A crash between
    // renames therefore never makes the public catalog reference a missing snapshot.
    await atomicWriteGroup([
      { path: this.storage.privateStorePath, content: serialize({ schemaVersion: 1, puzzles: privatePuzzles } satisfies PrivatePuzzlesDocument) },
      { path: this.storage.publishedCatalogPath, content: serialize(catalog) },
      ...(auditText !== undefined ? [{ path: auditPath, content: (await readOptional(auditPath) ?? "") + auditText }] : []),
      { path: resolve(this.dataDir, "knowledge.json"), content: serialize(document) },
    ]);
  }

  protected async persistAudit(entry: AdminAuditEntry): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    await appendFile(resolve(this.dataDir, "audit.jsonl"), `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  }
}
