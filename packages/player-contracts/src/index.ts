import type { PublicPuzzle } from "../../domain/src/types.ts";
import type { ReviewerApplication } from "../../reviewer-contracts/src/index.ts";

export const PLAYER_AUDIENCE = "player-api" as const;
export const DEFAULT_PLAYER_USERS_PATH = "data/player/players.json";
export const DEFAULT_REVIEWER_DECISIONS_PATH = "data/admin/reviewer-decisions.json";

export interface PlayerUser {
  id: string;
  email: string;
  passwordHash: string;
  emailVerified: boolean;
  displayName?: string;
  createdAt: string;
}

export interface PlayerSession {
  tokenHash: string;
  userId: string;
  audience: typeof PLAYER_AUDIENCE;
  expiresAt: string;
  createdAt: string;
}

export type PlayerTokenPurpose = "verify" | "reset";

export interface PlayerToken {
  tokenHash: string;
  userId: string;
  purpose: PlayerTokenPurpose;
  expiresAt: string;
  usedAt?: string;
  failures: number;
  createdAt: string;
}

export interface PlayerNote {
  userId: string;
  puzzleId: string;
  content: string;
  updatedAt: string;
}

export interface SendThrottle {
  key: string;
  lastSentAt: number;
}

/** All multi-step state transitions run exclusively, including token consumption. */
export interface PlayerStore {
  runExclusive<T>(operation: () => Promise<T>): Promise<T>;
  getPlayerByEmail(email: string): Promise<PlayerUser | undefined>;
  getPlayerById(id: string): Promise<PlayerUser | undefined>;
  putPlayer(player: PlayerUser): Promise<void>;
  getSession(tokenHash: string): Promise<PlayerSession | undefined>;
  putSession(session: PlayerSession): Promise<void>;
  deleteSession(tokenHash: string): Promise<void>;
  deleteSessionsForUser(userId: string): Promise<void>;
  putToken(token: PlayerToken): Promise<void>;
  getToken(tokenHash: string): Promise<PlayerToken | undefined>;
  deleteToken(tokenHash: string): Promise<void>;
  deleteTokensForUser(userId: string, purpose: PlayerTokenPurpose): Promise<void>;
  getNote(userId: string, puzzleId: string): Promise<PlayerNote | undefined>;
  putNote(note: PlayerNote): Promise<void>;
  countNotesForUser(userId: string): Promise<number>;
  getSendThrottle(key: string): Promise<SendThrottle | undefined>;
  putSendThrottle(throttle: SendThrottle): Promise<void>;
  getReviewerApplication(userId: string): Promise<ReviewerApplication | undefined>;
  putReviewerApplication(application: ReviewerApplication): Promise<void>;
  health(): Promise<{ ok: boolean }>;
}

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  actionUrl?: string;
}

export interface EmailProvider {
  send(message: EmailMessage): Promise<void>;
  /** Optional preflight used only to return the same 503 to every account. */
  isConfigured?(): Promise<boolean>;
}

export type PuzzleCatalogItem = PublicPuzzle;

export interface PuzzleCatalog {
  schemaVersion: 1;
  catalogVersion: string;
  puzzles: PuzzleCatalogItem[];
  catalogHash: string;
}
