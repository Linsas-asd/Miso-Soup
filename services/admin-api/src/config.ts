import { resolve } from "node:path";
import { loadPuzzleStorageConfig } from "../../../packages/domain/src/index.ts";
import { DEFAULT_ADMIN_WEB_ORIGIN, type AdminConfig } from "../../../packages/admin-contracts/src/index.ts";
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

function origins(value: string | undefined): string[] {
  const entries = (value ?? DEFAULT_ADMIN_WEB_ORIGIN).split(",").map((entry) => entry.trim()).filter(Boolean);
  if (entries.length === 0) throw new AdminConfigurationError("ADMIN_WEB_ORIGINS must contain at least one origin");
  for (const entry of entries) {
    let parsed: URL;
    try { parsed = new URL(entry); } catch { throw new AdminConfigurationError(`Invalid ADMIN_WEB_ORIGINS entry: ${entry}`); }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.origin !== entry) {
      throw new AdminConfigurationError(`ADMIN_WEB_ORIGINS entries must be exact HTTP(S) origins: ${entry}`);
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
  const email = required(env, "ADMIN_EMAIL").toLowerCase();
  const passwordHash = required(env, "ADMIN_PASSWORD_HASH");
  const actionConfirmation = secret(env, "ADMIN_ACTION_CONFIRMATION");
  assertArgon2idHash(passwordHash);
  const host = env.ADMIN_API_HOST?.trim() || "127.0.0.1";
  const storage = loadPuzzleStorageConfig(env, cwd);
  return {
    host,
    port: port(env.ADMIN_API_PORT),
    sessionSecret,
    admin: { id: "deployment-admin", email, passwordHash },
    actionConfirmation,
    webOrigins: origins(env.ADMIN_WEB_ORIGINS),
    dataDir: resolve(cwd, env.ADMIN_DATA_DIR?.trim() || "data/admin"),
    playerUsersFile: env.PLAYER_USERS_FILE?.trim()
      ? resolve(cwd, env.PLAYER_USERS_FILE.trim())
      : resolve(storage.playerStorePath, "players.json"),
    ...storage,
  };
}
