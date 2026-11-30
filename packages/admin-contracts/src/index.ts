import type { PuzzlePackage, PuzzleStatus } from "../../domain/src/types.ts";

export const ADMIN_API_PREFIX = "/api/admin";
export const ADMIN_AUDIENCE = "admin-api" as const;
export const ADMIN_SESSION_TTL_SECONDS = 8 * 60 * 60;
export const DEFAULT_ADMIN_API_ORIGIN = "http://127.0.0.1:4200";
export const DEFAULT_ADMIN_WEB_ORIGIN = "http://127.0.0.1:4300";

export interface AdminConfig {
  host: string;
  port: number;
  sessionSecret: string;
  admin?: { id: string; email: string; passwordHash: string };
  actionConfirmation?: string;
  webOrigins: readonly string[];
  dataDir: string;
  playerUsersFile: string;
}

export interface AdminIdentity {
  id: string;
  email: string;
}

export interface AdminSession {
  tokenHash: string;
  admin: AdminIdentity;
  audience: typeof ADMIN_AUDIENCE;
  expiresAt: string;
  createdAt: string;
}

export type AdminAuditAction =
  | "CREATE_DRAFT"
  | "SUBMIT_PUZZLE"
  | "APPROVE_PUZZLE"
  | "PUBLISH_PUZZLE"
  | "DEPRECATE_PUZZLE";

export interface AdminAuditEntry {
  id: string;
  actor: AdminIdentity;
  at: string;
  object: { type: "puzzle"; id: string; version: number };
  action: AdminAuditAction;
  reason: string;
  traceId: string;
}

export interface AdminPuzzleSummary {
  id: string;
  version: number;
  title: string;
  status: PuzzleStatus;
  updatedAt: string;
}

export interface AdminUser {
  id: string;
  email: string;
  emailVerified: boolean;
  createdAt: string;
  displayName?: string;
}

export interface AdminErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
  traceId: string;
}

export interface PublishedPuzzleFile {
  schemaVersion: 1;
  puzzles: ReturnType<typeof import("../../domain/src/puzzle-schema.ts").publicPuzzle>[];
}

export type { PuzzlePackage };
