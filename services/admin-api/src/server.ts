import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  autoCheckPuzzle,
  canTransition,
  evidenceHash,
  reviewPasses,
  runRulePlaytest,
  snapshotHash,
  validatePuzzle,
  validateReviewScores,
  type HumanReview,
  type JudgeOutcome,
  type ReviewScores,
  type TopicIdea,
} from "../../../packages/domain/src/index.ts";
import type { AnswerOutcome, PuzzlePackage, PuzzleStatus } from "../../../packages/domain/src/types.ts";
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
import {
  FileAdminRepository,
  MemoryAdminRepository,
  appendTransition,
  newKnowledgeRecord,
  type AdminRepository,
  type StoredKnowledgeBaseDocument,
  type StoredKnowledgeRecord,
} from "./repository.ts";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const STATUSES: PuzzleStatus[] = ["IDEA", "DRAFT", "AUTO_CHECKING", "REVISION_REQUIRED", "HUMAN_REVIEW", "PLAYTEST", "APPROVED", "PUBLISHED", "DEPRECATED", "ROLLED_BACK"];
const OUTCOMES: AnswerOutcome[] = ["YES", "NO", "IRRELEVANT", "UNDETERMINED"];
const JUDGE_OUTCOMES: JudgeOutcome[] = [...OUTCOMES, "REPHRASE"];

type Route =
  | { kind: "login" | "logout" | "me" | "overview" | "puzzles" | "ideas" | "audit" | "users" }
  | { kind: "idea-decision"; id: string }
  | { kind: "puzzle"; id: string }
  | { kind: "puzzle-action"; id: string; action: "auto-check" | "human-review" | "playtest" | "approve" | "publish" | "deprecate" | "rollback" };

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
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" },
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
  if (pathname === `${ADMIN_API_PREFIX}/overview`) return { kind: "overview" };
  if (pathname === `${ADMIN_API_PREFIX}/puzzles`) return { kind: "puzzles" };
  if (pathname === `${ADMIN_API_PREFIX}/ideas`) return { kind: "ideas" };
  if (pathname === `${ADMIN_API_PREFIX}/audit`) return { kind: "audit" };
  if (pathname === `${ADMIN_API_PREFIX}/users`) return { kind: "users" };
  let match = /^\/api\/admin\/ideas\/([a-z0-9_]+)\/decision$/.exec(pathname);
  if (match?.[1]) return { kind: "idea-decision", id: match[1] };
  match = /^\/api\/admin\/puzzles\/([a-z0-9_]+)\/(auto-check|human-review|playtest|approve|publish|deprecate|rollback)$/.exec(pathname);
  if (match?.[1] && match[2]) return { kind: "puzzle-action", id: match[1], action: match[2] as "auto-check" | "human-review" | "playtest" | "approve" | "publish" | "deprecate" | "rollback" };
  match = /^\/api\/admin\/puzzles\/([a-z0-9_]+)$/.exec(pathname);
  if (match?.[1]) return { kind: "puzzle", id: match[1] };
  return undefined;
}

function allowedMethods(route: Route): string {
  if (route.kind === "puzzles" || route.kind === "ideas") return "GET, POST, OPTIONS";
  if (route.kind === "puzzle") return "GET, PUT, OPTIONS";
  if (["idea-decision", "puzzle-action", "login", "logout"].includes(route.kind)) return "POST, OPTIONS";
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
    return { id: value.id, email: value.email, emailVerified: value.emailVerified, createdAt: value.createdAt, ...(typeof value.displayName === "string" ? { displayName: value.displayName } : {}) };
  });
}

function requiredText(value: unknown, field: string, maximum = 500): string {
  if (typeof value !== "string" || !value.trim() || Array.from(value.trim()).length > maximum) throw new ApiError(400, "FIELD_INVALID", `${field} must contain 1–${maximum} characters`);
  return value.trim();
}

