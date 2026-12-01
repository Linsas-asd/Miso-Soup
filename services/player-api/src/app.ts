import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PublishedPuzzleDocumentError } from "../../../packages/domain/src/index.ts";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { loadPuzzleStorageConfig } from "../../../packages/domain/src/index.ts";
import { DEFAULT_REVIEWER_DECISIONS_PATH, PLAYER_AUDIENCE, type EmailMessage, type EmailProvider, type PlayerStore, type PlayerToken, type PlayerUser } from "../../../packages/player-contracts/src/index.ts";
import { REVIEWER_INVITATION_TTL_HOURS, type ReviewerApplication, type ReviewerApplicationDecision } from "../../../packages/reviewer-contracts/src/index.ts";
import { FilePublishedPuzzleSource, type PublishedPuzzleSource } from "./catalog.ts";
import { hashPassword, validatePassword, verifyPassword } from "./password.ts";
import { createDefaultStore, newToken, SESSION_TTL_MS, TOKEN_TTL_MS, tokenHash, UnconfiguredEmailProvider } from "./store.ts";

const MAX_BODY_BYTES = 16 * 1024;
const SEND_COOLDOWN_MS = 60_000;
const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_MAX_ATTEMPTS = 10;
const RESET_MAX_ATTEMPTS = 10;
const GENERIC_MESSAGE = "If the account is eligible, an email has been sent.";
const AUDIT_PATHS = new Set([
  "/api/health", "/api/auth/register", "/api/auth/verify", "/api/auth/login", "/api/auth/logout",
  "/api/password/change", "/api/password/reset/request", "/api/password/reset", "/api/me",
  "/api/published-puzzles", "/api/catalog-status", "/api/stats", "/api/notes",
  "/api/reviewer/application",
]);

export interface AuditEvent { traceId: string; operation: string; result: string; }

export interface PlayerApiOptions {
  sessionSecret: string;
  host?: string;
  port?: number;
  origins?: readonly string[];
  store?: PlayerStore;
  emailProvider?: EmailProvider;
  puzzles?: PublishedPuzzleSource;
  /** Admin-owned receipt file, read-only here, used to show application status. */
  reviewerDecisionsPath?: string;
  now?: () => number;
  logger?: (event: AuditEvent) => void;
}

export interface PlayerApi {
  server: Server;
  store: PlayerStore;
  start(): Promise<number>;
  close(): Promise<void>;
}

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfter?: number;

  constructor(status: number, code: string, message: string, retryAfter?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(max: number, windowMs: number, now: () => number) {
    this.max = max; this.windowMs = windowMs; this.now = now;
  }

  reserve(key: string): void {
    const current = this.hits.get(key);
    if (current && current.resetAt > this.now()) {
      if (current.count >= this.max) throw new HttpError(429, "RATE_LIMITED", "Too many requests. Try again later.", Math.max(1, Math.ceil((current.resetAt - this.now()) / 1000)));
      current.count += 1;
    } else {
      this.hits.set(key, { count: 1, resetAt: this.now() + this.windowMs });
    }
    if (this.hits.size > 10_000) for (const [key, value] of this.hits) if (value.resetAt <= this.now()) this.hits.delete(key);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeEmail(value: unknown): string {
  if (typeof value !== "string") throw new HttpError(400, "EMAIL_INVALID", "A valid email is required.");
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "EMAIL_INVALID", "A valid email is required.");
  return email;
}

function parseOrigins(origins: readonly string[]): ReadonlySet<string> {
  const parsed = new Set<string>();
  for (const origin of origins) {
    let url: URL;
    try { url = new URL(origin); } catch { throw new Error("PLAYER_API_ORIGINS contains an invalid origin"); }
    if (!["http:", "https:"].includes(url.protocol) || url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
      throw new Error("PLAYER_API_ORIGINS entries must be exact HTTP(S) origins without paths or credentials");
    }
    parsed.add(url.origin);
  }
  return parsed;
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) throw new HttpError(415, "CONTENT_TYPE_INVALID", "Content-Type must be application/json.");
  const declared = Number(request.headers["content-length"] ?? 0);
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, "PAYLOAD_TOO_LARGE", "Request body is too large.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "PAYLOAD_TOO_LARGE", "Request body is too large.");
    chunks.push(buffer);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!isRecord(parsed)) throw new Error("not an object");
    return parsed;
  } catch { throw new HttpError(400, "JSON_INVALID", "Request body must be a valid JSON object."); }
}

