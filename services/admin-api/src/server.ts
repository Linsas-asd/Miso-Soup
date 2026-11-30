import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { validatePuzzle } from "../../../packages/domain/src/index.ts";
import type { PuzzlePackage, PuzzleStatus } from "../../../packages/domain/src/types.ts";
import {
  ADMIN_API_PREFIX,
  DEFAULT_ADMIN_WEB_ORIGIN,
  type AdminAuditAction,
  type AdminAuditEntry,
  type AdminConfig,
  type AdminIdentity,
  type AdminUser,
} from "../../../packages/admin-contracts/src/index.ts";
import { DEFAULT_PLAYER_USERS_PATH } from "../../../packages/player-contracts/src/index.ts";
import { createAdminSession, hasStrongAdminSecret, hashToken, readAdminSession, verifyAdminPassword } from "./auth.ts";
import { AdminConfigurationError, assertArgon2idHash, loadAdminConfig } from "./config.ts";
import { FileAdminRepository, MemoryAdminRepository, type AdminRepository } from "./repository.ts";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const TRANSITIONS = {
  submit: { from: ["DRAFT"], to: "SUBMITTED", action: "SUBMIT_PUZZLE", profile: "draft" },
  approve: { from: ["SUBMITTED"], to: "APPROVED", action: "APPROVE_PUZZLE", profile: "draft" },
  publish: { from: ["APPROVED"], to: "PUBLISHED", action: "PUBLISH_PUZZLE", profile: "publish" },
  deprecate: { from: ["PUBLISHED"], to: "DEPRECATED", action: "DEPRECATE_PUZZLE", profile: "draft" },
} as const;
type TransitionName = keyof typeof TRANSITIONS;

type Route =
  | { kind: "login" | "logout" | "me" | "puzzles" | "audit" | "users" }
  | { kind: "transition"; id: string; transition: TransitionName };

export interface CreateAdminApiOptions {
  admin?: AdminConfig["admin"];
  sessionSecret?: string;
  actionConfirmation?: string;
  webOrigins?: readonly string[];
  playerUsersFile?: string;
  repository?: AdminRepository;
  clock?: () => Date;
}

export interface AdminApi {
  server: Server;
  repository: AdminRepository;
  close(): Promise<void>;
}

class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function errorResponse(status: number, code: string, message: string, traceId: string, details?: Record<string, unknown>): Response {
  return json(status, { error: { code, message, ...(details ? { details } : {}) }, traceId });
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
    throw new ApiError(415, "CONTENT_TYPE_INVALID", "Content-Type must be application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new ApiError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 2 MB");
    chunks.push(buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!isRecord(value)) throw new Error("not an object");
    return value;
  } catch {
    throw new ApiError(400, "JSON_INVALID", "Request body must be a valid JSON object");
  }
}

function confirmationMatches(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function matchRoute(pathname: string): Route | undefined {
  if (pathname === `${ADMIN_API_PREFIX}/login`) return { kind: "login" };
  if (pathname === `${ADMIN_API_PREFIX}/logout`) return { kind: "logout" };
  if (pathname === `${ADMIN_API_PREFIX}/me`) return { kind: "me" };
  if (pathname === `${ADMIN_API_PREFIX}/puzzles`) return { kind: "puzzles" };
  if (pathname === `${ADMIN_API_PREFIX}/audit`) return { kind: "audit" };
  if (pathname === `${ADMIN_API_PREFIX}/users`) return { kind: "users" };
  const match = /^\/api\/admin\/puzzles\/([a-z0-9_]+)\/(submit|approve|publish|deprecate)$/.exec(pathname);
  if (match?.[1] && match[2]) return { kind: "transition", id: match[1], transition: match[2] as TransitionName };
  return undefined;
}

function allowedMethods(route: Route): string {
  if (route.kind === "transition") return "POST, OPTIONS";
  if (route.kind === "puzzles") return "GET, POST, OPTIONS";
  if (["login", "logout"].includes(route.kind)) return "POST, OPTIONS";
  return "GET, OPTIONS";
}

async function readPlayerUsers(filePath: string): Promise<AdminUser[]> {
  let raw: string;
  try { raw = await readFile(filePath, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new ApiError(500, "PLAYER_DIRECTORY_UNAVAILABLE", "Player directory is unavailable");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new ApiError(500, "PLAYER_DIRECTORY_INVALID", "Player directory must be valid JSON"); }
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.players)) {
    throw new ApiError(500, "PLAYER_DIRECTORY_INVALID", "Player directory must contain {version:1,players:[...]}");
  }
  const ids = new Set<string>();
  return parsed.players.map((value, index) => {
    if (!isRecord(value) || typeof value.id !== "string" || !value.id || typeof value.email !== "string" || !value.email
      || typeof value.emailVerified !== "boolean" || typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt))
      || (value.displayName !== undefined && typeof value.displayName !== "string")) {
      throw new ApiError(500, "PLAYER_DIRECTORY_INVALID", `Player directory contains an invalid user at index ${index}`);
    }
    if (ids.has(value.id)) throw new ApiError(500, "PLAYER_DIRECTORY_INVALID", `Player directory contains duplicate user ${value.id}`);
    ids.add(value.id);
    return {
      id: value.id,
      email: value.email,
      emailVerified: value.emailVerified,
      createdAt: value.createdAt,
      ...(typeof value.displayName === "string" ? { displayName: value.displayName } : {}),
    };
  });
}

