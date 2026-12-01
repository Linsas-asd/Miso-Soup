import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertAssignmentDecidable,
  assertNotSelfReview,
  assignmentFreshness,
  autoCheckPuzzle,
  buildHumanReview,
  canChangeReviewerStatus,
  canTransition,
  createContentAssistVersion,
  createHostConfigVersion,
  decisionToAssignmentStatus,
  decisionToPuzzleStatus,
  evidenceHash,
  publicContentAssist,
  publicHostConfig,
  resolveContentAssistConfig,
  resolveHostConfig,
  reviewPasses,
  runRulePlaytest,
  snapshotHash,
  validateContentAssistDocument,
  validateHostConfigDocument,
  validatePuzzle,
  validateReviewScores,
  type ContentAssistDocument,
  type ContentAssistSecretsDocument,
  type HostCapability,
  type HostProviderId,
  type HostSecretsDocument,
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
import {
  DEFAULT_REVIEWER_WEB_ORIGIN,
  ASSIST_CHECKS,
  REVIEWER_API_PREFIX,
  REVIEWER_INVITATION_TTL_HOURS,
  type AssistCheckId,
  type AssistRun,
  type ReviewAssignment,
  type ReviewerApplication,
  type ReviewerDecision,
  type ReviewerIdentity,
  type ReviewerSummary,
} from "../../../packages/reviewer-contracts/src/index.ts";
import { DEFAULT_PLAYER_USERS_PATH } from "../../../packages/player-contracts/src/index.ts";
import {
  createAdminSession,
  createReviewerSession,
  hashAdminPassword,
  hashToken,
  hasStrongAdminSecret,
  readAdminSession,
  readReviewerSession,
  verifyAdminPassword,
} from "./auth.ts";
import { AdminConfigurationError, assertArgon2idHash, loadAdminConfig } from "./config.ts";
import { FileAdminAccountStore, MemoryAdminAccountStore, summarizeAdminAccount, type AdminAccountStore } from "./admin-store.ts";
import { FileHostConfigStore, MemoryHostConfigStore, type HostConfigState, type HostConfigStore } from "./host-config-store.ts";
import {
  FileContentAssistStore,
  FileAssistRunStore,
  MemoryAssistRunStore,
  MemoryContentAssistStore,
  type AssistRunStore,
  type ContentAssistConfigStore,
} from "./content-assist-store.ts";
import { runContentAssist, testAssistConnection } from "./content-assist-engine.ts";
import {
  FileReviewerStore,
  FileReviewerDecisionStore,
  MemoryReviewerStore,
  activateReviewer,
  hashInvitationCode,
  newInvitationCode,
  newReviewerAccount,
  summarizeReviewer,
  type ReviewerAccount,
  type ReviewerStore,
} from "./reviewer-store.ts";
import { FileAssignmentStore, MemoryAssignmentStore, type AssignmentStore } from "./assignment-store.ts";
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
/** Request headers the browser builds actually send; preflight must allow every one of them. */
export const ADMIN_ALLOWED_HEADERS = "Authorization, Content-Type, X-Admin-Confirmation, X-Admin-Setup-Token";
const STATUSES: PuzzleStatus[] = ["IDEA", "DRAFT", "AUTO_CHECKING", "REVISION_REQUIRED", "HUMAN_REVIEW", "PLAYTEST", "APPROVED", "PUBLISHED", "DEPRECATED", "ROLLED_BACK"];
const OUTCOMES: AnswerOutcome[] = ["YES", "NO", "IRRELEVANT", "UNDETERMINED"];
const JUDGE_OUTCOMES: JudgeOutcome[] = [...OUTCOMES, "REPHRASE"];

type Route =
  | { kind: "login" | "logout" | "me" | "overview" | "puzzles" | "ideas" | "audit" | "users" }
  | { kind: "bootstrap" | "password" | "revoke-sessions" | "accounts" }
  | { kind: "account-revoke"; id: string }
  | { kind: "host-config" | "host-config-test" | "host-config-activate" | "host-config-rollback" }
  | { kind: "reviewers" | "reviewer-invite" | "assignments" }
  | { kind: "reviewer-status"; id: string }
  | { kind: "reviewer-assign"; id: string }
  | { kind: "assignment-transfer" | "assignment-withdraw"; id: string }
  | { kind: "application-reject"; id: string }
  | { kind: "assist-config" | "assist-config-test" | "assist-config-activate" | "assist-config-rollback" | "assist-runs" }
  | { kind: "puzzle-assist"; id: string }
  | { kind: "idea-decision"; id: string }
  | { kind: "puzzle"; id: string }
  | { kind: "puzzle-action"; id: string; action: "auto-check" | "human-review" | "playtest" | "approve" | "publish" | "deprecate" | "rollback" };

type ReviewerRoute =
  | { kind: "login" | "activate" | "logout" | "me" | "assignments" | "ideas" }
  | { kind: "assignment"; id: string }
  | { kind: "assignment-assist"; id: string }
  | { kind: "assignment-decision"; id: string };

export interface CreateAdminApiOptions {
  admin?: AdminConfig["admin"];
  sessionSecret?: string;
  actionConfirmation?: string;
  webOrigins?: readonly string[];
  reviewerWebOrigins?: readonly string[];
  playerUsersFile?: string;
  repository?: AdminRepository;
  accountStore?: AdminAccountStore;
  hostConfigStore?: HostConfigStore;
  reviewerStore?: ReviewerStore;
  assignmentStore?: AssignmentStore;
  assistConfigStore?: ContentAssistConfigStore;
  assistRunStore?: AssistRunStore;
  reviewerDecisionStore?: { append(decision: { applicationId: string; reviewerId: string; status: "INVITED" | "REJECTED"; at: string; note: string }): Promise<void> };
  setupToken?: string;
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
  if (pathname === `${ADMIN_API_PREFIX}/bootstrap`) return { kind: "bootstrap" };
  if (pathname === `${ADMIN_API_PREFIX}/password`) return { kind: "password" };
  if (pathname === `${ADMIN_API_PREFIX}/sessions/revoke`) return { kind: "revoke-sessions" };
  if (pathname === `${ADMIN_API_PREFIX}/accounts`) return { kind: "accounts" };
  if (pathname === `${ADMIN_API_PREFIX}/host-config`) return { kind: "host-config" };
  if (pathname === `${ADMIN_API_PREFIX}/host-config/test`) return { kind: "host-config-test" };
  if (pathname === `${ADMIN_API_PREFIX}/host-config/activate`) return { kind: "host-config-activate" };
  if (pathname === `${ADMIN_API_PREFIX}/host-config/rollback`) return { kind: "host-config-rollback" };
  if (pathname === `${ADMIN_API_PREFIX}/reviewers`) return { kind: "reviewers" };
  if (pathname === `${ADMIN_API_PREFIX}/reviewers/invite`) return { kind: "reviewer-invite" };
  if (pathname === `${ADMIN_API_PREFIX}/assignments`) return { kind: "assignments" };
  if (pathname === `${ADMIN_API_PREFIX}/assist-config`) return { kind: "assist-config" };
  if (pathname === `${ADMIN_API_PREFIX}/assist-config/test`) return { kind: "assist-config-test" };
  if (pathname === `${ADMIN_API_PREFIX}/assist-config/activate`) return { kind: "assist-config-activate" };
  if (pathname === `${ADMIN_API_PREFIX}/assist-config/rollback`) return { kind: "assist-config-rollback" };
  if (pathname === `${ADMIN_API_PREFIX}/assist-runs`) return { kind: "assist-runs" };
  let match = /^\/api\/admin\/accounts\/([a-z0-9_]+)\/revoke$/.exec(pathname);
  if (match?.[1]) return { kind: "account-revoke", id: match[1] };
  match = /^\/api\/admin\/reviewers\/([a-z0-9_]+)\/status$/.exec(pathname);
  if (match?.[1]) return { kind: "reviewer-status", id: match[1] };
  match = /^\/api\/admin\/reviewers\/([a-z0-9_]+)\/assign$/.exec(pathname);
  if (match?.[1]) return { kind: "reviewer-assign", id: match[1] };
  match = /^\/api\/admin\/assignments\/([a-z0-9_]+)\/(transfer|withdraw)$/.exec(pathname);
  if (match?.[1] && match[2]) return { kind: match[2] === "transfer" ? "assignment-transfer" : "assignment-withdraw", id: match[1] };
  match = /^\/api\/admin\/reviewer-applications\/([a-z0-9_]+)\/reject$/.exec(pathname);
  if (match?.[1]) return { kind: "application-reject", id: match[1] };
  match = /^\/api\/admin\/puzzles\/([a-z0-9_]+)\/assist$/.exec(pathname);
  if (match?.[1]) return { kind: "puzzle-assist", id: match[1] };
  match = /^\/api\/admin\/ideas\/([a-z0-9_]+)\/decision$/.exec(pathname);
  if (match?.[1]) return { kind: "idea-decision", id: match[1] };
  match = /^\/api\/admin\/puzzles\/([a-z0-9_]+)\/(auto-check|human-review|playtest|approve|publish|deprecate|rollback)$/.exec(pathname);
  if (match?.[1] && match[2]) return { kind: "puzzle-action", id: match[1], action: match[2] as "auto-check" | "human-review" | "playtest" | "approve" | "publish" | "deprecate" | "rollback" };
  match = /^\/api\/admin\/puzzles\/([a-z0-9_]+)$/.exec(pathname);
  if (match?.[1]) return { kind: "puzzle", id: match[1] };
  return undefined;
}

