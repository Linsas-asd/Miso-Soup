import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { hashAdminPassword } from "./auth.ts";
import type { ReviewerApplicationDecision, ReviewerDecisionReceiptsDocument, ReviewerStatus, ReviewerSummary } from "../../../packages/reviewer-contracts/src/index.ts";

export const REVIEWER_ACCOUNT_SCHEMA_VERSION = 1 as const;

/** Server-side reviewer account. Password and invitation hashes never leave this module. */
export interface ReviewerAccount {
  id: string;
  email: string;
  displayName: string;
  playerId?: string;
  applicationId?: string;
  status: ReviewerStatus;
  passwordHash?: string;
  inviteTokenHash?: string;
  inviteExpiresAt?: string;
  activatedAt?: string;
  invitedAt: string;
  invitedBy: string;
  authorizedAt?: string;
  pausedAt?: string;
  revokedAt?: string;
  /** Bumped on pause/revoke so previously issued reviewer tokens die immediately. */
  sessionEpoch: number;
  note: string;
  version: 1;
}

export interface ReviewersDocument {
  schemaVersion: typeof REVIEWER_ACCOUNT_SCHEMA_VERSION;
  reviewers: ReviewerAccount[];
}

export function summarizeReviewer(account: ReviewerAccount): ReviewerSummary {
  return {
    id: account.id,
    email: account.email,
    displayName: account.displayName,
    status: account.status,
    ...(account.playerId ? { playerId: account.playerId } : {}),
    ...(account.applicationId ? { applicationId: account.applicationId } : {}),
    activated: Boolean(account.activatedAt),
    invitedAt: account.invitedAt,
    invitedBy: account.invitedBy,
    ...(account.authorizedAt ? { authorizedAt: account.authorizedAt } : {}),
    ...(account.pausedAt ? { pausedAt: account.pausedAt } : {}),
    ...(account.revokedAt ? { revokedAt: account.revokedAt } : {}),
    ...(account.inviteExpiresAt && !account.activatedAt ? { invitationExpiresAt: account.inviteExpiresAt } : {}),
    sessionEpoch: account.sessionEpoch,
    note: account.note,
    version: 1,
  };
}

export function newInvitationCode(): { code: string; hash: string } {
  const code = randomBytes(24).toString("base64url");
  return { code, hash: createHash("sha256").update(code).digest("hex") };
}

