import type { PuzzlePackage, PuzzleStatus } from "../../domain/src/types.ts";
import type { PublishedPuzzleCatalog } from "../../domain/src/published-puzzles.ts";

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
  /** When present, exactly one first-run administrator can be created with this token. */
  setupToken?: string;
  actionConfirmation?: string;
  webOrigins: readonly string[];
  /** Origins allowed to call the reviewer endpoints; kept separate from the admin console. */
  reviewerWebOrigins: readonly string[];
  dataDir: string;
  adminAccountsFile: string;
  hostConfigPath: string;
  hostSecretsPath: string;
  assistConfigPath: string;
  assistSecretsPath: string;
  reviewerAccountsFile: string;
  reviewerAssignmentsFile: string;
  reviewerDecisionsFile: string;
  assistRunsFile: string;
  playerUsersFile: string;
  publishedCatalogPath: string;
  privateStorePath: string;
  playerStorePath: string;
  catalogVersion?: string;
}

export interface AdminIdentity {
  id: string;
  email: string;
}

export interface AdminSession {
  tokenHash: string;
  admin: AdminIdentity;
  audience: typeof ADMIN_AUDIENCE;
  epoch: number;
  expiresAt: string;
  createdAt: string;
}

export type AdminAuditAction =
  | "CREATE_DRAFT"
  | "SAVE_DRAFT"
  | "SUBMIT_PUZZLE"
  | "AUTO_CHECK_PUZZLE"
  | "HUMAN_REVIEW_PUZZLE"
  | "PLAYTEST_PUZZLE"
  | "APPROVE_PUZZLE"
  | "PUBLISH_PUZZLE"
  | "DEPRECATE_PUZZLE"
  | "ROLLBACK_PUZZLE"
  | "CREATE_IDEA"
  | "APPROVE_IDEA"
  | "REJECT_IDEA"
  | "ADMIN_BOOTSTRAP"
  | "ADMIN_PASSWORD_CHANGE"
  | "ADMIN_REVOKE_SESSIONS"
  | "HOST_CONFIG_CREATE"
  | "HOST_CONFIG_TEST"
  | "HOST_CONFIG_ACTIVATE"
  | "HOST_CONFIG_ROLLBACK"
  | "REVIEWER_INVITE"
  | "REVIEWER_APPLICATION_REJECT"
  | "REVIEWER_ACTIVATE"
  | "REVIEWER_AUTHORIZE"
  | "REVIEWER_PAUSE"
  | "REVIEWER_REVOKE"
  | "REVIEWER_ASSIGN"
  | "REVIEWER_TRANSFER"
  | "REVIEWER_WITHDRAW"
  | "REVIEWER_DECISION"
  | "ASSIST_CONFIG_CREATE"
  | "ASSIST_CONFIG_TEST"
  | "ASSIST_CONFIG_ACTIVATE"
  | "ASSIST_CONFIG_ROLLBACK"
  | "ASSIST_RUN";

export interface AdminAuditEntry {
  id: string;
  actor: AdminIdentity;
  at: string;
  object:
    | { type: "puzzle"; id: string; version: number }
    | { type: "idea"; id: string; version: 1 }
    | { type: "admin"; id: string; version: 1 }
    | { type: "host-config"; id: string; version: number }
    | { type: "reviewer"; id: string; version: 1 }
    | { type: "assignment"; id: string; version: number }
    | { type: "assist-config"; id: string; version: number }
    | { type: "assist-run"; id: string; version: number };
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

export type PublishedPuzzleFile = PublishedPuzzleCatalog;

export type { PuzzlePackage };