function credentials(body: Record<string, unknown>): { email: string; password: string } {
  const email = normalizeEmail(body.email);
  // Existing accounts may have legacy weak passwords; login and current-password checks stay compatible.
  if (typeof body.password !== "string" || body.password.length > 128) throw new HttpError(400, "PASSWORD_INVALID", "Password must be 12–128 characters.");
  return { email, password: body.password };
}

function newPassword(value: unknown): string {
  if (!validatePassword(value)) throw new HttpError(400, "PASSWORD_INVALID", "Password must be 12–128 characters.");
  return value;
}

function rejectRegistrationFields(body: Record<string, unknown>): void {
  if (["role", "roles", "admin", "isAdmin", "audience"].some((field) => field in body)) throw new HttpError(400, "ROLE_NOT_ALLOWED", "Privileged registration fields are not allowed.");
  if (Object.keys(body).some((field) => !["email", "password", "nickname"].includes(field))) throw new HttpError(400, "FIELD_NOT_ALLOWED", "Unsupported registration field.");
  if (body.nickname !== undefined && (typeof body.nickname !== "string" || !body.nickname.trim() || body.nickname.trim().length > 40)) throw new HttpError(400, "NICKNAME_INVALID", "Nickname must contain 1–40 characters.");
}

function bearer(request: IncomingMessage): string {
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) throw new HttpError(401, "UNAUTHENTICATED", "Bearer authentication is required.");
  const token = header.slice(7);
  if (!token || token.length > 256) throw new HttpError(401, "UNAUTHENTICATED", "Bearer authentication is required.");
  return token;
}

function emailText(kind: "verify" | "reset", url: string): string {
  return `${kind === "verify" ? "Verify your player account" : "Reset your player password"} using this single-use link (valid for 30 minutes):\n${url}\nIf you did not request this, ignore this email.`;
}

