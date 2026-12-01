import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { EmailMessage, EmailProvider, PlayerNote, PlayerSession, PlayerStore, PlayerToken, PlayerUser, SendThrottle } from "../../../packages/player-contracts/src/index.ts";
import type { ReviewerApplication } from "../../../packages/reviewer-contracts/src/index.ts";

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const TOKEN_TTL_MS = 30 * 60 * 1000;
export const tokenHash = (token: string): string => createHash("sha256").update(token).digest("hex");
export const newToken = (): string => randomBytes(32).toString("base64url");

interface Snapshot {
  version: 1;
  players: PlayerUser[];
  sessions: PlayerSession[];
  tokens: PlayerToken[];
  notes: PlayerNote[];
  sendThrottles: SendThrottle[];
  reviewerApplications: ReviewerApplication[];
}

const emptySnapshot = (): Snapshot => ({ version: 1, players: [], sessions: [], tokens: [], notes: [], sendThrottles: [], reviewerApplications: [] });

export class UnconfiguredEmailProvider implements EmailProvider {
  async isConfigured() { return false; }
  async send(_message: EmailMessage): Promise<void> {
    throw new Error("MAIL_NOT_CONFIGURED");
  }
}

export class MemoryPlayerStore implements PlayerStore {
  private snapshot: Snapshot = emptySnapshot();
  private queue: Promise<unknown> = Promise.resolve();

  runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  async getPlayerByEmail(email: string) { return this.snapshot.players.find((player) => player.email === email); }
  async getPlayerById(id: string) { return this.snapshot.players.find((player) => player.id === id); }
  async putPlayer(player: PlayerUser) { this.snapshot.players = [...this.snapshot.players.filter((item) => item.id !== player.id), structuredClone(player)]; }
  async getSession(tokenHash: string) { return this.snapshot.sessions.find((item) => item.tokenHash === tokenHash); }
  async putSession(session: PlayerSession) { this.snapshot.sessions.push(structuredClone(session)); }
  async deleteSession(tokenHash: string) { this.snapshot.sessions = this.snapshot.sessions.filter((item) => item.tokenHash !== tokenHash); }
  async deleteSessionsForUser(userId: string) { this.snapshot.sessions = this.snapshot.sessions.filter((item) => item.userId !== userId); }
  async putToken(token: PlayerToken) { this.snapshot.tokens = [...this.snapshot.tokens.filter((item) => item.tokenHash !== token.tokenHash), structuredClone(token)]; }
  async getToken(tokenHash: string) { return this.snapshot.tokens.find((item) => item.tokenHash === tokenHash); }
  async deleteToken(tokenHash: string) { this.snapshot.tokens = this.snapshot.tokens.filter((item) => item.tokenHash !== tokenHash); }
  async deleteTokensForUser(userId: string, purpose: PlayerToken["purpose"]) { this.snapshot.tokens = this.snapshot.tokens.filter((item) => !(item.userId === userId && item.purpose === purpose)); }
  async getNote(userId: string, puzzleId: string) { return this.snapshot.notes.find((item) => item.userId === userId && item.puzzleId === puzzleId); }
  async putNote(note: PlayerNote) { this.snapshot.notes = [...this.snapshot.notes.filter((item) => !(item.userId === note.userId && item.puzzleId === note.puzzleId)), structuredClone(note)]; }
  async countNotesForUser(userId: string) { return this.snapshot.notes.filter((item) => item.userId === userId).length; }
  async getSendThrottle(key: string) { return this.snapshot.sendThrottles.find((item) => item.key === key); }
  async putSendThrottle(throttle: SendThrottle) { this.snapshot.sendThrottles = [...this.snapshot.sendThrottles.filter((item) => item.key !== throttle.key), { ...throttle }]; }
  async getReviewerApplication(userId: string) { return this.snapshot.reviewerApplications.find((item) => item.playerId === userId); }
  async putReviewerApplication(application: ReviewerApplication) { this.snapshot.reviewerApplications = [...this.snapshot.reviewerApplications.filter((item) => item.playerId !== application.playerId), structuredClone(application)]; }
  async health() { return { ok: true }; }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSnapshot(value: unknown): value is Snapshot {
  if (!isRecord(value) || value.version !== 1) return false;
  return ["players", "sessions", "tokens", "notes", "sendThrottles"].every((key) => Array.isArray(value[key]));
}

/** JSON snapshot persistence with serialized writes and same-directory atomic rename. */
export class JsonPlayerStore implements PlayerStore {
  private readonly players = new Map<string, PlayerUser>();
  private readonly sessions = new Map<string, PlayerSession>();
  private readonly tokens = new Map<string, PlayerToken>();
  private readonly notes = new Map<string, PlayerNote>();
  private readonly sendThrottles = new Map<string, SendThrottle>();
  private readonly reviewerApplications = new Map<string, ReviewerApplication>();
  private queue: Promise<unknown> = Promise.resolve();
  private loadPromise?: Promise<void>;
  private loadError = false;