export function createAdminApi(options: CreateAdminApiOptions = {}): AdminApi {
  if (options.admin && (!options.sessionSecret || !options.actionConfirmation)) {
    throw new AdminConfigurationError("Admin session secret and action confirmation are required when an administrator is configured");
  }
  if (options.sessionSecret !== undefined && !hasStrongAdminSecret(options.sessionSecret)) {
    throw new AdminConfigurationError("ADMIN_SESSION_SECRET must contain at least 32 bytes");
  }
  if (options.actionConfirmation !== undefined && !hasStrongAdminSecret(options.actionConfirmation)) {
    throw new AdminConfigurationError("ADMIN_ACTION_CONFIRMATION must contain at least 32 bytes");
  }
  if (options.admin) assertArgon2idHash(options.admin.passwordHash);
  const repository = options.repository ?? new MemoryAdminRepository();
  const clock = options.clock ?? (() => new Date());
  const sessions = new Map<string, { admin: AdminIdentity; expiresAt: string }>();
  const loginAttempts = new Map<string, { count: number; resetAt: number }>();
  const webOrigins = new Set(options.webOrigins ?? [DEFAULT_ADMIN_WEB_ORIGIN]);
  let mutationQueue: Promise<void> = Promise.resolve();

  function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = mutationQueue.then(operation, operation);
    mutationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  function authenticate(request: IncomingMessage): { token: string; admin: AdminIdentity } {
    const header = request.headers.authorization;
    const match = /^Bearer ([^\s]+)$/i.exec(header ?? "");
    if (!match?.[1] || !options.sessionSecret) throw new ApiError(401, "UNAUTHENTICATED", "Administrator authentication required");
    const session = readAdminSession(match[1], options.sessionSecret, clock());
    const stored = session ? sessions.get(session.tokenHash) : undefined;
    if (!session || !stored || stored.expiresAt <= clock().toISOString()) {
      throw new ApiError(401, "UNAUTHENTICATED", "Administrator session is invalid or expired");
    }
    return { token: match[1], admin: stored.admin };
  }

  function requireConfirmation(request: IncomingMessage): void {
    const header = request.headers["x-admin-confirmation"];
    if (!confirmationMatches(typeof header === "string" ? header : undefined, options.actionConfirmation)) {
      throw new ApiError(403, "CONFIRMATION_INVALID", "X-Admin-Confirmation must exactly match the deployment configuration");
    }
  }

  function requireReason(body: Record<string, unknown>): string {
    if (typeof body.reason !== "string" || !body.reason.trim() || body.reason.trim().length > 500) {
      throw new ApiError(400, "REASON_INVALID", "reason must contain 1–500 characters");
    }
    return body.reason.trim();
  }

  async function audit(admin: AdminIdentity, puzzle: PuzzlePackage, action: AdminAuditAction, reason: string, traceId: string): Promise<void> {
    const entry: AdminAuditEntry = {
      id: randomUUID(),
      actor: admin,
      at: clock().toISOString(),
      object: { type: "puzzle", id: puzzle.id, version: puzzle.version },
      action,
      reason,
      traceId,
    };
    await repository.appendAudit(entry);
  }

  const handler = async (request: IncomingMessage): Promise<Response> => {
    const traceId = randomUUID();
    try {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
      if (url.pathname !== ADMIN_API_PREFIX && !url.pathname.startsWith(`${ADMIN_API_PREFIX}/`)) {
        throw new ApiError(404, "NOT_FOUND", "Endpoint not found");
      }
      const route = matchRoute(url.pathname);
      if (!route) throw new ApiError(404, "NOT_FOUND", "Endpoint not found");
      const origin = request.headers.origin;
      if (origin && !webOrigins.has(origin)) throw new ApiError(403, "ORIGIN_REJECTED", "Request origin is not allowed");
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: { "Allow": allowedMethods(route), "Access-Control-Max-Age": "600" } });
      }
      const method = request.method ?? "GET";
      const expected = route.kind === "puzzles" ? ["GET", "POST"] : route.kind === "transition" || ["login", "logout"].includes(route.kind) ? ["POST"] : ["GET"];
      if (!expected.includes(method)) throw new ApiError(405, "METHOD_NOT_ALLOWED", "Method not allowed");

      if (route.kind === "login") {
        const body = await readJson(request);
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        const password = typeof body.password === "string" ? body.password : "";
        const now = clock().getTime();
        const attemptKey = createHash("sha256").update(`${request.socket.remoteAddress ?? "unknown"}\0${email}`).digest("hex");
        const attempt = loginAttempts.get(attemptKey);
        if (attempt && attempt.resetAt > now && attempt.count >= 5) throw new ApiError(429, "RATE_LIMITED", "Too many login attempts. Try again later.");
        loginAttempts.set(attemptKey, attempt && attempt.resetAt > now ? { count: attempt.count + 1, resetAt: attempt.resetAt } : { count: 1, resetAt: now + 15 * 60 * 1000 });
        if (!options.admin || email !== options.admin.email || !verifyAdminPassword(options.admin.passwordHash, password)) {
          throw new ApiError(401, "LOGIN_FAILED", "Invalid administrator credentials");
        }
        loginAttempts.delete(attemptKey);
        const admin = { id: options.admin.id, email: options.admin.email };
        const { token, session } = createAdminSession(admin, options.sessionSecret ?? "", clock());
        sessions.set(session.tokenHash, { admin, expiresAt: session.expiresAt });
        return json(200, { data: { token, tokenType: "Bearer", expiresAt: session.expiresAt, admin }, traceId });
      }

      const { token, admin } = authenticate(request);
      if (route.kind === "logout") {
        sessions.delete(hashToken(token));
        return json(200, { data: { ok: true }, traceId });
      }
      if (route.kind === "me") return json(200, { data: { admin }, traceId });
      if (route.kind === "puzzles" && method === "GET") {
        return json(200, { data: await repository.listPuzzles(), traceId });
      }
      if (route.kind === "puzzles" && method === "POST") {
        requireConfirmation(request);
        const body = await readJson(request);
        const reason = requireReason(body);
        if (!isRecord(body.puzzle)) throw new ApiError(400, "PUZZLE_INVALID", "puzzle must be a JSON object");
        const now = clock().toISOString();
        const candidate = { ...body.puzzle, status: "DRAFT" as const, version: 1, createdAt: now, updatedAt: now };
        const result = validatePuzzle(candidate, { profile: "draft" });
        if (!result.ok || !result.value) throw new ApiError(400, "SCHEMA_INVALID", "Puzzle draft is invalid", { issues: result.issues });
        const puzzle = await exclusive(async () => {
          if (await repository.getPuzzle(result.value?.id ?? "")) throw new ApiError(409, "PUZZLE_EXISTS", "A puzzle with this id already exists");
          await repository.savePuzzle(result.value as PuzzlePackage);
          await audit(admin, result.value as PuzzlePackage, "CREATE_DRAFT", reason, traceId);
          return result.value as PuzzlePackage;
        });
        return json(201, { data: puzzle, traceId });
      }
      if (route.kind === "transition") {
        requireConfirmation(request);
        const body = await readJson(request);
        const reason = requireReason(body);
        const transition = TRANSITIONS[route.transition];
        const puzzle = await exclusive(async () => {
          const current = await repository.getPuzzle(route.id);
          if (!current) throw new ApiError(404, "PUZZLE_NOT_FOUND", "Puzzle not found");
          if (!(transition.from as readonly PuzzleStatus[]).includes(current.status)) {
            throw new ApiError(409, "INVALID_STATE", `Cannot ${route.transition} a puzzle in ${current.status} state`, { expected: transition.from, actual: current.status });
          }
          const candidate: PuzzlePackage = { ...current, status: transition.to, updatedAt: clock().toISOString() };
          const result = validatePuzzle(candidate, { profile: transition.profile });
          if (!result.ok || !result.value) throw new ApiError(400, "SCHEMA_INVALID", "Puzzle is invalid for this transition", { issues: result.issues });
          await repository.savePuzzle(result.value);
          await audit(admin, result.value, transition.action, reason, traceId);
          return result.value;
        });
        return json(200, { data: puzzle, traceId });
      }
      if (route.kind === "audit") {
        const requested = Number(url.searchParams.get("limit") ?? 100);
        const limit = Number.isInteger(requested) ? Math.min(200, Math.max(1, requested)) : 100;
        return json(200, { data: await repository.listAudit(limit), traceId });
      }
      if (route.kind === "users") return json(200, { data: await readPlayerUsers(options.playerUsersFile ?? resolve(DEFAULT_PLAYER_USERS_PATH)), traceId });
      throw new ApiError(404, "NOT_FOUND", "Endpoint not found");
    } catch (error) {
      if (error instanceof ApiError) {
        const headers = error.status === 405 ? { Allow: "POST, GET, OPTIONS" } : undefined;
        const response = errorResponse(error.status, error.code, error.message, traceId, Object.keys(error.details).length ? error.details : undefined);
        if (headers) for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
        return response;
      }
      console.error(JSON.stringify({ traceId, event: "admin_api_error", error: error instanceof Error ? error.message : String(error) }));
      return errorResponse(500, "INTERNAL_ERROR", "Internal server error", traceId);
    }
  };

  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    let result: Response;
    try { result = await handler(request); }
    catch (error) {
      console.error(error);
      result = errorResponse(500, "INTERNAL_ERROR", "Internal server error", "unknown");
    }
    const origin = request.headers.origin;
    if (origin && webOrigins.has(origin)) {
      result.headers.set("Access-Control-Allow-Origin", origin);
      result.headers.set("Vary", "Origin");
      result.headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Admin-Confirmation");
      result.headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    }
    response.writeHead(result.status, Object.fromEntries(result.headers));
    response.end(Buffer.from(await result.arrayBuffer()));
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  return { server, repository, close: () => new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose())) };
}

export async function startAdminApi(): Promise<AdminApi> {
  const config = loadAdminConfig();
  const repository = new FileAdminRepository(config.dataDir);
  await repository.init();
  const api = createAdminApi({
    admin: config.admin,
    sessionSecret: config.sessionSecret,
    actionConfirmation: config.actionConfirmation,
    webOrigins: config.webOrigins,
    playerUsersFile: config.playerUsersFile,
    repository,
  });
  if (config.host === "0.0.0.0") {
    console.warn("WARNING: ADMIN_API_HOST=0.0.0.0 exposes the administration API on all interfaces. Use VPN and firewall restrictions.");
  }
  await new Promise<void>((resolveListen, reject) => {
    api.server.once("error", reject);
    api.server.listen(config.port, config.host, () => {
      api.server.off("error", reject);
      resolveListen();
    });
  });
  console.log(`Admin API: http://${config.host}:${config.port}${ADMIN_API_PREFIX}`);
  return api;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startAdminApi().then((api) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => { void api.close().then(() => process.exit(0)); });
    }
  }).catch((error: unknown) => {
    console.error(`Admin API failed to start: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