export function hashInvitationCode(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

export function newReviewerAccount(input: {
  email: string;
  displayName: string;
  playerId?: string;
  applicationId?: string;
  invitedBy: string;
  now: string;
  inviteExpiresAt: string;
  inviteTokenHash: string;
  note: string;
}): ReviewerAccount {
  return {
    id: `rvw_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    email: input.email.trim().toLowerCase(),
    displayName: input.displayName.trim() || input.email.split("@")[0] || "审查员",
    ...(input.playerId ? { playerId: input.playerId } : {}),
    ...(input.applicationId ? { applicationId: input.applicationId } : {}),
    status: "INVITED",
    inviteTokenHash: input.inviteTokenHash,
    inviteExpiresAt: input.inviteExpiresAt,
    invitedAt: input.now,
    invitedBy: input.invitedBy,
    sessionEpoch: 0,
    note: input.note,
    version: 1,
  };
}

export function activateReviewer(account: ReviewerAccount, password: string, now: string): ReviewerAccount {
  return {
    ...account,
    passwordHash: hashAdminPassword(password),
    activatedAt: now,
    inviteTokenHash: undefined,
    inviteExpiresAt: undefined,
  };
}

export interface ReviewerStore {
  list(): Promise<ReviewerAccount[]>;
  findById(id: string): Promise<ReviewerAccount | undefined>;
  findByEmail(email: string): Promise<ReviewerAccount | undefined>;
  save(account: ReviewerAccount): Promise<void>;
  count(): Promise<number>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const STATUSES: readonly ReviewerStatus[] = ["INVITED", "AUTHORIZED", "PAUSED", "REVOKED"];

function parseDocument(value: unknown): ReviewersDocument {
  if (!isRecord(value) || value.schemaVersion !== REVIEWER_ACCOUNT_SCHEMA_VERSION || !Array.isArray(value.reviewers)) {
    throw new Error("reviewers.json must contain {schemaVersion:1,reviewers:[...]}");
  }
  const reviewers = value.reviewers.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`Reviewer ${index} must be an object`);
    for (const field of ["id", "email", "displayName", "invitedAt", "invitedBy", "note"] as const) {
      if (typeof entry[field] !== "string") throw new Error(`Reviewer ${index}.${field} is required`);
    }
    if (!STATUSES.includes(entry.status as ReviewerStatus)) throw new Error(`Reviewer ${index}.status is invalid`);
    if (!Number.isSafeInteger(entry.sessionEpoch) || (entry.sessionEpoch as number) < 0) throw new Error(`Reviewer ${index}.sessionEpoch is invalid`);
    return entry as unknown as ReviewerAccount;
  });
  const emails = new Set<string>();
  for (const reviewer of reviewers) {
    if (emails.has(reviewer.email)) throw new Error(`Duplicate reviewer email: ${reviewer.email}`);
    emails.add(reviewer.email);
  }
  return { schemaVersion: REVIEWER_ACCOUNT_SCHEMA_VERSION, reviewers };
}

export class MemoryReviewerStore implements ReviewerStore {
  private reviewers: ReviewerAccount[] = [];
  constructor(seed: ReviewerAccount[] = []) { this.reviewers = structuredClone(seed); }
  async list() { return structuredClone(this.reviewers); }
  async findById(id: string) { return structuredClone(this.reviewers.find((entry) => entry.id === id)); }
  async findByEmail(email: string) {
    const normalized = email.trim().toLowerCase();
    return structuredClone(this.reviewers.find((entry) => entry.email === normalized));
  }
  async count() { return this.reviewers.length; }
  async save(account: ReviewerAccount) {
    this.reviewers = [...this.reviewers.filter((entry) => entry.id !== account.id), structuredClone(account)];
  }
}

export class FileReviewerStore implements ReviewerStore {
  private readonly filePath: string;
  private reviewers?: ReviewerAccount[];
  private queue: Promise<void> = Promise.resolve();

  constructor(filePath: string) { this.filePath = filePath; }

  private async load(): Promise<ReviewerAccount[]> {
    if (this.reviewers) return this.reviewers;
    try {
      this.reviewers = parseDocument(JSON.parse(await readFile(this.filePath, "utf8"))).reviewers;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") this.reviewers = [];
      else throw error;
    }
    return this.reviewers;
  }

  private async persist(): Promise<void> {
    const reviewers = await this.load();
    await mkdir(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ schemaVersion: REVIEWER_ACCOUNT_SCHEMA_VERSION, reviewers }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, this.filePath);
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async list() { return structuredClone(await this.load()); }
  async findById(id: string) { return structuredClone((await this.load()).find((entry) => entry.id === id)); }
  async findByEmail(email: string) {
    const normalized = email.trim().toLowerCase();
    return structuredClone((await this.load()).find((entry) => entry.email === normalized));
  }
  async count() { return (await this.load()).length; }
  save(account: ReviewerAccount): Promise<void> {
    return this.exclusive(async () => {
      const reviewers = await this.load();
      const index = reviewers.findIndex((entry) => entry.id === account.id);
      if (index >= 0) reviewers[index] = structuredClone(account);
      else reviewers.push(structuredClone(account));
      await this.persist();
    });
  }
}

/**
 * Player-facing application decisions are written here (one writer: this
 * service) and read by the player service to render status.
 */
export class FileReviewerDecisionStore {
  private readonly filePath: string;
  private queue: Promise<void> = Promise.resolve();

  constructor(filePath: string) { this.filePath = filePath; }

  async list(): Promise<ReviewerApplicationDecision[]> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.filePath, "utf8"));
      if (!isRecord(parsed) || !Array.isArray(parsed.decisions)) return [];
      return parsed.decisions as ReviewerApplicationDecision[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  append(decision: ReviewerApplicationDecision): Promise<void> {
    const operation = this.queue.then(async () => {
      const decisions = (await this.list()).filter((entry) => entry.applicationId !== decision.applicationId);
      decisions.push(decision);
      const document: ReviewerDecisionReceiptsDocument = { schemaVersion: 1, decisions };
      await mkdir(dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await rename(temporary, this.filePath);
    });
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }
}