  private readonly filePath: string;

  constructor(filePath: string) { this.filePath = filePath; }

  private async load(): Promise<void> {
    this.loadPromise ??= (async () => {
      try {
        const parsed: unknown = JSON.parse(await readFile(this.filePath, "utf8"));
        if (!isSnapshot(parsed)) throw new Error("Invalid player snapshot");
        for (const player of parsed.players) this.players.set(player.id, player);
        for (const session of parsed.sessions) this.sessions.set(session.tokenHash, session);
        for (const token of parsed.tokens) this.tokens.set(token.tokenHash, token);
        for (const note of parsed.notes) this.notes.set(noteKey(note.userId, note.puzzleId), note);
        for (const throttle of parsed.sendThrottles) this.sendThrottles.set(throttle.key, throttle);
        for (const application of parsed.reviewerApplications ?? []) this.reviewerApplications.set(application.playerId, application);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.loadError = true;
      }
    })();
    return this.loadPromise;
  }

  runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      await this.load();
      if (this.loadError) throw new Error("PLAYER_STORAGE_UNAVAILABLE");
      return operation();
    });
    this.queue = result.catch(() => undefined);
    return result;
  }

  private snapshot(): Snapshot {
    return { version: 1, players: [...this.players.values()], sessions: [...this.sessions.values()], tokens: [...this.tokens.values()], notes: [...this.notes.values()], sendThrottles: [...this.sendThrottles.values()], reviewerApplications: [...this.reviewerApplications.values()] };
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(this.snapshot()), { encoding: "utf8", mode: 0o600 });
      await rename(temporary, this.filePath);
    } finally {
      await import("node:fs/promises").then(({ rm }) => rm(temporary, { force: true }));
    }
  }

  async getPlayerByEmail(email: string) { return [...this.players.values()].find((player) => player.email === email); }
  async getPlayerById(id: string) { return this.players.get(id); }
  async putPlayer(player: PlayerUser) { this.players.set(player.id, structuredClone(player)); await this.persist(); }
  async getSession(tokenHash: string) { return this.sessions.get(tokenHash); }
  async putSession(session: PlayerSession) { this.sessions.set(session.tokenHash, structuredClone(session)); await this.persist(); }
  async deleteSession(tokenHash: string) { this.sessions.delete(tokenHash); await this.persist(); }
  async deleteSessionsForUser(userId: string) { for (const [key, session] of this.sessions) if (session.userId === userId) this.sessions.delete(key); await this.persist(); }
  async putToken(token: PlayerToken) { this.tokens.set(token.tokenHash, structuredClone(token)); await this.persist(); }
  async getToken(tokenHash: string) { return this.tokens.get(tokenHash); }
  async deleteToken(tokenHash: string) { this.tokens.delete(tokenHash); await this.persist(); }
  async deleteTokensForUser(userId: string, purpose: PlayerToken["purpose"]) { for (const [key, token] of this.tokens) if (token.userId === userId && token.purpose === purpose) this.tokens.delete(key); await this.persist(); }
  async getNote(userId: string, puzzleId: string) { return this.notes.get(noteKey(userId, puzzleId)); }
  async putNote(note: PlayerNote) { this.notes.set(noteKey(note.userId, note.puzzleId), structuredClone(note)); await this.persist(); }
  async countNotesForUser(userId: string) { return [...this.notes.values()].filter((note) => note.userId === userId).length; }
  async getSendThrottle(key: string) { return this.sendThrottles.get(key); }
  async putSendThrottle(throttle: SendThrottle) { this.sendThrottles.set(throttle.key, { ...throttle }); await this.persist(); }
  async getReviewerApplication(userId: string) { return this.reviewerApplications.get(userId); }
  async putReviewerApplication(application: ReviewerApplication) { this.reviewerApplications.set(application.playerId, structuredClone(application)); await this.persist(); }
  async health() {
    await this.load();
    try {
      const { mkdtemp, rm } = await import("node:fs/promises");
      const { join } = await import("node:path");
      await mkdir(dirname(this.filePath), { recursive: true });
      const probe = await mkdtemp(join(dirname(this.filePath), ".player-api-health-"));
      await rm(probe, { recursive: true, force: true });
      return { ok: !this.loadError };
    } catch { return { ok: false }; }
  }
}

function noteKey(userId: string, puzzleId: string): string { return `${userId}:${puzzleId}`; }

export function createDefaultStore(dataDir: string): PlayerStore {
  return new JsonPlayerStore(resolve(dataDir, "players.json"));
}