export function createPlayerApi(options: PlayerApiOptions): PlayerApi {
  if (typeof options.sessionSecret !== "string" || !options.sessionSecret.trim()) throw new Error("PLAYER_SESSION_SECRET is required");
  if (options.sessionSecret.length < 32) throw new Error("PLAYER_SESSION_SECRET must contain at least 32 characters");
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4100;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("PLAYER_API_PORT must be an integer from 0 to 65535");
  const origins = parseOrigins(options.origins ?? []);
  const storageConfig = loadPuzzleStorageConfig();
  const store = options.store ?? createDefaultStore(storageConfig.playerStorePath);
  const emailProvider = options.emailProvider ?? new UnconfiguredEmailProvider();
  const puzzles = options.puzzles ?? new FilePublishedPuzzleSource(storageConfig.publishedCatalogPath, resolve(storageConfig.playerStorePath, "catalog-cache.json"));
  const now = options.now ?? Date.now;
  const logger = options.logger ?? ((event: AuditEvent) => console.log(JSON.stringify(event)));
  const loginLimiter = new RateLimiter(LOGIN_MAX_ATTEMPTS, LOGIN_WINDOW_MS, now);
  const resetLimiter = new RateLimiter(RESET_MAX_ATTEMPTS, LOGIN_WINDOW_MS, now);
  const applicationLimiter = new RateLimiter(6, LOGIN_WINDOW_MS, now);
  const reviewerDecisionsPath = options.reviewerDecisionsPath ?? resolve(process.cwd(), DEFAULT_REVIEWER_DECISIONS_PATH);
  const requestKey = (request: IncomingMessage): string => createHash("sha256").update(request.socket.remoteAddress ?? "unknown").digest("hex");
  const sessionHash = (token: string): string => createHash("sha256").update(options.sessionSecret).update("\0").update(token).digest("hex");

  async function requirePlayer(request: IncomingMessage): Promise<{ player: PlayerUser; hash: string }> {
    const hash = sessionHash(bearer(request));
    return store.runExclusive(async () => {
      const session = await store.getSession(hash);
      if (!session || session.audience !== PLAYER_AUDIENCE || Date.parse(session.expiresAt) <= now()) {
        if (session) await store.deleteSession(hash);
        throw new HttpError(401, "UNAUTHENTICATED", "Bearer authentication is required.");
      }
      const player = await store.getPlayerById(session.userId);
      if (!player) throw new HttpError(401, "UNAUTHENTICATED", "Bearer authentication is required.");
      return { player, hash };
    });
  }

  async function checkMailConfigured(): Promise<void> {
    if (emailProvider.isConfigured) {
      let configured = false;
      try { configured = await emailProvider.isConfigured(); } catch { configured = false; }
      if (!configured) throw new HttpError(503, "MAIL_NOT_CONFIGURED", "Email delivery is not configured. Set EMAIL_WEBHOOK_URL and EMAIL_API_KEY, or install nodemailer for SMTP.");
    }
  }

  async function sendMail(message: EmailMessage, traceId: string): Promise<void> {
    try { await emailProvider.send(message); }
    catch (error) {
      if (error instanceof Error && error.message.startsWith("MAIL_NOT_CONFIGURED")) {
        // This branch is normally handled by the uniform preflight above.
        logger({ traceId, operation: "mail.send", result: "not_configured" });
        return;
      }
      logger({ traceId, operation: "mail.send", result: "failed" });
    }
  }

  async function reserveSend(email: string, request: IncomingMessage): Promise<void> {
    const timestamp = now();
    const keys = [`ip:${requestKey(request)}`, `email:${createHash("sha256").update(email).digest("hex")}`];
    await store.runExclusive(async () => {
      for (const key of keys) {
        const throttle = await store.getSendThrottle(key);
        if (throttle && timestamp - throttle.lastSentAt < SEND_COOLDOWN_MS) throw new HttpError(429, "RATE_LIMITED", "Too many requests. Try again later.", Math.max(1, Math.ceil((SEND_COOLDOWN_MS - (timestamp - throttle.lastSentAt)) / 1000)));
      }
      for (const key of keys) await store.putSendThrottle({ key, lastSentAt: timestamp });
    });
  }

  async function consumeToken(rawToken: unknown, purpose: PlayerToken["purpose"]): Promise<PlayerToken> {
    if (typeof rawToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(rawToken)) throw new HttpError(400, "TOKEN_INVALID", "Token is invalid or expired.");
    const hash = tokenHash(rawToken);
    return store.runExclusive(async () => {
      const token = await store.getToken(hash);
      if (!token || token.usedAt || Date.parse(token.expiresAt) <= now()) {
        if (token && (token.usedAt || Date.parse(token.expiresAt) <= now())) await store.deleteToken(hash);
        throw new HttpError(400, "TOKEN_INVALID", "Token is invalid or expired.");
      }
      token.failures += 1;
      if (token.purpose !== purpose) {
        if (token.failures > 5) await store.deleteToken(hash);
        else await store.putToken(token);
        throw new HttpError(400, "TOKEN_INVALID", "Token is invalid or expired.");
      }
      if (token.failures > 5) {
        await store.deleteToken(hash);
        throw new HttpError(400, "TOKEN_INVALID", "Token is invalid or expired.");
      }
      token.usedAt = new Date(now()).toISOString();
      await store.putToken(token);
      return token;
    });
  }

  /** Applications are authored here; the invitation/rejection receipt is written by the admin service. */
  async function reviewerDecisionFor(applicationId: string): Promise<ReviewerApplicationDecision | undefined> {
    try {
      const parsed: unknown = JSON.parse(await readFile(reviewerDecisionsPath, "utf8"));
      if (typeof parsed !== "object" || parsed === null) return undefined;
      const decisions = (parsed as { decisions?: unknown }).decisions;
      if (!Array.isArray(decisions)) return undefined;
      const found = decisions.find((entry) => typeof entry === "object" && entry !== null && (entry as ReviewerApplicationDecision).applicationId === applicationId);
      return found as ReviewerApplicationDecision | undefined;
    } catch { return undefined; }
  }

  async function dispatch(request: IncomingMessage, traceId: string): Promise<{ status: number; body: unknown; headers?: Record<string, string> }> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = url.pathname;
    if (/(^|\/)admin(\/|$)/i.test(path)) throw new HttpError(404, "NOT_FOUND", "Endpoint not found.");
    if (request.method === "GET" && path === "/api/health") {
      const address = server.address();
      return { status: 200, body: { data: { service: "player-api", port: address && typeof address !== "string" ? address.port : port, storage: { available: (await store.health()).ok } }, traceId } };
    }

    if (path === "/api/auth/register" && request.method === "POST") {
      const body = await readJson(request);
      rejectRegistrationFields(body);
      const { email } = credentials(body);
      const password = newPassword(body.password);
      const encoded = hashPassword(password);
      let created = false;
      const player = await store.runExclusive(async () => {
        const existing = await store.getPlayerByEmail(email);
        if (existing) return existing;
        const fresh: PlayerUser = { id: randomUUID(), email, passwordHash: encoded, emailVerified: false, ...(typeof body.nickname === "string" ? { displayName: body.nickname.trim() } : {}), createdAt: new Date(now()).toISOString() };
        await store.putPlayer(fresh);
        created = true;
        return fresh;
      });
      await checkMailConfigured();
      await reserveSend(email, request);
      if (created) {
        const raw = newToken();
        const baseUrl = process.env.PLAYER_PUBLIC_URL ?? `http://${host}:${port}`;
        await store.runExclusive(async () => {
          await store.deleteTokensForUser(player.id, "verify");
          await store.putToken({ tokenHash: tokenHash(raw), userId: player.id, purpose: "verify", expiresAt: new Date(now() + TOKEN_TTL_MS).toISOString(), failures: 0, createdAt: new Date(now()).toISOString() });
        });
        await sendMail({ to: email, subject: "Verify your player account", text: emailText("verify", `${baseUrl}/verify?token=${encodeURIComponent(raw)}`), actionUrl: `${baseUrl}/verify?token=${encodeURIComponent(raw)}` }, traceId);
      }
      return { status: 202, body: { data: { message: GENERIC_MESSAGE }, traceId } };
    }

    if (path === "/api/auth/verify" && request.method === "POST") {
      const body = await readJson(request);
      const token = await consumeToken(body.token, "verify");
      await store.runExclusive(async () => {
        const player = await store.getPlayerById(token.userId);
        if (player) await store.putPlayer({ ...player, emailVerified: true });
      });
      return { status: 200, body: { data: { verified: true }, traceId } };
    }

    if (path === "/api/auth/login" && request.method === "POST") {
      const { email, password } = credentials(await readJson(request));
      const ip = requestKey(request);
      loginLimiter.reserve(`ip:${ip}`);
      loginLimiter.reserve(`email:${createHash("sha256").update(email).digest("hex")}`);
      const result = await store.runExclusive(async () => {
        const player = await store.getPlayerByEmail(email);
        const valid = player?.emailVerified === true && verifyPassword(password, player.passwordHash);
        if (!player || !valid) throw new HttpError(401, "INVALID_CREDENTIALS", "Invalid credentials.");
        const raw = newToken();
        await store.putSession({ tokenHash: sessionHash(raw), userId: player.id, audience: PLAYER_AUDIENCE, createdAt: new Date(now()).toISOString(), expiresAt: new Date(now() + SESSION_TTL_MS).toISOString() });
        return raw;
      });
      return { status: 200, body: { data: { token: result, tokenType: "Bearer", audience: PLAYER_AUDIENCE }, traceId }, headers: { "Cache-Control": "no-store" } };
    }

    if (path === "/api/auth/logout" && request.method === "POST") {
      const { hash } = await requirePlayer(request);
      await store.runExclusive(() => store.deleteSession(hash));
      return { status: 200, body: { data: { loggedOut: true }, traceId } };
    }

    if (path === "/api/password/change" && request.method === "POST") {
      const { player } = await requirePlayer(request);
      const body = await readJson(request);
      const next = newPassword(body.newPassword);
      if (typeof body.currentPassword !== "string" || body.currentPassword.length > 128) throw new HttpError(400, "PASSWORD_INVALID", "Password must be 12–128 characters.");
      if (!verifyPassword(body.currentPassword, player.passwordHash)) throw new HttpError(401, "INVALID_CREDENTIALS", "Invalid credentials.");
      await store.runExclusive(async () => {
        await store.putPlayer({ ...player, passwordHash: hashPassword(next) });
        await store.deleteSessionsForUser(player.id);
      });
      return { status: 200, body: { data: { changed: true }, traceId } };
    }

    if (path === "/api/password/reset/request" && request.method === "POST") {
      const email = normalizeEmail((await readJson(request)).email);
      const ip = requestKey(request);
      resetLimiter.reserve(`ip:${ip}`);
      resetLimiter.reserve(`email:${createHash("sha256").update(email).digest("hex")}`);
      await checkMailConfigured();
      const player = await store.getPlayerByEmail(email);
      await reserveSend(email, request);
      if (player) {
        const raw = newToken();
        await store.runExclusive(async () => {
          await store.deleteTokensForUser(player.id, "reset");
          await store.putToken({ tokenHash: tokenHash(raw), userId: player.id, purpose: "reset", expiresAt: new Date(now() + TOKEN_TTL_MS).toISOString(), failures: 0, createdAt: new Date(now()).toISOString() });
        });
        const baseUrl = process.env.PLAYER_PUBLIC_URL ?? `http://${host}:${port}`;
        await sendMail({ to: email, subject: "Reset your player password", text: emailText("reset", `${baseUrl}/reset?token=${encodeURIComponent(raw)}`), actionUrl: `${baseUrl}/reset?token=${encodeURIComponent(raw)}` }, traceId);
      }
      return { status: 202, body: { data: { message: GENERIC_MESSAGE }, traceId } };
    }

    if (path === "/api/password/reset" && request.method === "POST") {
      const body = await readJson(request);
      const next = newPassword(body.newPassword);
      resetLimiter.reserve(`ip:${requestKey(request)}`);
      const token = await consumeToken(body.token, "reset");
      await store.runExclusive(async () => {
        const player = await store.getPlayerById(token.userId);
        if (!player) throw new HttpError(400, "TOKEN_INVALID", "Token is invalid or expired.");
        await store.putPlayer({ ...player, passwordHash: hashPassword(next) });
        await store.deleteSessionsForUser(player.id);
        await store.deleteTokensForUser(player.id, "reset");
        await store.deleteTokensForUser(player.id, "verify");
      });
      return { status: 200, body: { data: { reset: true }, traceId } };
    }

    if (path === "/api/published-puzzles" && request.method === "GET") {
      return { status: 200, body: { data: await puzzles.load(), traceId } };
    }

    if (path === "/api/catalog-status" && request.method === "GET") {
      const result = puzzles.loadWithStatus ? await puzzles.loadWithStatus() : { puzzles: await puzzles.load(), status: "live" as const };
      return { status: result.status === "unavailable" ? 503 : 200, body: { data: { status: result.status, puzzleCount: result.puzzles.length, catalogVersion: result.catalogVersion, catalogHash: result.catalogHash }, traceId } };
    }

    if (path === "/api/me" && request.method === "GET") {
      const { player } = await requirePlayer(request);
      return { status: 200, body: { data: { user: { id: player.id, email: player.email, nickname: player.displayName ?? player.email.split("@")[0] ?? "玩家", verified: player.emailVerified, createdAt: player.createdAt } }, traceId } };
    }

    if (path === "/api/stats" && request.method === "GET") {
      const { player } = await requirePlayer(request);
      return { status: 200, body: { data: { emailVerified: player.emailVerified, notesCount: await store.countNotesForUser(player.id) }, traceId } };
    }

    if (path === "/api/notes" && request.method === "PUT") {
      const { player } = await requirePlayer(request);
      const body = await readJson(request);
      if (typeof body.puzzleId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(body.puzzleId)) throw new HttpError(400, "PUZZLE_ID_INVALID", "A valid puzzleId is required.");
      if (typeof body.content !== "string" || body.content.length > 10_000) throw new HttpError(400, "NOTE_INVALID", "Note content must be at most 10000 characters.");
      const note = { userId: player.id, puzzleId: body.puzzleId, content: body.content, updatedAt: new Date(now()).toISOString() };
      await store.runExclusive(() => store.putNote(note));
      return { status: 200, body: { data: note, traceId } };
    }

    if (path === "/api/reviewer/application" && request.method === "GET") {
      const { player } = await requirePlayer(request);
      const application = await store.getReviewerApplication(player.id);
      const decision = application ? await reviewerDecisionFor(application.id) : undefined;
      const invitationExpiresAt = decision?.status === "INVITED"
        ? new Date(Date.parse(decision.at) + REVIEWER_INVITATION_TTL_HOURS * 3_600_000).toISOString()
        : undefined;
      return {
        status: 200,
        body: {
          data: {
            application: application ?? null,
            decision: decision ?? null,
            ...(invitationExpiresAt ? { invitationExpiresAt } : {}),
            note: "邀请码由管理员单独交付；申请本身不会授予任何审查权限。",
          },
          traceId,
        },
      };
    }

    if (path === "/api/reviewer/application" && request.method === "POST") {
      const { player } = await requirePlayer(request);
      applicationLimiter.reserve(`ip:${requestKey(request)}`);
      if (!player.emailVerified) throw new HttpError(403, "EMAIL_NOT_VERIFIED", "Verify your email before applying for the reviewer pilot.");
      const body = await readJson(request);
      const statement = typeof body.statement === "string" ? body.statement.trim() : "";
      const length = Array.from(statement).length;
      if (length < 30 || length > 1000) throw new HttpError(400, "STATEMENT_INVALID", "Statement must contain 30–1000 characters.");
      const availability = typeof body.availability === "string" ? body.availability.trim().slice(0, 120) : "";
      if (Array.from(availability).length < 2) throw new HttpError(400, "AVAILABILITY_INVALID", "Availability must contain 2–120 characters.");
      const existing = await store.getReviewerApplication(player.id);
      if (existing) {
        const decision = await reviewerDecisionFor(existing.id);
        if (decision?.status === "INVITED") throw new HttpError(409, "ALREADY_INVITED", "This account already holds a reviewer invitation.");
        if (!decision || decision.status !== "REJECTED") throw new HttpError(409, "APPLICATION_PENDING", "An application is already under review.");
      }
      const createdAt = new Date(now()).toISOString();
      const application: ReviewerApplication = {
        id: `rvapp_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
        playerId: player.id,
        email: player.email,
        displayName: player.displayName ?? player.email.split("@")[0] ?? "玩家",
        statement,
        availability,
        status: "APPLIED",
        createdAt,
        updatedAt: createdAt,
      };
      await store.runExclusive(() => store.putReviewerApplication(application));
      return { status: 201, body: { data: { application }, traceId } };
    }

    throw new HttpError(404, "NOT_FOUND", "Endpoint not found.");
  }

  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const traceId = randomUUID();
    const origin = request.headers.origin;
    let operation = "unknown";
    let result = "error";
    const setCommonHeaders = (): void => {
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Vary", "Origin");
      if (origin && origins.has(origin)) {
        response.setHeader("Access-Control-Allow-Origin", origin);
        response.setHeader("Access-Control-Expose-Headers", "X-Trace-Id");
      }
    };
    try {
      if (origin) {
        if (!origins.has(origin)) throw new HttpError(403, "ORIGIN_REJECTED", "Request origin is not allowed.");
        setCommonHeaders();
        if (request.method === "OPTIONS") {
          const requestedMethod = request.headers["access-control-request-method"];
          const requestedHeaders = (request.headers["access-control-request-headers"] ?? "").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
          if (!requestedMethod || !["GET", "POST", "PUT", "OPTIONS"].includes(requestedMethod) || requestedHeaders.some((header) => !["content-type", "authorization"].includes(header))) throw new HttpError(403, "ORIGIN_REJECTED", "Preflight request is not allowed.");
          response.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
          response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
          response.setHeader("Access-Control-Max-Age", "600");
          response.writeHead(204);
          response.end();
          operation = "cors.preflight";
          result = "success";
          return;
        }
      } else setCommonHeaders();
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      operation = `${request.method ?? "UNKNOWN"} ${AUDIT_PATHS.has(path) ? path : "unknown"}`;
      const reply = await dispatch(request, traceId);
      response.writeHead(reply.status, reply.headers);
      response.end(JSON.stringify(reply.body));
      result = "success";
    } catch (error) {
      const known = error instanceof HttpError;
      const catalogError = error instanceof PublishedPuzzleDocumentError;
      const status = known ? error.status : 500;
      const body = { error: { code: known ? error.code : catalogError ? error.code : "INTERNAL_ERROR", message: known ? error.message : catalogError ? error.message : "Internal server error.", ...(known && error.retryAfter !== undefined ? { retryAfterSeconds: error.retryAfter } : {}) }, traceId };
      if (known && error.retryAfter !== undefined) response.setHeader("Retry-After", String(error.retryAfter));
      response.writeHead(status);
      response.end(JSON.stringify(body));
    } finally {
      logger({ traceId, operation, result });
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  return {
    server,
    store,
    start: () => new Promise<number>((resolveStarted, reject) => {
      const onError = (error: Error): void => { server.off("listening", onListening); reject(error); };
      const onListening = (): void => { server.off("error", onError); const address = server.address(); resolveStarted(typeof address === "object" && address ? address.port : port); };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    }),
    close: () => {
      if (!server.listening) return Promise.resolve();
      return new Promise<void>((resolveClosed, reject) => {
      server.close((error) => error ? reject(error) : resolveClosed());
      server.closeAllConnections();
      });
    },
  };
}