function matchReviewerRoute(pathname: string): ReviewerRoute | undefined {
  if (pathname === `${REVIEWER_API_PREFIX}/login`) return { kind: "login" };
  if (pathname === `${REVIEWER_API_PREFIX}/activate`) return { kind: "activate" };
  if (pathname === `${REVIEWER_API_PREFIX}/logout`) return { kind: "logout" };
  if (pathname === `${REVIEWER_API_PREFIX}/me`) return { kind: "me" };
  if (pathname === `${REVIEWER_API_PREFIX}/assignments`) return { kind: "assignments" };
  if (pathname === `${REVIEWER_API_PREFIX}/ideas`) return { kind: "ideas" };
  let match = /^\/api\/review\/assignments\/([a-z0-9_]+)\/assist$/.exec(pathname);
  if (match?.[1]) return { kind: "assignment-assist", id: match[1] };
  match = /^\/api\/review\/assignments\/([a-z0-9_]+)\/decision$/.exec(pathname);
  if (match?.[1]) return { kind: "assignment-decision", id: match[1] };
  match = /^\/api\/review\/assignments\/([a-z0-9_]+)$/.exec(pathname);
  if (match?.[1]) return { kind: "assignment", id: match[1] };
  return undefined;
}

function allowedReviewerMethods(route: ReviewerRoute): string {
  if (route.kind === "ideas" || route.kind === "assignment-assist") return "GET, POST, OPTIONS";
  if (route.kind === "login" || route.kind === "activate" || route.kind === "logout" || route.kind === "assignment-decision") return "POST, OPTIONS";
  return "GET, OPTIONS";
}

function allowedMethods(route: Route): string {
  if (route.kind === "puzzles" || route.kind === "ideas") return "GET, POST, OPTIONS";
  if (route.kind === "host-config" || route.kind === "assist-config") return "GET, POST, OPTIONS";
  if (route.kind === "puzzle") return "GET, PUT, OPTIONS";
  if (route.kind === "reviewers" || route.kind === "assignments" || route.kind === "assist-runs") return "GET, OPTIONS";
  if (["idea-decision", "puzzle-action", "login", "logout", "bootstrap", "password", "revoke-sessions", "account-revoke", "host-config-test", "host-config-activate", "host-config-rollback",
    "reviewer-invite", "reviewer-status", "reviewer-assign", "assignment-transfer", "assignment-withdraw", "application-reject", "puzzle-assist",
    "assist-config-test", "assist-config-activate", "assist-config-rollback"].includes(route.kind)) return "POST, OPTIONS";
  return "GET, OPTIONS";
}

const HOST_CAPABILITY_VALUES: readonly HostCapability[] = ["narration", "question"];
const ASSIST_CHECK_IDS: readonly AssistCheckId[] = ASSIST_CHECKS;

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

/**
 * Reviewer applications are authored by the player service in the same snapshot
 * file. They are read here, never written, so each file keeps exactly one writer.
 */
