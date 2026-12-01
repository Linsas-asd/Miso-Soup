import { resolve } from "node:path";
import { loadPuzzleStorageConfig } from "../../../packages/domain/src/index.ts";
import { DEFAULT_ADMIN_WEB_ORIGIN, type AdminConfig } from "../../../packages/admin-contracts/src/index.ts";
import { DEFAULT_REVIEWER_WEB_ORIGIN } from "../../../packages/reviewer-contracts/src/index.ts";
import { decodeAdminPasswordHash, hasStrongAdminSecret } from "./auth.ts";

export type Environment = Readonly<Record<string, string | undefined>>;

export class AdminConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminConfigurationError";
  }
}

function required(env: Environment, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new AdminConfigurationError(`${name} is required`);
  return value;
}

function secret(env: Environment, name: string): string {
  const value = required(env, name);
  if (!hasStrongAdminSecret(value)) throw new AdminConfigurationError(`${name} must contain at least 32 bytes`);
  return value;
}

function port(value: string | undefined): number {
  const parsed = Number(value ?? 4200);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new AdminConfigurationError("ADMIN_API_PORT must be an integer from 1 to 65535");
  }
  return parsed;
}

function origins(value: string | undefined, fallback: string, name: string): string[] {
  const entries = (value ?? fallback).split(",").map((entry) => entry.trim()).filter(Boolean);
  if (entries.length === 0) throw new AdminConfigurationError(`${name} must contain at least one origin`);
  for (const entry of entries) {
    let parsed: URL;
    try { parsed = new URL(entry); } catch { throw new AdminConfigurationError(`Invalid ${name} entry: ${entry}`); }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.origin !== entry) {
      throw new AdminConfigurationError(`${name} entries must be exact HTTP(S) origins: ${entry}`);
    }
  }
  return [...new Set(entries)];
}

export function assertArgon2idHash(value: string, name = "ADMIN_PASSWORD_HASH"): void {
  if (!decodeAdminPasswordHash(value)) {
    throw new AdminConfigurationError(`${name} must be an Argon2id PHC hash with m>=19456, t>=2, p>=1, a 16-byte salt and a 32-byte tag`);
  }
}

export function loadAdminConfig(env: Environment = process.env, cwd = process.cwd()): AdminConfig {
  const sessionSecret = secret(env, "ADMIN_SESSION_SECRET");
  const playerSessionSecret = env.PLAYER_SESSION_SECRET?.trim();
  if (playerSessionSecret && (sessionSecret === playerSessionSecret || required(env, "ADMIN_ACTION_CONFIRMATION") === playerSessionSecret)) {
    throw new AdminConfigurationError("Admin secrets must not reuse PLAYER_SESSION_SECRET");
  }
  const actionConfirmation = secret(env, "ADMIN_ACTION_CONFIRMATION");
  const setupToken = env.ADMIN_SETUP_TOKEN?.trim();
  if (setupToken !== undefined && !hasStrongAdminSecret(setupToken)) {
    throw new AdminConfigurationError("ADMIN_SETUP_TOKEN must contain at least 32 bytes");
  }
  const dataDir = resolve(cwd, env.ADMIN_DATA_DIR?.trim() || "data/admin");
  const adminEmail = env.ADMIN_EMAIL?.trim().toLowerCase();
  const adminPasswordHash = env.ADMIN_PASSWORD_HASH?.trim();
  if (!setupToken && (!adminEmail || !adminPasswordHash)) {
    throw new AdminConfigurationError("ADMIN_EMAIL and ADMIN_PASSWORD_HASH are required unless ADMIN_SETUP_TOKEN is configured for first-run bootstrap");
  }
  if (adminPasswordHash) assertArgon2idHash(adminPasswordHash);
  const host = env.ADMIN_API_HOST?.trim() || "127.0.0.1";
  const storage = loadPuzzleStorageConfig(env, cwd);
  return {
    host,
    port: port(env.ADMIN_API_PORT),
    sessionSecret,
    ...(adminEmail && adminPasswordHash ? { admin: { id: "deployment-admin", email: adminEmail, passwordHash: adminPasswordHash } } : {}),
    ...(setupToken ? { setupToken } : {}),
    actionConfirmation,
    webOrigins: origins(env.ADMIN_WEB_ORIGINS, DEFAULT_ADMIN_WEB_ORIGIN, "ADMIN_WEB_ORIGINS"),
    reviewerWebOrigins: origins(env.REVIEWER_WEB_ORIGINS, DEFAULT_REVIEWER_WEB_ORIGIN, "REVIEWER_WEB_ORIGINS"),
    dataDir,
    adminAccountsFile: resolve(cwd, env.ADMIN_ACCOUNTS_FILE?.trim() || `${env.ADMIN_DATA_DIR?.trim() || "data/admin"}/admin-accounts.json`),
    hostConfigPath: resolve(cwd, env.HOST_CONFIG_PATH?.trim() || `${env.ADMIN_DATA_DIR?.trim() || "data/admin"}/host-config.json`),
    hostSecretsPath: resolve(cwd, env.HOST_SECRETS_PATH?.trim() || `${env.ADMIN_DATA_DIR?.trim() || "data/admin"}/host-secrets.json`),
    assistConfigPath: resolve(cwd, env.ASSIST_CONFIG_PATH?.trim() || `${env.ADMIN_DATA_DIR?.trim() || "data/admin"}/assist-config.json`),
    assistSecretsPath: resolve(cwd, env.ASSIST_SECRETS_PATH?.trim() || `${env.ADMIN_DATA_DIR?.trim() || "data/admin"}/assist-secrets.json`),
    reviewerAccountsFile: resolve(cwd, env.REVIEWER_ACCOUNTS_FILE?.trim() || `${env.ADMIN_DATA_DIR?.trim() || "data/admin"}/reviewers.json`),
    reviewerAssignmentsFile: resolve(cwd, env.REVIEWER_ASSIGNMENTS_FILE?.trim() || `${env.ADMIN_DATA_DIR?.trim() || "data/admin"}/review-assignments.json`),
    reviewerDecisionsFile: resolve(cwd, env.REVIEWER_DECISIONS_FILE?.trim() || `${env.ADMIN_DATA_DIR?.trim() || "data/admin"}/reviewer-decisions.json`),
    assistRunsFile: resolve(cwd, env.ASSIST_RUNS_FILE?.trim() || `${env.ADMIN_DATA_DIR?.trim() || "data/admin"}/assist-runs.json`),
    playerUsersFile: env.PLAYER_USERS_FILE?.trim()
      ? resolve(cwd, env.PLAYER_USERS_FILE.trim())
      : resolve(storage.playerStorePath, "players.json"),
    ...storage,
  };
}