function parseIdea(input: Record<string, unknown>, now: string): TopicIdea {
  const value = isRecord(input.idea) ? input.idea : input;
  const difficulty = value.difficulty;
  const taste = value.taste;
  const ageRating = value.ageRating;
  const sourceType = value.sourceType;
  if (!["beginner", "easy", "medium", "hard", "hell"].includes(String(difficulty))
    || !["clear", "warm", "red", "black"].includes(String(taste))
    || !["ALL", "12+", "16+", "18+"].includes(String(ageRating))
    || !["original", "licensed", "adapted"].includes(String(sourceType))) {
    throw new ApiError(400, "IDEA_INVALID", "Idea difficulty, taste, ageRating and sourceType are invalid");
  }
  return {
    id: `idea_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    title: requiredText(value.title, "title", 80),
    hook: requiredText(value.hook, "hook", 500),
    targetEmotion: requiredText(value.targetEmotion, "targetEmotion", 80),
    difficulty: difficulty as TopicIdea["difficulty"],
    taste: taste as TopicIdea["taste"],
    ageRating: ageRating as TopicIdea["ageRating"],
    sourceType: sourceType as TopicIdea["sourceType"],
    proof: requiredText(value.proof, "proof"),
    authorNote: requiredText(value.authorNote, "authorNote", 2000),
    authorLabel: requiredText(value.authorLabel, "authorLabel", 120),
    status: "IDEA",
    createdAt: now,
    updatedAt: now,
  };
}

/** An approved idea creates an explicitly incomplete but structurally valid draft. */
function draftFromIdea(idea: TopicIdea, now: string): PuzzlePackage {
  const puzzle: PuzzlePackage = {
    schemaVersion: "2.0.0",
    id: `puz_${idea.id.slice(5)}_${randomUUID().replaceAll("-", "").slice(0, 6)}`,
    version: 1,
    title: idea.title,
    surface: idea.hook.padEnd(50, "。").slice(0, 120),
    solution: "待补全".padEnd(300, "。"),
    metadata: { difficulty: idea.difficulty, taste: idea.taste, genres: ["daily"], ageRating: idea.ageRating, horrorLevel: "none", estimatedMinutes: 15, playerCount: { min: 1, max: 4 }, themePackId: `theme_${idea.id}` },
    rights: { sourceType: idea.sourceType, author: idea.authorLabel, proof: idea.proof },
    factGraph: { nodes: [{ id: "f_root", type: "EVENT", name: "待补全根因", attributes: {} }], edges: [] },
    eyes: [1, 2, 3].map((index) => ({ id: `e_pending_${index}`, factIds: ["f_root"], weight: 1, required: true, clueText: `待补全汤眼${index}`, answerAnchors: ["待补全答案一", "待补全答案二"] })),
    hints: [1, 2, 3].map((index) => ({ level: index, text: `待补全提示${index}`, eyeIds: [`e_pending_${index}`], cost: 1 })),
    questionPolicies: [{ id: "q_pending", intent: "待补全标准问题", examples: ["待补全问题"], expectedAnswer: "YES", evidenceFactIds: ["f_root"], eyeIds: ["e_pending_1"], standard: true }],
    testCases: [{ id: "test_pending", question: "待补全问题", expectedOutcome: "YES", policyId: "q_pending", category: "normal" }],
    status: "DRAFT",
    createdAt: now,
    updatedAt: now,
  };
  const result = validatePuzzle(puzzle, { profile: "draft" });
  if (!result.ok || !result.value) throw new ApiError(400, "IDEA_INVALID", "Idea cannot produce a valid draft", { issues: result.issues });
  return result.value;
}

function recordFor(document: StoredKnowledgeBaseDocument, id: string): StoredKnowledgeRecord {
  const record = document.records[id] ?? newKnowledgeRecord();
  document.records[id] = record;
  return record;
}

function puzzleFor(document: StoredKnowledgeBaseDocument, id: string): PuzzlePackage {
  const puzzle = document.puzzles.find((candidate) => candidate.id === id);
  if (!puzzle) throw new ApiError(404, "PUZZLE_NOT_FOUND", "Puzzle not found");
  return puzzle;
}

function requireState(puzzle: PuzzlePackage, expected: PuzzleStatus[]): void {
  if (!expected.includes(puzzle.status)) throw new ApiError(409, "INVALID_STATE", `Cannot perform this action in ${puzzle.status} state`, { expected, actual: puzzle.status });
}

export function createAdminApi(options: CreateAdminApiOptions = {}): AdminApi {
  if (options.admin && (!options.sessionSecret || !options.actionConfirmation)) {
    throw new AdminConfigurationError("Admin session secret and action confirmation are required when an administrator is configured");
  }
  if (options.sessionSecret !== undefined && !hasStrongAdminSecret(options.sessionSecret)) throw new AdminConfigurationError("ADMIN_SESSION_SECRET must contain at least 32 bytes");
  if (options.actionConfirmation !== undefined && !hasStrongAdminSecret(options.actionConfirmation)) throw new AdminConfigurationError("ADMIN_ACTION_CONFIRMATION must contain at least 32 bytes");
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
    if (!session || !stored || stored.expiresAt <= clock().toISOString()) throw new ApiError(401, "UNAUTHENTICATED", "Administrator session is invalid or expired");
    return { token: match[1], admin: stored.admin };
  }

  function requireConfirmation(request: IncomingMessage): void {
    const header = request.headers["x-admin-confirmation"];
    if (!confirmationMatches(typeof header === "string" ? header : undefined, options.actionConfirmation)) {
      throw new ApiError(403, "CONFIRMATION_INVALID", "X-Admin-Confirmation must exactly match the deployment configuration");
    }
  }

  function requireReason(body: Record<string, unknown>): string { return requiredText(body.reason, "reason"); }

  function audit(admin: AdminIdentity, object: AdminAuditEntry["object"], action: AdminAuditAction, reason: string, traceId: string): AdminAuditEntry {
    return { id: randomUUID(), actor: admin, at: clock().toISOString(), object: structuredClone(object), action, reason, traceId };
  }

  function transition(document: StoredKnowledgeBaseDocument, puzzle: PuzzlePackage, to: PuzzleStatus, entry: AdminAuditEntry, reason: string, now: string): void {
    if (!canTransition(puzzle.status, to)) throw new ApiError(409, "INVALID_STATE", `Cannot transition from ${puzzle.status} to ${to}`, { actual: puzzle.status, expected: to });
    const record = recordFor(document, puzzle.id);
    appendTransition(record, { id: randomUUID(), puzzleId: puzzle.id, version: puzzle.version, from: puzzle.status, to, actor: entry.actor.email, at: now, reason, auditEventId: entry.id });
    puzzle.status = to;
    puzzle.updatedAt = now;
  }

  const handler = async (request: IncomingMessage): Promise<Response> => {
    const traceId = randomUUID();
    try {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
      if (url.pathname !== ADMIN_API_PREFIX && !url.pathname.startsWith(`${ADMIN_API_PREFIX}/`)) throw new ApiError(404, "NOT_FOUND", "Endpoint not found");
      const route = matchRoute(url.pathname);
      if (!route) throw new ApiError(404, "NOT_FOUND", "Endpoint not found");
      const origin = request.headers.origin;
      if (origin && !webOrigins.has(origin)) throw new ApiError(403, "ORIGIN_REJECTED", "Request origin is not allowed");
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { Allow: allowedMethods(route), "Access-Control-Max-Age": "600" } });
      const method = request.method ?? "GET";
      const expected = allowedMethods(route).split(", ").filter((entry) => entry !== "OPTIONS");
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
        if (!options.admin || email !== options.admin.email || !verifyAdminPassword(options.admin.passwordHash, password)) throw new ApiError(401, "LOGIN_FAILED", "Invalid administrator credentials");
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
      if (route.kind === "overview") return json(200, { data: await repository.getOverview(), traceId });
      if (route.kind === "audit") {
        const requested = Number(url.searchParams.get("limit") ?? 100);
        const limit = Number.isInteger(requested) ? Math.min(200, Math.max(1, requested)) : 100;
        return json(200, { data: await repository.listAudit(limit), traceId });
      }
      if (route.kind === "users") return json(200, { data: await readPlayerUsers(options.playerUsersFile ?? resolve(DEFAULT_PLAYER_USERS_PATH)), traceId });
      if (route.kind === "puzzles" && method === "GET") return json(200, { data: await repository.listPuzzles(), traceId });
      if (route.kind === "ideas" && method === "GET") return json(200, { data: (await repository.getKnowledgeBase()).ideas, traceId });
      if (route.kind === "puzzle" && method === "GET") {
        const document = await repository.getKnowledgeBase();
        return json(200, { data: { puzzle: puzzleFor(document, route.id), record: document.records[route.id] ?? newKnowledgeRecord() }, traceId });
      }

      requireConfirmation(request);
      const body = await readJson(request);
      const reason = requireReason(body);
      const now = clock().toISOString();

      if (route.kind === "puzzles" && method === "POST") {
        if (!isRecord(body.puzzle)) throw new ApiError(400, "PUZZLE_INVALID", "puzzle must be a JSON object");
        const candidate = { ...body.puzzle, status: "DRAFT" as const, version: 1, createdAt: now, updatedAt: now };
        const result = validatePuzzle(candidate, { profile: "draft" });
        if (!result.ok || !result.value) throw new ApiError(400, "SCHEMA_INVALID", "Puzzle draft is invalid", { issues: result.issues });
        const puzzle = await exclusive(() => repository.commitKnowledge((document) => {
          if (document.puzzles.some((item) => item.id === result.value!.id)) throw new ApiError(409, "PUZZLE_EXISTS", "A puzzle with this id already exists");
          const created = result.value!;
          document.puzzles.push(structuredClone(created));
          const record = recordFor(document, created.id);
          record.versions?.push(structuredClone(created));
          return { value: created, audit: audit(admin, { type: "puzzle", id: created.id, version: 1 }, "CREATE_DRAFT", reason, traceId) };
        }));
        return json(201, { data: puzzle, traceId });
      }

      if (route.kind === "ideas" && method === "POST") {
        const idea = parseIdea(body, now);
        await exclusive(() => repository.commitKnowledge((document) => {
          document.ideas.push(idea);
          return { value: idea, audit: audit(admin, { type: "idea", id: idea.id, version: 1 }, "CREATE_IDEA", reason, traceId) };
        }));
        return json(201, { data: idea, traceId });
      }

      if (route.kind === "idea-decision") {
        const decision = body.decision;
        if (decision !== "APPROVED" && decision !== "REJECTED") throw new ApiError(400, "DECISION_INVALID", "decision must be APPROVED or REJECTED");
        const result = await exclusive(() => repository.commitKnowledge((document) => {
          const idea = document.ideas.find((candidate) => candidate.id === route.id);
          if (!idea) throw new ApiError(404, "IDEA_NOT_FOUND", "Idea not found");
          if (idea.status !== "IDEA") throw new ApiError(409, "INVALID_STATE", "Idea has already been decided");
          idea.status = decision;
          idea.decisionReason = reason;
          idea.updatedAt = now;
          let puzzle: PuzzlePackage | undefined;
          if (decision === "APPROVED") {
            puzzle = draftFromIdea(idea, now);
            idea.puzzleId = puzzle.id;
            document.puzzles.push(structuredClone(puzzle));
            const record = recordFor(document, puzzle.id);
            record.ideaId = idea.id;
            record.versions?.push(structuredClone(puzzle));
          }
          return { value: { idea, ...(puzzle ? { puzzle } : {}) }, audit: audit(admin, { type: "idea", id: idea.id, version: 1 }, decision === "APPROVED" ? "APPROVE_IDEA" : "REJECT_IDEA", reason, traceId) };
        }));
        return json(200, { data: result, traceId });
      }

      if (route.kind === "puzzle" && method === "PUT") {
        if (!isRecord(body.puzzle)) throw new ApiError(400, "PUZZLE_INVALID", "puzzle must be a JSON object");
        const inputPuzzle = body.puzzle;
        const saved = await exclusive(() => repository.commitKnowledge((document) => {
          const current = puzzleFor(document, route.id);
          requireState(current, ["DRAFT", "REVISION_REQUIRED", "DEPRECATED", "ROLLED_BACK"]);
          const entry = audit(admin, { type: "puzzle", id: current.id, version: current.version + 1 }, "SAVE_DRAFT", reason, traceId);
          if (current.status === "DEPRECATED" || current.status === "ROLLED_BACK") transition(document, current, "DRAFT", entry, reason, now);
          const candidate = { ...inputPuzzle, id: current.id, version: current.version + 1, status: current.status === "REVISION_REQUIRED" ? "REVISION_REQUIRED" as const : "DRAFT" as const, createdAt: current.createdAt, updatedAt: now };
          const validation = validatePuzzle(candidate, { profile: "draft" });
          if (!validation.ok || !validation.value) throw new ApiError(400, "SCHEMA_INVALID", "Puzzle draft is invalid", { issues: validation.issues });
          const index = document.puzzles.indexOf(current);
          document.puzzles[index] = validation.value;
          const record = recordFor(document, current.id);
          record.versions ??= [];
          record.versions.push(structuredClone(validation.value));
          // Content edits invalidate every conclusion about the previous version.
          // Historical evidence remains in autoChecks/playtests keyed by version,
          // but none of it is treated as current evidence for the new version.
          delete record.review;
          delete record.reviewVersion;
          delete record.reviewContentHash;
          delete record.playtest;
          delete record.playtestVersion;
          delete record.playtestContentHash;
          delete record.playtestTranscript;
          delete record.playtestFinalAnswer;
          delete record.playtestHints;
          delete record.approval;
          return { value: validation.value, audit: entry };
        }));
        return json(200, { data: saved, traceId });
      }

      if (route.kind === "puzzle-action") {
        return json(200, { data: await exclusive(() => repository.commitKnowledge<unknown>((document, privatePuzzles) => {
          const puzzle = puzzleFor(document, route.id);
          const record = recordFor(document, puzzle.id);
          const object = { type: "puzzle" as const, id: puzzle.id, version: puzzle.version };
          const actions: Record<typeof route.action, AdminAuditAction> = {
            "auto-check": "AUTO_CHECK_PUZZLE", "human-review": "HUMAN_REVIEW_PUZZLE", playtest: "PLAYTEST_PUZZLE",
            approve: "APPROVE_PUZZLE", publish: "PUBLISH_PUZZLE", deprecate: "DEPRECATE_PUZZLE", rollback: "ROLLBACK_PUZZLE",
          };
          const entry = audit(admin, object, actions[route.action], reason, traceId);
          let catalogVersion: string | undefined;

          if (route.action === "auto-check") {
            requireState(puzzle, ["DRAFT", "REVISION_REQUIRED"]);
            transition(document, puzzle, "AUTO_CHECKING", entry, reason, now);
            return autoCheckPuzzle(puzzle).then((issues) => {
              record.autoChecks ??= [];
              record.autoChecks.push({ version: puzzle.version, contentHash: evidenceHash(puzzle), at: now, issues });
              transition(document, puzzle, issues.length ? "REVISION_REQUIRED" : "HUMAN_REVIEW", entry, issues.length ? `自动校验发现 ${issues.length} 个问题` : reason, now);
              return { value: { puzzle, issues, record }, audit: entry };
            });
          }

          if (route.action === "human-review") {
            requireState(puzzle, ["HUMAN_REVIEW", "APPROVED"]);
            const reviewer = requiredText(body.reviewer, "reviewer", 120);
            const decision = body.decision;
            if (decision !== "PASS" && decision !== "REVISE" && decision !== "REJECT") throw new ApiError(400, "DECISION_INVALID", "decision must be PASS, REVISE or REJECT");
            if (typeof body.compliancePassed !== "boolean") throw new ApiError(400, "COMPLIANCE_INVALID", "compliancePassed must be boolean");
            const scores = validateReviewScores(body.scores);
            if (!scores.ok) throw new ApiError(400, "REVIEW_SCORES_INVALID", "Review scores are invalid", { issues: scores.issues });
            const review: HumanReview = { reviewer, decidedAt: now, decision, reason, scores: scores.value as ReviewScores, compliancePassed: body.compliancePassed };
            record.review = review;
            record.reviewVersion = puzzle.version;
            record.reviewContentHash = evidenceHash(puzzle);
            transition(document, puzzle, decision === "PASS" && reviewPasses(review) ? "PLAYTEST" : "REVISION_REQUIRED", entry, reason, now);
            return { value: { puzzle, review, passed: decision === "PASS" && reviewPasses(review) }, audit: entry };
          }

          if (route.action === "playtest") {
            requireState(puzzle, ["PLAYTEST"]);
            const questions = body.questions;
            if (!Array.isArray(questions) || questions.length < 1 || questions.length > 200 || !questions.every((question) => typeof question === "string" && question.trim())) {
              throw new ApiError(400, "PLAYTEST_INVALID", "questions must contain 1–200 non-empty strings");
            }
            if (body.expectedOutcomes !== undefined && (!Array.isArray(body.expectedOutcomes) || body.expectedOutcomes.length !== questions.length || !body.expectedOutcomes.every((outcome) => JUDGE_OUTCOMES.includes(outcome as JudgeOutcome)))) {
              throw new ApiError(400, "PLAYTEST_INVALID", "expectedOutcomes must match questions and contain valid judge outcomes");
            }
            const playtester = requiredText(body.playtester, "playtester", 120);
            const startedAt = body.startedAt === undefined ? now : String(body.startedAt);
            if (!Number.isFinite(Date.parse(startedAt))) throw new ApiError(400, "PLAYTEST_START_INVALID", "startedAt must be an ISO date");
            if (body.requestHints !== undefined && (!Number.isInteger(body.requestHints) || (body.requestHints as number) < 0 || (body.requestHints as number) > puzzle.hints.length)) throw new ApiError(400, "PLAYTEST_HINTS_INVALID", "requestHints must be an integer within the hint ladder");
            const feedback = requiredText(body.feedback, "feedback", 4000);
            const finalAnswer = requiredText(body.finalAnswer, "finalAnswer", 4000);
            return runRulePlaytest({ puzzle, questions: questions as string[], expectedOutcomes: body.expectedOutcomes as JudgeOutcome[] | undefined, finalAnswer, playtester, feedback, requestHints: body.requestHints as number | undefined, startedAt, now }).then((result) => {
              const contentHash = evidenceHash(puzzle);
              record.playtest = result.metrics;
              record.playtestVersion = puzzle.version;
              record.playtestContentHash = contentHash;
              record.playtestTranscript = result.transcript;
              record.playtestFinalAnswer = result.finalAnswer;
              record.playtestHints = result.revealedHints;
              record.playtests ??= [];
              record.playtests.push({ version: puzzle.version, contentHash, metrics: result.metrics, transcript: result.transcript, finalAnswer: result.finalAnswer, revealedHints: result.revealedHints });
              return { value: { puzzle, metrics: result.metrics, transcript: result.transcript, finalAnswer: result.finalAnswer, revealedHints: result.revealedHints }, audit: entry };
            });
          }

          if (route.action === "approve") {
            requireState(puzzle, ["PLAYTEST"]);
            const metrics = record.playtest;
            if (!metrics || record.playtestVersion !== puzzle.version || record.playtestContentHash !== evidenceHash(puzzle)
              || metrics.score < 80 || metrics.completionRate < 0.8 || metrics.misjudgments !== 0) {
              throw new ApiError(409, "PLAYTEST_NOT_PASSED", "A passing playtest for the current version is required (score>=80, completionRate>=0.8, misjudgments=0)");
            }
            record.approval = { version: puzzle.version, contentHash: evidenceHash(puzzle), at: now };
            transition(document, puzzle, "APPROVED", entry, reason, now);
            return { value: { puzzle, metrics }, audit: entry };
          }

          if (route.action === "publish") {
            requireState(puzzle, ["APPROVED"]);
            const contentHash = evidenceHash(puzzle);
            const review = record.review;
            if (!review || record.reviewVersion !== puzzle.version || record.reviewContentHash !== contentHash || !reviewPasses(review)) throw new ApiError(409, "REVIEW_NOT_PASSED", "A passing human review for the current version is required");
            const metrics = record.playtest;
            if (!metrics || record.playtestVersion !== puzzle.version || record.playtestContentHash !== contentHash || metrics.score < 80 || metrics.completionRate < 0.8 || metrics.misjudgments !== 0) throw new ApiError(409, "PLAYTEST_NOT_PASSED", "A passing playtest for the current version is required");
            if (!record.approval || record.approval.version !== puzzle.version || record.approval.contentHash !== contentHash) throw new ApiError(409, "APPROVAL_NOT_CURRENT", "An approval for the current content version is required");
            return autoCheckPuzzle(puzzle).then((issues) => {
              if (issues.length) throw new ApiError(400, "AUTO_CHECK_FAILED", "Automatic publish checks failed", { issues });
              record.autoChecks ??= [];
              record.autoChecks.push({ version: puzzle.version, contentHash, at: now, issues: [] });
              const existing = record.publishedVersions.find((version) => version.version === puzzle.version);
              if (existing) throw new ApiError(409, "VERSION_ALREADY_PUBLISHED", "This puzzle version has already been published");
              const snapshot = structuredClone(puzzle);
              if (privatePuzzles.some((item) => item.id === puzzle.id && item.version === puzzle.version)) throw new ApiError(409, "VERSION_ALREADY_PUBLISHED", "This puzzle version has already been published");
              transition(document, puzzle, "PUBLISHED", entry, reason, now);
              snapshot.status = "PUBLISHED";
              snapshot.updatedAt = now;
              record.publishedVersions.push({ puzzleId: puzzle.id, version: puzzle.version, publishedAt: now, snapshotHash: (snapshotHash(snapshot)) });
              record.activePublishedVersion = puzzle.version;
              privatePuzzles.push(snapshot);
              catalogVersion = now;
              return { value: { puzzle, record }, privatePuzzles, catalogVersion, audit: entry };
            });
          }

          if (route.action === "deprecate") {
            requireState(puzzle, ["PUBLISHED"]);
            const published = record.publishedVersions.find((version) => version.version === puzzle.version && !version.deprecatedAt);
            if (!published || record.activePublishedVersion !== puzzle.version) throw new ApiError(409, "NOT_ACTIVE", "The current version is not the active published version");
            published.deprecatedAt = now;
            delete record.activePublishedVersion;
            transition(document, puzzle, "DEPRECATED", entry, reason, now);
            catalogVersion = now;
            return { value: { puzzle, record }, catalogVersion, audit: entry };
          }

          const targetVersion = body.targetVersion;
          if (!Number.isInteger(targetVersion) || (targetVersion as number) < 1) throw new ApiError(400, "TARGET_VERSION_INVALID", "targetVersion must be a positive integer");
          requireState(puzzle, ["DEPRECATED"]);
          const target = record.publishedVersions.find((version) => version.version === targetVersion);
          const snapshot = privatePuzzles.find((candidate) => candidate.id === puzzle.id && candidate.version === targetVersion);
          if (!target || !snapshot || target.snapshotHash !== snapshotHash(snapshot)) throw new ApiError(400, "TARGET_NOT_PUBLISHED", "targetVersion must identify an immutable previously published version of this puzzle");
          record.activePublishedVersion = target.version;
          transition(document, puzzle, "ROLLED_BACK", entry, reason, now);
          catalogVersion = now;
          return { value: { puzzle, record, restoredVersion: target.version }, catalogVersion, audit: entry };
        })), traceId });
      }
      throw new ApiError(404, "NOT_FOUND", "Endpoint not found");
    } catch (error) {
      if (error instanceof ApiError) {
        const headers = error.status === 405 ? { Allow: allowedMethods(matchRoute(new URL(request.url ?? "/", "http://localhost").pathname) ?? { kind: "me" }) } : undefined;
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
      result.headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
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
  const repository = new FileAdminRepository(config.dataDir, config, config.catalogVersion);
  await repository.init();
  const api = createAdminApi({ admin: config.admin, sessionSecret: config.sessionSecret, actionConfirmation: config.actionConfirmation, webOrigins: config.webOrigins, playerUsersFile: config.playerUsersFile, repository });
  if (config.host === "0.0.0.0") console.warn("WARNING: ADMIN_API_HOST=0.0.0.0 exposes the administration API on all interfaces. Use VPN and firewall restrictions.");
  await new Promise<void>((resolveListen, reject) => {
    api.server.once("error", reject);
    api.server.listen(config.port, config.host, () => { api.server.off("error", reject); resolveListen(); });
  });
  console.log(`Admin API: http://${config.host}:${config.port}${ADMIN_API_PREFIX}`);
  return api;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startAdminApi().then((api) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { void api.close().then(() => process.exit(0)); });
  }).catch((error: unknown) => {
    console.error(`Admin API failed to start: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