async function readReviewerApplications(filePath: string): Promise<ReviewerApplication[]> {
  let raw: string;
  try { raw = await readFile(filePath, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new ApiError(500, "PLAYER_DIRECTORY_UNAVAILABLE", "Player directory is unavailable");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!isRecord(parsed) || !Array.isArray(parsed.reviewerApplications)) return [];
  return parsed.reviewerApplications.flatMap((value) => {
    if (!isRecord(value) || typeof value.id !== "string" || typeof value.playerId !== "string" || typeof value.email !== "string"
      || typeof value.statement !== "string" || typeof value.createdAt !== "string") return [];
    return [{
      id: value.id,
      playerId: value.playerId,
      email: value.email,
      displayName: typeof value.displayName === "string" ? value.displayName : value.email,
      statement: value.statement,
      availability: typeof value.availability === "string" ? value.availability : "",
      status: value.status === "INVITED" || value.status === "REJECTED" ? value.status : "APPLIED",
      createdAt: value.createdAt,
      updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : value.createdAt,
    } satisfies ReviewerApplication];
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
  const accountStore: AdminAccountStore = options.accountStore ?? new MemoryAdminAccountStore();
  const hostConfigStore: HostConfigStore = options.hostConfigStore ?? new MemoryHostConfigStore(undefined, clock);
  const reviewerStore: ReviewerStore = options.reviewerStore ?? new MemoryReviewerStore();
  const assignmentStore: AssignmentStore = options.assignmentStore ?? new MemoryAssignmentStore();
  const assistConfigStore: ContentAssistConfigStore = options.assistConfigStore ?? new MemoryContentAssistStore(undefined, clock);
  const assistRunStore: AssistRunStore = options.assistRunStore ?? new MemoryAssistRunStore();
  const reviewerDecisionStore = options.reviewerDecisionStore ?? { append: async () => undefined };
  const sessions = new Map<string, { admin: AdminIdentity; expiresAt: string; epoch: number }>();
  const reviewerSessions = new Map<string, { reviewer: ReviewerIdentity; expiresAt: string; epoch: number }>();
  const loginAttempts = new Map<string, { count: number; resetAt: number }>();
  const reviewerLoginAttempts = new Map<string, { count: number; resetAt: number }>();
  const adminWebOrigins = new Set(options.webOrigins ?? [DEFAULT_ADMIN_WEB_ORIGIN]);
  const reviewerWebOrigins = new Set(options.reviewerWebOrigins ?? [DEFAULT_REVIEWER_WEB_ORIGIN]);
  let mutationQueue: Promise<void> = Promise.resolve();

  function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = mutationQueue.then(operation, operation);
    mutationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  async function authenticate(request: IncomingMessage): Promise<{ token: string; admin: AdminIdentity; epoch: number }> {
    const header = request.headers.authorization;
    const match = /^Bearer ([^\s]+)$/i.exec(header ?? "");
    if (!match?.[1] || !options.sessionSecret) throw new ApiError(401, "UNAUTHENTICATED", "Administrator authentication required");
    const session = readAdminSession(match[1], options.sessionSecret, clock());
    if (!session) throw new ApiError(401, "UNAUTHENTICATED", "Administrator session is invalid or expired");
    const account = await accountStore.findById(session.admin.id);
    if (account) {
      if (account.disabled) throw new ApiError(401, "ACCOUNT_DISABLED", "Administrator account is disabled");
      if (account.sessionEpoch !== session.epoch) throw new ApiError(401, "SESSION_REVOKED", "Administrator session was revoked; sign in again");
    } else if (options.admin?.id === session.admin.id) {
      if (session.epoch !== 0) throw new ApiError(401, "SESSION_REVOKED", "Administrator session was revoked; sign in again");
    } else {
      throw new ApiError(401, "UNAUTHENTICATED", "Administrator account no longer exists");
    }
    const stored = sessions.get(session.tokenHash);
    if (!stored || stored.expiresAt <= clock().toISOString()) throw new ApiError(401, "UNAUTHENTICATED", "Administrator session is invalid or expired");
    return { token: match[1], admin: stored.admin, epoch: session.epoch };
  }

  async function issueSession(admin: AdminIdentity, epoch: number): Promise<{ token: string; expiresAt: string }> {
    const { token, session } = createAdminSession(admin, options.sessionSecret ?? "", clock(), epoch);
    sessions.set(session.tokenHash, { admin: session.admin, expiresAt: session.expiresAt, epoch });
    return { token, expiresAt: session.expiresAt };
  }

  function revokeAdministrator(adminId: string): number {
    let removed = 0;
    for (const [key, value] of sessions) {
      if (value.admin.id === adminId) { sessions.delete(key); removed += 1; }
    }
    return removed;
  }

  function revokeReviewer(reviewerId: string): number {
    let removed = 0;
    for (const [key, value] of reviewerSessions) {
      if (value.reviewer.id === reviewerId) { reviewerSessions.delete(key); removed += 1; }
    }
    return removed;
  }

  async function authenticateReviewer(request: IncomingMessage): Promise<{ token: string; account: ReviewerAccount; reviewer: ReviewerIdentity }> {
    const header = request.headers.authorization;
    const match = /^Bearer ([^\s]+)$/i.exec(header ?? "");
    if (!match?.[1] || !options.sessionSecret) throw new ApiError(401, "UNAUTHENTICATED", "Reviewer authentication required");
    const session = readReviewerSession(match[1], options.sessionSecret, clock());
    if (!session) throw new ApiError(401, "UNAUTHENTICATED", "Reviewer session is invalid or expired");
    const account = await reviewerStore.findById(session.reviewer.id);
    if (!account) throw new ApiError(401, "UNAUTHENTICATED", "Reviewer account no longer exists");
    if (account.status !== "AUTHORIZED") {
      const code = account.status === "PAUSED" ? "REVIEWER_PAUSED" : account.status === "REVOKED" ? "REVIEWER_REVOKED" : "REVIEWER_NOT_AUTHORIZED";
      throw new ApiError(403, code, `Reviewer status is ${account.status}; access is denied`);
    }
    if (account.sessionEpoch !== session.epoch) throw new ApiError(401, "SESSION_REVOKED", "Reviewer session was revoked; sign in again");
    const stored = reviewerSessions.get(session.tokenHash);
    if (!stored || stored.expiresAt <= clock().toISOString()) throw new ApiError(401, "UNAUTHENTICATED", "Reviewer session is invalid or expired");
    return { token: match[1], account, reviewer: { id: account.id, email: account.email, displayName: account.displayName } };
  }

  /** The version snapshot the assignment was created against, never the current draft. */
  function assignmentSnapshot(document: StoredKnowledgeBaseDocument, assignment: ReviewAssignment): PuzzlePackage | undefined {
    const record = document.records[assignment.puzzleId];
    const snapshot = record?.versions?.find((version) => version.version === assignment.puzzleVersion);
    if (snapshot) return snapshot;
    const current = document.puzzles.find((puzzle) => puzzle.id === assignment.puzzleId);
    return current && current.version === assignment.puzzleVersion ? current : undefined;
  }

  async function reviewerAssignmentView(assignment: ReviewAssignment): Promise<Record<string, unknown>> {
    const document = await repository.getKnowledgeBase();
    const current = document.puzzles.find((puzzle) => puzzle.id === assignment.puzzleId);
    const freshness = assignmentFreshness(assignment, current);
    const base = {
      assignment,
      stale: freshness.stale,
      ...(freshness.reason ? { staleReason: freshness.reason } : {}),
      ...(current ? { puzzleStatus: current.status } : {}),
    };
    if (freshness.stale) return base;
    const snapshot = assignmentSnapshot(document, assignment);
    if (!snapshot) return { ...base, stale: true, staleReason: "PUZZLE_MISSING" as const };
    const record = document.records[assignment.puzzleId];
    return {
      ...base,
      puzzle: {
        id: snapshot.id,
        version: snapshot.version,
        title: snapshot.title,
        surface: snapshot.surface,
        solution: snapshot.solution,
        metadata: snapshot.metadata,
        rights: snapshot.rights,
        eyes: snapshot.eyes,
        hints: snapshot.hints,
        questionPolicies: snapshot.questionPolicies,
        testCases: snapshot.testCases,
        factGraph: snapshot.factGraph,
        ...(snapshot.narrative ? { narrative: snapshot.narrative } : {}),
        status: snapshot.status,
      },
      autoCheck: (record?.autoChecks ?? []).filter((entry) => entry.version === assignment.puzzleVersion).at(-1) ?? null,
      playtest: record?.playtestVersion === assignment.puzzleVersion ? record.playtest ?? null : null,
    };
  }

  async function runAssistForPuzzle(input: {
    puzzle: PuzzlePackage;
    version: number;
    configVersion?: number;
    actor: AdminIdentity;
    traceId: string;
    allowRemote: boolean;
  }): Promise<{ run: AssistRun; state: { document: ContentAssistDocument; secrets?: ContentAssistSecretsDocument } }> {
    const state = await assistConfigStore.read();
    const config = resolveContentAssistConfig(state.document, input.version ?? input.configVersion);
    if (!config) throw new ApiError(404, "ASSIST_VERSION_NOT_FOUND", "Content assist configuration version not found");
    if (!config.enabled) throw new ApiError(409, "ASSIST_VERSION_DISABLED", "Content assist configuration version is disabled");
    const apiKey = state.secrets?.entries.find((entry) => entry.version === config.version)?.apiKey;
    const others = (await repository.listPuzzles()).filter((puzzle) => puzzle.id !== input.puzzle.id);
    const execution = await runContentAssist({
      puzzle: input.puzzle,
      others,
      config: input.allowRemote ? config : { ...config, provider: "local-heuristic" },
      ...(apiKey ? { apiKey } : {}),
      createdBy: input.actor.email,
      now: clock().toISOString(),
    });
    await assistRunStore.append(execution.run);
    await repository.appendAudit(audit(input.actor, { type: "assist-run", id: execution.run.id, version: execution.run.configVersion }, "ASSIST_RUN", `辅审：${input.puzzle.id} v${input.puzzle.version}`, input.traceId));
    return { run: execution.run, state };
  }

  function requireConfirmation(request: IncomingMessage): void {
    const header = request.headers["x-admin-confirmation"];
    if (!confirmationMatches(typeof header === "string" ? header : undefined, options.actionConfirmation)) {
      throw new ApiError(403, "CONFIRMATION_INVALID", "X-Admin-Confirmation must exactly match the deployment configuration");
    }
  }

  function requireReason(body: Record<string, unknown>): string { return requiredText(body.reason, "reason"); }

  async function testHostConnection(config: { provider: HostProviderId; baseUrl?: string; timeoutMs: number }, apiKey: string | undefined): Promise<{ ok: boolean; code: string; message: string; latencyMs: number }> {
    if (config.provider === "local-policy") return { ok: true, code: "LOCAL_READY", message: "本地规则主持可直接使用，无需外部凭据。", latencyMs: 0 };
    if (!config.baseUrl) return { ok: false, code: "BASE_URL_MISSING", message: "远程主持缺少服务地址。", latencyMs: 0 };
    if (!apiKey) return { ok: false, code: "MISSING_CREDENTIAL", message: "服务端未保存该版本的密钥；游戏会按本地规则继续。", latencyMs: 0 };
    const startedAt = Date.now();
    try {
      const response = await fetch(`${config.baseUrl.replace(/\/+$/, "")}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(Math.min(config.timeoutMs, 8_000)),
      });
      return {
        ok: response.ok,
        code: response.ok ? "REMOTE_OK" : `REMOTE_HTTP_${response.status}`,
        message: response.ok ? "模型服务可访问。" : `模型服务返回 ${response.status}；游戏会回退本地规则。`,
        latencyMs: Date.now() - startedAt,
      };
    } catch (error) {
      return {
        ok: false,
        code: "UNREACHABLE",
        message: `无法连接模型服务：${error instanceof Error ? error.message : "unknown"}；游戏会回退本地规则。`,
        latencyMs: Date.now() - startedAt,
      };
    }
  }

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

  function issueReviewerSession(reviewer: ReviewerIdentity, epoch: number): { token: string; expiresAt: string } {
    const { token, session } = createReviewerSession(reviewer, options.sessionSecret ?? "", clock(), epoch);
    reviewerSessions.set(session.tokenHash, { reviewer: session.reviewer, expiresAt: session.expiresAt, epoch });
    return { token, expiresAt: session.expiresAt };
  }

  /** Independent reviewer surface: no configuration, authorization, publishing or rollback routes exist here. */
  const handleReviewer = async (request: IncomingMessage, url: URL, traceId: string): Promise<Response> => {
    const route = matchReviewerRoute(url.pathname);
    if (!route) throw new ApiError(404, "NOT_FOUND", "Endpoint not found");
    const origin = request.headers.origin;
    if (origin && !reviewerWebOrigins.has(origin)) throw new ApiError(403, "ORIGIN_REJECTED", "Request origin is not allowed");
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { Allow: allowedReviewerMethods(route), "Access-Control-Max-Age": "600" } });
    const method = request.method ?? "GET";
    const expected = allowedReviewerMethods(route).split(", ").filter((entry) => entry !== "OPTIONS");
    if (!expected.includes(method)) throw new ApiError(405, "METHOD_NOT_ALLOWED", "Method not allowed");

    if (route.kind === "activate") {
      const body = await readJson(request);
      const email = requiredText(body.email, "email", 200).toLowerCase();
      const inviteCode = requiredText(body.inviteCode, "inviteCode", 200);
      const password = typeof body.password === "string" ? body.password : "";
      if (Array.from(password).length < 12) throw new ApiError(400, "PASSWORD_WEAK", "Reviewer password must contain at least 12 characters");
      const account = await reviewerStore.findByEmail(email);
      if (!account || account.status === "REVOKED") throw new ApiError(400, "INVITATION_INVALID", "Invitation is invalid or expired");
      if (account.activatedAt) throw new ApiError(409, "ALREADY_ACTIVATED", "This invitation has already been activated");
      if (!account.inviteTokenHash || !confirmationMatches(hashInvitationCode(inviteCode), account.inviteTokenHash)) {
        throw new ApiError(400, "INVITATION_INVALID", "Invitation is invalid or expired");
      }
      if (!account.inviteExpiresAt || Date.parse(account.inviteExpiresAt) <= clock().getTime()) {
        throw new ApiError(400, "INVITATION_EXPIRED", "Invitation is invalid or expired");
      }
      const activated = activateReviewer(account, password, clock().toISOString());
      await reviewerStore.save(activated);
      await repository.appendAudit(audit({ id: activated.id, email: activated.email }, { type: "reviewer", id: activated.id, version: 1 }, "REVIEWER_ACTIVATE", "受邀审查员激活账号", traceId));
      return json(200, { data: { activated: true, status: activated.status, email: activated.email, message: "账号已激活，等待管理员授权后即可进入工作台。" }, traceId });
    }

    if (route.kind === "login") {
      const body = await readJson(request);
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      const nowMs = clock().getTime();
      const attemptKey = createHash("sha256").update(`${request.socket.remoteAddress ?? "unknown"}\0${email}`).digest("hex");
      const attempt = reviewerLoginAttempts.get(attemptKey);
      if (attempt && attempt.resetAt > nowMs && attempt.count >= 5) throw new ApiError(429, "RATE_LIMITED", "Too many reviewer login attempts. Try again later.");
      reviewerLoginAttempts.set(attemptKey, attempt && attempt.resetAt > nowMs ? { count: attempt.count + 1, resetAt: attempt.resetAt } : { count: 1, resetAt: nowMs + 15 * 60 * 1000 });
      const account = await reviewerStore.findByEmail(email);
      if (!account) throw new ApiError(401, "LOGIN_FAILED", "Invalid reviewer credentials");
      if (!account.activatedAt || !account.passwordHash) throw new ApiError(403, "REVIEWER_NOT_ACTIVATED", "Activate the invitation before signing in");
      if (!verifyAdminPassword(account.passwordHash, password)) throw new ApiError(401, "LOGIN_FAILED", "Invalid reviewer credentials");
      if (account.status !== "AUTHORIZED") {
        const code = account.status === "INVITED" ? "REVIEWER_PENDING_AUTHORIZATION" : account.status === "PAUSED" ? "REVIEWER_PAUSED" : "REVIEWER_REVOKED";
        throw new ApiError(403, code, `Reviewer status is ${account.status}`);
      }
      reviewerLoginAttempts.delete(attemptKey);
      const issued = issueReviewerSession({ id: account.id, email: account.email, displayName: account.displayName }, account.sessionEpoch);
      return json(200, { data: { token: issued.token, tokenType: "Bearer", expiresAt: issued.expiresAt, reviewer: { id: account.id, email: account.email, displayName: account.displayName }, status: account.status }, traceId });
    }

    const { token, account, reviewer } = await authenticateReviewer(request);
    if (route.kind === "logout") {
      reviewerSessions.delete(hashToken(token));
      return json(200, { data: { ok: true }, traceId });
    }
    if (route.kind === "me") {
      const assignments = await assignmentStore.listForReviewer(reviewer.id);
      return json(200, {
        data: {
          reviewer,
          status: account.status,
          permissions: ["READ_ASSIGNED_VERSION", "RUN_ASSIST_SUGGESTIONS", "SUBMIT_REVIEW", "SUBMIT_IDEA"],
          assignments: { total: assignments.length, open: assignments.filter((entry) => entry.status === "ASSIGNED").length },
        },
        traceId,
      });
    }

    if (route.kind === "assignments") {
      const assignments = await assignmentStore.listForReviewer(reviewer.id);
      const document = await repository.getKnowledgeBase();
      const items = assignments
        .sort((left, right) => right.assignedAt.localeCompare(left.assignedAt))
        .map((assignment) => {
          const current = document.puzzles.find((puzzle) => puzzle.id === assignment.puzzleId);
          const freshness = assignmentFreshness(assignment, current);
          return {
            assignment,
            stale: freshness.stale,
            ...(freshness.reason ? { staleReason: freshness.reason } : {}),
            title: current?.title ?? "已移除的稿件",
            puzzleStatus: current?.status ?? null,
          };
        });
      return json(200, { data: items, traceId });
    }

    if (route.kind === "assignment") {
      const assignment = await assignmentStore.findById(route.id);
      if (!assignment || assignment.reviewerId !== reviewer.id) throw new ApiError(404, "ASSIGNMENT_NOT_FOUND", "Assignment not found");
      return json(200, { data: await reviewerAssignmentView(assignment), traceId });
    }

    if (route.kind === "assignment-assist" && method === "GET") {
      const assignment = await assignmentStore.findById(route.id);
      if (!assignment || assignment.reviewerId !== reviewer.id) throw new ApiError(404, "ASSIGNMENT_NOT_FOUND", "Assignment not found");
      const runs = (await assistRunStore.list(assignment.puzzleId)).filter((run) => run.version === assignment.puzzleVersion);
      return json(200, { data: runs.slice(0, 5), traceId });
    }

    if (route.kind === "assignment-assist" && method === "POST") {
      const assignment = await assignmentStore.findById(route.id);
      if (!assignment || assignment.reviewerId !== reviewer.id) throw new ApiError(404, "ASSIGNMENT_NOT_FOUND", "Assignment not found");
      if (assignment.status !== "ASSIGNED") throw new ApiError(409, "ASSIGNMENT_CLOSED", "This assignment is already closed");
      const document = await repository.getKnowledgeBase();
      const snapshot = assignmentSnapshot(document, assignment);
      if (!snapshot) throw new ApiError(404, "PUZZLE_NOT_FOUND", "Assigned version is no longer stored");
      const freshness = assignmentFreshness(assignment, document.puzzles.find((puzzle) => puzzle.id === assignment.puzzleId));
      if (freshness.stale) throw new ApiError(409, "ASSIGNMENT_STALE", "The assigned version is no longer current");
      // Reviewers never choose the model configuration; the administrator's active version applies.
      const { run } = await runAssistForPuzzle({ puzzle: snapshot, version: snapshot.version, actor: reviewer, traceId, allowRemote: true });
      return json(201, { data: run, traceId });
    }

    if (route.kind === "assignment-decision") {
      const assignment = await assignmentStore.findById(route.id);
      if (!assignment || assignment.reviewerId !== reviewer.id) throw new ApiError(404, "ASSIGNMENT_NOT_FOUND", "Assignment not found");
      const body = await readJson(request);
      const decision = body.decision;
      if (decision !== "PASS" && decision !== "REVISE" && decision !== "REJECT") throw new ApiError(400, "DECISION_INVALID", "decision must be PASS, REVISE or REJECT");
      const now = clock().toISOString();
      let review: HumanReview;
      try {
        review = buildHumanReview({
          reviewer: `${account.displayName} <${account.email}>`,
          decision: decision as ReviewerDecision,
          reason: requiredText(body.opinion, "opinion", 4000),
          scores: body.scores,
          compliancePassed: body.compliancePassed,
          now,
        });
        const document = await repository.getKnowledgeBase();
        assertAssignmentDecidable(assignment, document.puzzles.find((puzzle) => puzzle.id === assignment.puzzleId), reviewer.id, account.displayName);
      } catch (error) {
        if (error instanceof ApiError) throw error;
        if (error && typeof error === "object" && "code" in error) {
          const rule = error as { code: string; message: string; details?: Record<string, unknown> };
          const status = rule.code === "SELF_REVIEW_FORBIDDEN" || rule.code === "ASSIGNMENT_NOT_OWNED" ? 403
            : rule.code === "ASSIGNMENT_STALE" || rule.code === "ASSIGNMENT_CLOSED" || rule.code === "PUZZLE_NOT_REVIEWABLE" ? 409
              : 400;
          throw new ApiError(status, rule.code, rule.message, rule.details ?? {});
        }
        throw error;
      }
      const outcome = await exclusive(() => repository.commitKnowledge((document) => {
        const puzzle = puzzleFor(document, assignment.puzzleId);
        const freshness = assignmentFreshness(assignment, puzzle);
        if (freshness.stale) throw new ApiError(409, "ASSIGNMENT_STALE", "The assigned version is no longer current", { ...freshness });
        requireState(puzzle, ["HUMAN_REVIEW", "PLAYTEST"]);
        const record = recordFor(document, puzzle.id);
        record.review = review;
        record.reviewVersion = puzzle.version;
        record.reviewContentHash = evidenceHash(puzzle);
        record.reviewerReview = {
          assignmentId: assignment.id,
          reviewerId: reviewer.id,
          reviewerEmail: reviewer.email,
          decidedAt: now,
          decision: decision as ReviewerDecision,
        };
        const entry = audit({ id: reviewer.id, email: reviewer.email }, { type: "puzzle", id: puzzle.id, version: puzzle.version }, "REVIEWER_DECISION", review.reason, traceId);
        const target = decisionToPuzzleStatus(decision as ReviewerDecision, review);
        if (puzzle.status !== "PLAYTEST" || target === "REVISION_REQUIRED") {
          if (puzzle.status === target) throw new ApiError(409, "INVALID_STATE", `Puzzle is already ${target}`);
          transition(document, puzzle, target, entry, review.reason, now);
        }
        return { value: { puzzle, review, target }, audit: entry };
      }));
      const closed: ReviewAssignment = {
        ...assignment,
        status: decisionToAssignmentStatus(decision as ReviewerDecision),
        decidedAt: now,
        opinion: review.reason,
        scores: review.scores as unknown as Record<string, number>,
        compliancePassed: review.compliancePassed,
      };
      await assignmentStore.save(closed);
      return json(200, { data: { ...outcome, assignment: closed }, traceId });
    }

    if (route.kind === "ideas" && method === "GET") {
      const document = await repository.getKnowledgeBase();
      return json(200, { data: document.ideas.filter((idea) => idea.authorReviewerId === reviewer.id), traceId });
    }

    if (route.kind === "ideas" && method === "POST") {
      const body = await readJson(request);
      const idea = parseIdea(body, clock().toISOString());
      const authored: TopicIdea = { ...idea, authorReviewerId: reviewer.id, authorLabel: account.displayName };
      await exclusive(() => repository.commitKnowledge((document) => {
        document.ideas.push(authored);
        return { value: authored, audit: audit({ id: reviewer.id, email: reviewer.email }, { type: "idea", id: authored.id, version: 1 }, "CREATE_IDEA", "受邀审查员提交题材简投", traceId) };
      }));
      return json(201, { data: authored, traceId });
    }

    throw new ApiError(404, "NOT_FOUND", "Endpoint not found");
  };

  const handler = async (request: IncomingMessage): Promise<Response> => {
    const traceId = randomUUID();
    try {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
      if (url.pathname === REVIEWER_API_PREFIX || url.pathname.startsWith(`${REVIEWER_API_PREFIX}/`)) {
        return await handleReviewer(request, url, traceId);
      }
      if (url.pathname !== ADMIN_API_PREFIX && !url.pathname.startsWith(`${ADMIN_API_PREFIX}/`)) throw new ApiError(404, "NOT_FOUND", "Endpoint not found");
      const route = matchRoute(url.pathname);
      if (!route) throw new ApiError(404, "NOT_FOUND", "Endpoint not found");
      const origin = request.headers.origin;
      if (origin && !adminWebOrigins.has(origin)) throw new ApiError(403, "ORIGIN_REJECTED", "Request origin is not allowed");
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { Allow: allowedMethods(route), "Access-Control-Max-Age": "600" } });
      const method = request.method ?? "GET";
      const expected = allowedMethods(route).split(", ").filter((entry) => entry !== "OPTIONS");
      if (!expected.includes(method)) throw new ApiError(405, "METHOD_NOT_ALLOWED", "Method not allowed");

      if (route.kind === "bootstrap") {
        const provided = request.headers["x-admin-setup-token"];
        if (!options.setupToken || !confirmationMatches(typeof provided === "string" ? provided : undefined, options.setupToken)) {
          throw new ApiError(403, "SETUP_TOKEN_INVALID", "First-run bootstrap requires the configured setup token");
        }
        if ((await accountStore.count()) > 0) throw new ApiError(409, "ALREADY_BOOTSTRAPPED", "An administrator account already exists; use password reset instead");
        const body = await readJson(request);
        const email = requiredText(body.email, "email", 200).toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError(400, "EMAIL_INVALID", "A valid administrator email is required");
        const password = typeof body.password === "string" ? body.password : "";
        if (Array.from(password).length < 12) throw new ApiError(400, "PASSWORD_WEAK", "Administrator password must contain at least 12 characters");
        let account;
        try {
          account = await accountStore.create({ email, password, displayName: typeof body.displayName === "string" ? body.displayName : undefined, role: "owner", now: clock().toISOString() });
        } catch (error) {
          throw new ApiError(409, "BOOTSTRAP_FAILED", error instanceof Error ? error.message : "Administrator bootstrap failed");
        }
        const entry = audit({ id: account.id, email: account.email }, { type: "admin", id: account.id, version: 1 }, "ADMIN_BOOTSTRAP", "首个管理员开通", traceId);
        await repository.appendAudit(entry);
        const issued = await issueSession({ id: account.id, email: account.email }, account.sessionEpoch);
        return json(201, { data: { token: issued.token, tokenType: "Bearer", expiresAt: issued.expiresAt, admin: { id: account.id, email: account.email }, account: summarizeAdminAccount(account) }, traceId });
      }

      if (route.kind === "login") {
        const body = await readJson(request);
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        const password = typeof body.password === "string" ? body.password : "";
        const now = clock().getTime();
        const attemptKey = createHash("sha256").update(`${request.socket.remoteAddress ?? "unknown"}\0${email}`).digest("hex");
        const attempt = loginAttempts.get(attemptKey);
        if (attempt && attempt.resetAt > now && attempt.count >= 5) throw new ApiError(429, "RATE_LIMITED", "Too many login attempts. Try again later.");
        loginAttempts.set(attemptKey, attempt && attempt.resetAt > now ? { count: attempt.count + 1, resetAt: attempt.resetAt } : { count: 1, resetAt: now + 15 * 60 * 1000 });
        const account = (await accountStore.count()) > 0 ? await accountStore.findByEmail(email) : undefined;
        let identity: AdminIdentity | undefined;
        let epoch = 0;
        if (account) {
          if (account.disabled || !verifyAdminPassword(account.passwordHash, password)) throw new ApiError(401, "LOGIN_FAILED", "Invalid administrator credentials");
          identity = { id: account.id, email: account.email };
          epoch = account.sessionEpoch;
        } else if ((await accountStore.count()) === 0 && options.admin && email === options.admin.email && verifyAdminPassword(options.admin.passwordHash, password)) {
          identity = { id: options.admin.id, email: options.admin.email };
        }
        if (!identity) throw new ApiError(401, "LOGIN_FAILED", "Invalid administrator credentials");
        loginAttempts.delete(attemptKey);
        const issued = await issueSession(identity, epoch);
        return json(200, { data: { token: issued.token, tokenType: "Bearer", expiresAt: issued.expiresAt, admin: identity }, traceId });
      }

      const { token, admin, epoch } = await authenticate(request);
      if (route.kind === "logout") {
        sessions.delete(hashToken(token));
        return json(200, { data: { ok: true }, traceId });
      }
      if (route.kind === "me") {
        const account = await accountStore.findById(admin.id);
        return json(200, { data: { admin, epoch, role: account?.role ?? "owner", ...(account ? { account: summarizeAdminAccount(account) } : {}) }, traceId });
      }
      if (route.kind === "accounts") {
        const accounts = await accountStore.list();
        return json(200, { data: accounts.map(summarizeAdminAccount), traceId });
      }
      if (route.kind === "host-config" && method === "GET") {
        const state = await hostConfigStore.read();
        return json(200, { data: { document: publicHostConfig(state.document, state.secrets), resolved: resolveHostConfig(state.document) ?? null }, traceId });
      }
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

      if (route.kind === "password") {
        const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
        const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
        if (Array.from(newPassword).length < 12) throw new ApiError(400, "PASSWORD_WEAK", "New password must contain at least 12 characters");
        const account = await accountStore.findById(admin.id);
        if (!account) throw new ApiError(409, "ENV_ADMIN_IMMUTABLE", "This administrator is configured by environment variables and cannot be changed here");
        if (!verifyAdminPassword(account.passwordHash, currentPassword)) throw new ApiError(403, "CURRENT_PASSWORD_INVALID", "Current password is incorrect");
        const updated = await accountStore.update(account.id, { passwordHash: hashAdminPassword(newPassword), sessionEpoch: account.sessionEpoch + 1, updatedAt: now });
        if (!updated) throw new ApiError(500, "ACCOUNT_UPDATE_FAILED", "Administrator account could not be updated");
        revokeAdministrator(admin.id);
        await repository.appendAudit(audit(admin, { type: "admin", id: admin.id, version: 1 }, "ADMIN_PASSWORD_CHANGE", reason, traceId));
        const issued = await issueSession(admin, updated.sessionEpoch);
        return json(200, { data: { ok: true, token: issued.token, expiresAt: issued.expiresAt, revokedSessions: true }, traceId });
      }

      if (route.kind === "revoke-sessions") {
        const account = await accountStore.findById(admin.id);
        if (!account) throw new ApiError(409, "ENV_ADMIN_IMMUTABLE", "This administrator is configured by environment variables and cannot revoke its sessions");
        const updated = await accountStore.update(account.id, { sessionEpoch: account.sessionEpoch + 1, updatedAt: now });
        const revoked = revokeAdministrator(admin.id);
        await repository.appendAudit(audit(admin, { type: "admin", id: admin.id, version: 1 }, "ADMIN_REVOKE_SESSIONS", reason, traceId));
        return json(200, { data: { ok: true, sessionEpoch: updated?.sessionEpoch ?? account.sessionEpoch + 1, revoked }, traceId });
      }

      if (route.kind === "account-revoke") {
        const requester = await accountStore.findById(admin.id);
        if (!requester || requester.role !== "owner") throw new ApiError(403, "OWNER_REQUIRED", "Only the owner administrator can revoke another account");
        if (route.id === admin.id) throw new ApiError(400, "SELF_REVOKE", "Use the session revocation endpoint for your own account");
        const target = await accountStore.findById(route.id);
        if (!target) throw new ApiError(404, "ACCOUNT_NOT_FOUND", "Administrator account not found");
        const updated = await accountStore.update(target.id, { sessionEpoch: target.sessionEpoch + 1, updatedAt: now });
        const revoked = revokeAdministrator(target.id);
        await repository.appendAudit(audit(admin, { type: "admin", id: target.id, version: 1 }, "ADMIN_REVOKE_SESSIONS", reason, traceId));
        return json(200, { data: { ok: true, account: updated ? summarizeAdminAccount(updated) : summarizeAdminAccount(target), revoked }, traceId });
      }

      if (route.kind === "host-config" && method === "POST") {
        const provider = String(body.provider ?? "");
        if (provider !== "local-policy" && provider !== "openai-compatible") throw new ApiError(400, "PROVIDER_INVALID", "provider must be local-policy or openai-compatible");
        const capabilities = Array.isArray(body.capabilities)
          ? [...new Set(body.capabilities.filter((entry): entry is HostCapability => HOST_CAPABILITY_VALUES.includes(entry as HostCapability)))]
          : [];
        if (capabilities.length === 0) throw new ApiError(400, "CAPABILITY_REQUIRED", "Select at least one of narration or question");
        const state = await hostConfigStore.read();
        const document = createHostConfigVersion(state.document, {
          label: requiredText(body.label, "label", 80),
          provider,
          model: requiredText(body.model, "model", 120),
          ...(typeof body.baseUrl === "string" && body.baseUrl.trim() ? { baseUrl: requiredText(body.baseUrl, "baseUrl", 300) } : {}),
          capabilities,
          timeoutMs: Number(body.timeoutMs ?? 5_000),
          enabled: body.enabled !== false,
          createdAt: now,
          createdBy: admin.email,
          note: typeof body.note === "string" ? body.note.slice(0, 500) : "",
        });
        const created = document.versions.at(-1)!;
        const check = validateHostConfigDocument(document);
        if (!check.ok) throw new ApiError(400, "HOST_CONFIG_INVALID", "Host configuration is invalid", { issues: check.issues });
        const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
        const secrets: HostSecretsDocument | undefined = apiKey
          ? { schemaVersion: 1, entries: [...(state.secrets?.entries ?? []).filter((entry) => entry.version !== created.version), { version: created.version, apiKey }] }
          : state.secrets;
        await hostConfigStore.write(document, secrets);
        await repository.appendAudit(audit(admin, { type: "host-config", id: `host_v${created.version}`, version: created.version }, "HOST_CONFIG_CREATE", reason, traceId));
        return json(201, { data: { document: publicHostConfig(document, secrets), created }, traceId });
      }

      if (route.kind === "host-config-activate" || route.kind === "host-config-rollback") {
        const state = await hostConfigStore.read();
        const requested = route.kind === "host-config-rollback" && body.version === undefined ? state.document.previousActiveVersion : Number(body.version);
        if (!Number.isInteger(requested) || (requested as number) < 1) throw new ApiError(400, "VERSION_INVALID", "version must identify a configured host version");
        const target = resolveHostConfig(state.document, requested as number);
        if (!target) throw new ApiError(404, "HOST_VERSION_NOT_FOUND", "Host configuration version not found");
        if (!target.enabled) throw new ApiError(409, "HOST_VERSION_DISABLED", "Cannot activate a disabled host configuration version");
        const document = { ...state.document, previousActiveVersion: state.document.activeVersion, activeVersion: target.version };
        await hostConfigStore.write(document, state.secrets);
        await repository.appendAudit(audit(admin, { type: "host-config", id: `host_v${target.version}`, version: target.version }, route.kind === "host-config-rollback" ? "HOST_CONFIG_ROLLBACK" : "HOST_CONFIG_ACTIVATE", reason, traceId));
        return json(200, { data: { document: publicHostConfig(document, state.secrets), activeVersion: target.version, previousActiveVersion: state.document.activeVersion }, traceId });
      }

      if (route.kind === "host-config-test") {
        const state = await hostConfigStore.read();
        const requested = body.version === undefined ? state.document.activeVersion : Number(body.version);
        if (!Number.isInteger(requested)) throw new ApiError(400, "VERSION_INVALID", "version must be an integer");
        const config = resolveHostConfig(state.document, requested as number);
        if (!config) throw new ApiError(404, "HOST_VERSION_NOT_FOUND", "Host configuration version not found");
        const apiKey = state.secrets?.entries.find((entry) => entry.version === config.version)?.apiKey;
        const result = await testHostConnection(config, apiKey);
        await repository.appendAudit(audit(admin, { type: "host-config", id: `host_v${config.version}`, version: config.version }, "HOST_CONFIG_TEST", reason, traceId));
        return json(200, { data: { version: config.version, provider: config.provider, model: config.model, ...result }, traceId });
      }

      if (route.kind === "reviewers") {
        const reviewers = (await reviewerStore.list()).map(summarizeReviewer);
        const applications = await readReviewerApplications(options.playerUsersFile ?? resolve(DEFAULT_PLAYER_USERS_PATH));
        const assignments = await assignmentStore.list();
        return json(200, { data: { reviewers, applications, assignments }, traceId });
      }

      if (route.kind === "reviewer-invite") {
        const email = requiredText(body.email, "email", 200).toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError(400, "EMAIL_INVALID", "A valid reviewer email is required");
        if (await reviewerStore.findByEmail(email)) throw new ApiError(409, "REVIEWER_EXISTS", "A reviewer with this email already exists");
        const applicationId = typeof body.applicationId === "string" && body.applicationId ? body.applicationId : undefined;
        const applications = applicationId ? await readReviewerApplications(options.playerUsersFile ?? resolve(DEFAULT_PLAYER_USERS_PATH)) : [];
        const application = applicationId ? applications.find((entry) => entry.id === applicationId) : undefined;
        if (applicationId && !application) throw new ApiError(404, "APPLICATION_NOT_FOUND", "Reviewer application not found");
        const invitation = newInvitationCode();
        const expiresAt = new Date(clock().getTime() + REVIEWER_INVITATION_TTL_HOURS * 3_600_000).toISOString();
        const account = newReviewerAccount({
          email,
          displayName: typeof body.displayName === "string" && body.displayName.trim() ? body.displayName : application?.displayName ?? email.split("@")[0] ?? "审查员",
          ...(application ? { playerId: application.playerId, applicationId: application.id } : {}),
          invitedBy: admin.email,
          now,
          inviteExpiresAt: expiresAt,
          inviteTokenHash: invitation.hash,
          note: typeof body.note === "string" ? body.note.slice(0, 500) : "",
        });
        await reviewerStore.save(account);
        if (application) {
          await reviewerDecisionStore.append({ applicationId: application.id, reviewerId: account.id, status: "INVITED", at: now, note: reason });
        }
        await repository.appendAudit(audit(admin, { type: "reviewer", id: account.id, version: 1 }, "REVIEWER_INVITE", reason, traceId));
        return json(201, {
          data: {
            reviewer: summarizeReviewer(account),
            /** Returned exactly once; the administrator hands it to the reviewer out of band. */
            inviteCode: invitation.code,
            invitationExpiresAt: expiresAt,
          },
          traceId,
        });
      }

      if (route.kind === "application-reject") {
        const applications = await readReviewerApplications(options.playerUsersFile ?? resolve(DEFAULT_PLAYER_USERS_PATH));
        const application = applications.find((entry) => entry.id === route.id);
        if (!application) throw new ApiError(404, "APPLICATION_NOT_FOUND", "Reviewer application not found");
        await reviewerDecisionStore.append({ applicationId: application.id, reviewerId: "", status: "REJECTED", at: now, note: reason });
        await repository.appendAudit(audit(admin, { type: "reviewer", id: application.id, version: 1 }, "REVIEWER_APPLICATION_REJECT", reason, traceId));
        return json(200, { data: { ok: true, applicationId: application.id }, traceId });
      }

      if (route.kind === "reviewer-status") {
        const account = await reviewerStore.findById(route.id);
        if (!account) throw new ApiError(404, "REVIEWER_NOT_FOUND", "Reviewer not found");
        const target = body.status;
        if (target !== "AUTHORIZED" && target !== "PAUSED" && target !== "REVOKED") throw new ApiError(400, "STATUS_INVALID", "status must be AUTHORIZED, PAUSED or REVOKED");
        if (!canChangeReviewerStatus(account.status, target)) throw new ApiError(409, "REVIEWER_TRANSITION_INVALID", `Cannot change reviewer status from ${account.status} to ${target}`);
        if (target === "AUTHORIZED" && !account.activatedAt) throw new ApiError(409, "REVIEWER_NOT_ACTIVATED", "The invitation must be activated before authorization");
        const updated: ReviewerAccount = {
          ...account,
          status: target,
          note: typeof body.note === "string" && body.note.trim() ? body.note.slice(0, 500) : account.note,
          ...(target === "AUTHORIZED" ? { authorizedAt: now } : {}),
          ...(target === "PAUSED" ? { pausedAt: now } : {}),
          ...(target === "REVOKED" ? { revokedAt: now } : {}),
          ...(target === "PAUSED" || target === "REVOKED" ? { sessionEpoch: account.sessionEpoch + 1 } : {}),
        };
        await reviewerStore.save(updated);
        const revokedSessions = target === "PAUSED" || target === "REVOKED" ? revokeReviewer(updated.id) : 0;
        const action: AdminAuditAction = target === "AUTHORIZED" ? "REVIEWER_AUTHORIZE" : target === "PAUSED" ? "REVIEWER_PAUSE" : "REVIEWER_REVOKE";
        await repository.appendAudit(audit(admin, { type: "reviewer", id: updated.id, version: 1 }, action, reason, traceId));
        return json(200, { data: { reviewer: summarizeReviewer(updated), revokedSessions }, traceId });
      }

      if (route.kind === "reviewer-assign") {
        const reviewer = await reviewerStore.findById(route.id);
        if (!reviewer) throw new ApiError(404, "REVIEWER_NOT_FOUND", "Reviewer not found");
        if (reviewer.status !== "AUTHORIZED") throw new ApiError(409, "REVIEWER_NOT_AUTHORIZED", "Only an authorized reviewer can receive assignments");
        const document = await repository.getKnowledgeBase();
        const puzzle = puzzleFor(document, requiredText(body.puzzleId, "puzzleId", 100));
        requireState(puzzle, ["HUMAN_REVIEW"]);
        const record = document.records[puzzle.id];
        try {
          assertNotSelfReview({ authorReviewerId: record?.authorReviewerId, authorLabel: record?.authorLabel }, reviewer.id, reviewer.displayName);
        } catch (error) {
          const rule = error as { code: string; message: string };
          throw new ApiError(403, rule.code, rule.message);
        }
        const dueAt = typeof body.dueAt === "string" && body.dueAt ? body.dueAt : undefined;
        if (dueAt && !Number.isFinite(Date.parse(dueAt))) throw new ApiError(400, "DUE_AT_INVALID", "dueAt must be an ISO date");
        // Only one open assignment per puzzle: a new assignment supersedes the old one.
        for (const open of await assignmentStore.listForPuzzle(puzzle.id)) {
          if (open.status === "ASSIGNED") await assignmentStore.save({ ...open, status: "WITHDRAWN", note: `被 ${admin.email} 的新分稿取代` });
        }
        const assignment: ReviewAssignment = {
          id: `asg_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
          reviewerId: reviewer.id,
          puzzleId: puzzle.id,
          puzzleVersion: puzzle.version,
          contentHash: evidenceHash(puzzle),
          status: "ASSIGNED",
          assignedBy: admin.email,
          assignedAt: now,
          ...(dueAt ? { dueAt } : {}),
          ...(record?.authorReviewerId ? { authorReviewerId: record.authorReviewerId } : {}),
          ...(record?.authorLabel ? { authorLabel: record.authorLabel } : {}),
          transfers: [],
          note: typeof body.note === "string" ? body.note.slice(0, 500) : "",
          version: 1,
        };
        await assignmentStore.save(assignment);
        await repository.appendAudit(audit(admin, { type: "assignment", id: assignment.id, version: puzzle.version }, "REVIEWER_ASSIGN", reason, traceId));
        return json(201, { data: { assignment, reviewer: summarizeReviewer(reviewer) }, traceId });
      }

      if (route.kind === "assignment-transfer") {
        const assignment = await assignmentStore.findById(route.id);
        if (!assignment) throw new ApiError(404, "ASSIGNMENT_NOT_FOUND", "Assignment not found");
        if (assignment.status !== "ASSIGNED") throw new ApiError(409, "ASSIGNMENT_CLOSED", "Only open assignments can be transferred");
        const next = await reviewerStore.findById(requiredText(body.reviewerId, "reviewerId", 100));
        if (!next) throw new ApiError(404, "REVIEWER_NOT_FOUND", "Reviewer not found");
        if (next.status !== "AUTHORIZED") throw new ApiError(409, "REVIEWER_NOT_AUTHORIZED", "Only an authorized reviewer can receive assignments");
        if (next.id === assignment.reviewerId) throw new ApiError(409, "SAME_REVIEWER", "The assignment already belongs to this reviewer");
        try {
          assertNotSelfReview(assignment, next.id, next.displayName);
        } catch (error) {
          const rule = error as { code: string; message: string };
          throw new ApiError(403, rule.code, rule.message);
        }
        const transferred: ReviewAssignment = {
          ...assignment,
          reviewerId: next.id,
          transfers: [...assignment.transfers, { fromReviewerId: assignment.reviewerId, toReviewerId: next.id, at: now, by: admin.email }],
        };
        await assignmentStore.save(transferred);
        await repository.appendAudit(audit(admin, { type: "assignment", id: assignment.id, version: assignment.puzzleVersion }, "REVIEWER_TRANSFER", reason, traceId));
        return json(200, { data: { assignment: transferred }, traceId });
      }

      if (route.kind === "assignment-withdraw") {
        const assignment = await assignmentStore.findById(route.id);
        if (!assignment) throw new ApiError(404, "ASSIGNMENT_NOT_FOUND", "Assignment not found");
        if (assignment.status !== "ASSIGNED") throw new ApiError(409, "ASSIGNMENT_CLOSED", "Only open assignments can be withdrawn");
        const withdrawn: ReviewAssignment = { ...assignment, status: "WITHDRAWN", note: reason };
        await assignmentStore.save(withdrawn);
        await repository.appendAudit(audit(admin, { type: "assignment", id: assignment.id, version: assignment.puzzleVersion }, "REVIEWER_WITHDRAW", reason, traceId));
        return json(200, { data: { assignment: withdrawn }, traceId });
      }

      if (route.kind === "assist-config" && method === "GET") {
        const state = await assistConfigStore.read();
        return json(200, { data: { document: publicContentAssist(state.document, state.secrets), resolved: resolveContentAssistConfig(state.document) ?? null }, traceId });
      }

      if (route.kind === "assist-config" && method === "POST") {
        const provider = String(body.provider ?? "");
        if (provider !== "local-heuristic" && provider !== "openai-compatible") throw new ApiError(400, "PROVIDER_INVALID", "provider must be local-heuristic or openai-compatible");
        const checks = Array.isArray(body.checks) ? [...new Set(body.checks.filter((entry): entry is AssistCheckId => typeof entry === "string" && ASSIST_CHECK_IDS.includes(entry as AssistCheckId)))] : [];
        if (checks.length === 0) throw new ApiError(400, "CHECK_REQUIRED", "Select at least one assist check");
        const state = await assistConfigStore.read();
        const document = createContentAssistVersion(state.document, {
          label: requiredText(body.label, "label", 80),
          provider,
          model: requiredText(body.model, "model", 120),
          ...(typeof body.baseUrl === "string" && body.baseUrl.trim() ? { baseUrl: requiredText(body.baseUrl, "baseUrl", 300) } : {}),
          timeoutMs: Number(body.timeoutMs ?? 5_000),
          checks,
          allowSolution: body.allowSolution === true,
          allowRights: body.allowRights === true,
          allowTestCases: body.allowTestCases !== false,
          enabled: body.enabled !== false,
          createdAt: now,
          createdBy: admin.email,
          note: typeof body.note === "string" ? body.note.slice(0, 500) : "",
        });
        const created = document.versions.at(-1)!;
        const check = validateContentAssistDocument(document);
        if (!check.ok) throw new ApiError(400, "ASSIST_CONFIG_INVALID", "Content assist configuration is invalid", { issues: check.issues });
        const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
        const secrets: ContentAssistSecretsDocument | undefined = apiKey
          ? { schemaVersion: 1, entries: [...(state.secrets?.entries ?? []).filter((entry) => entry.version !== created.version), { version: created.version, apiKey }] }
          : state.secrets;
        await assistConfigStore.write(document, secrets);
        await repository.appendAudit(audit(admin, { type: "assist-config", id: `assist_v${created.version}`, version: created.version }, "ASSIST_CONFIG_CREATE", reason, traceId));
        return json(201, { data: { document: publicContentAssist(document, secrets), created }, traceId });
      }

      if (route.kind === "assist-config-activate" || route.kind === "assist-config-rollback") {
        const state = await assistConfigStore.read();
        const requested = route.kind === "assist-config-rollback" && body.version === undefined ? state.document.previousActiveVersion : Number(body.version);
        if (!Number.isInteger(requested) || (requested as number) < 1) throw new ApiError(400, "VERSION_INVALID", "version must identify a configured assist version");
        const target = resolveContentAssistConfig(state.document, requested as number);
        if (!target) throw new ApiError(404, "ASSIST_VERSION_NOT_FOUND", "Content assist configuration version not found");
        if (!target.enabled) throw new ApiError(409, "ASSIST_VERSION_DISABLED", "Cannot activate a disabled content assist version");
        const document = { ...state.document, previousActiveVersion: state.document.activeVersion, activeVersion: target.version };
        await assistConfigStore.write(document, state.secrets);
        await repository.appendAudit(audit(admin, { type: "assist-config", id: `assist_v${target.version}`, version: target.version }, route.kind === "assist-config-rollback" ? "ASSIST_CONFIG_ROLLBACK" : "ASSIST_CONFIG_ACTIVATE", reason, traceId));
        return json(200, { data: { document: publicContentAssist(document, state.secrets), activeVersion: target.version, previousActiveVersion: state.document.activeVersion }, traceId });
      }

      if (route.kind === "assist-config-test") {
        const state = await assistConfigStore.read();
        const requested = body.version === undefined ? state.document.activeVersion : Number(body.version);
        if (!Number.isInteger(requested)) throw new ApiError(400, "VERSION_INVALID", "version must be an integer");
        const config = resolveContentAssistConfig(state.document, requested as number);
        if (!config) throw new ApiError(404, "ASSIST_VERSION_NOT_FOUND", "Content assist configuration version not found");
        const apiKey = state.secrets?.entries.find((entry) => entry.version === config.version)?.apiKey;
        const result = await testAssistConnection(config, apiKey);
        await repository.appendAudit(audit(admin, { type: "assist-config", id: `assist_v${config.version}`, version: config.version }, "ASSIST_CONFIG_TEST", reason, traceId));
        return json(200, { data: { version: config.version, provider: config.provider, model: config.model, ...result }, traceId });
      }

      if (route.kind === "assist-runs") {
        const puzzleId = url.searchParams.get("puzzleId") ?? undefined;
        return json(200, { data: await assistRunStore.list(puzzleId), traceId });
      }

      if (route.kind === "puzzle-assist") {
        const document = await repository.getKnowledgeBase();
        const puzzle = puzzleFor(document, route.id);
        const configVersion = body.configVersion === undefined ? undefined : Number(body.configVersion);
        if (configVersion !== undefined && !Number.isInteger(configVersion)) throw new ApiError(400, "VERSION_INVALID", "configVersion must be an integer");
        const { run } = await runAssistForPuzzle({ puzzle, version: puzzle.version, ...(configVersion !== undefined ? { configVersion } : {}), actor: admin, traceId, allowRemote: true });
        return json(201, { data: run, traceId });
      }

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
            record.authorLabel = idea.authorLabel;
            if (idea.authorReviewerId) record.authorReviewerId = idea.authorReviewerId;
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
        const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
        const reviewerRoute = pathname.startsWith(REVIEWER_API_PREFIX) ? matchReviewerRoute(pathname) : undefined;
        const headers = error.status === 405
          ? { Allow: reviewerRoute ? allowedReviewerMethods(reviewerRoute) : allowedMethods(matchRoute(pathname) ?? { kind: "me" }) }
          : undefined;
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
    if (origin && (adminWebOrigins.has(origin) || reviewerWebOrigins.has(origin))) {
      result.headers.set("Access-Control-Allow-Origin", origin);
      result.headers.set("Vary", "Origin");
      result.headers.set("Access-Control-Allow-Headers", ADMIN_ALLOWED_HEADERS);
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
  const accountStore = new FileAdminAccountStore(config.adminAccountsFile);
  const hostConfigStore = new FileHostConfigStore(config.hostConfigPath, config.hostSecretsPath);
  const assistConfigStore = new FileContentAssistStore(config.assistConfigPath, config.assistSecretsPath);
  const reviewerStore = new FileReviewerStore(config.reviewerAccountsFile);
  const assignmentStore = new FileAssignmentStore(config.reviewerAssignmentsFile);
  const reviewerDecisionStore = new FileReviewerDecisionStore(config.reviewerDecisionsFile);
  const assistRunStore = new FileAssistRunStore(config.assistRunsFile);
  if ((await accountStore.count()) === 0 && config.admin) {
    // Seed a persistent owner from the deployment environment so password
    // reset and session revocation work for existing installations.
    await accountStore.importDeploymentAdmin(config.admin, new Date().toISOString());
  }
  const api = createAdminApi({
    admin: config.admin,
    setupToken: config.setupToken,
    sessionSecret: config.sessionSecret,
    actionConfirmation: config.actionConfirmation,
    webOrigins: config.webOrigins,
    reviewerWebOrigins: config.reviewerWebOrigins,
    playerUsersFile: config.playerUsersFile,
    repository,
    accountStore,
    hostConfigStore,
    assistConfigStore,
    reviewerStore,
    assignmentStore,
    reviewerDecisionStore,
    assistRunStore,
  });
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
