import {
  DEFAULT_ADMIN_API_ORIGIN,
  type AdminAuditEntry,
  type AdminErrorBody,
  type AdminIdentity,
  type AdminUser,
} from "../../../packages/admin-contracts/src/index.ts";
import type {
  AssistRun,
  ReviewAssignment,
  ReviewerApplication,
  ReviewerStatus,
  ReviewerSummary,
} from "../../../packages/reviewer-contracts/src/index.ts";
import type { KnowledgeBaseDocument, PlaytestTranscriptItem, ReviewScores, TopicIdea } from "../../../packages/domain/src/knowledge.ts";
import type { ContentAssistDocument, PublicContentAssist } from "../../../packages/domain/src/content-assist.ts";
import type { StoredKnowledgeRecord } from "../../../services/admin-api/src/repository.ts";
import type { AdminAccountSummary } from "../../../services/admin-api/src/admin-store.ts";
import type { HostConfigVersion, PublicHostConfig } from "../../../packages/domain/src/host-config.ts";
import type { PuzzlePackage } from "../../../packages/domain/src/types.ts";

const API_URL = (import.meta.env.VITE_ADMIN_API_URL || DEFAULT_ADMIN_API_ORIGIN).replace(/\/$/, "");
const TOKEN_KEY = "turtle-admin-session-token";

export class ApiError extends Error {
  constructor(readonly code: string, message: string, readonly traceId?: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = "ApiError";
  }
}

export function storedToken(): string | null {
  try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
}

export function storeToken(token: string): void {
  sessionStorage.setItem(TOKEN_KEY, token);
}

export function clearToken(): void {
  try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* Storage can be disabled by browser policy. */ }
}

async function call<T>(path: string, init?: RequestInit, authenticated = true): Promise<T> {
  const token = authenticated ? storedToken() : null;
  let response: Response;
  try {
    response = await fetch(`${API_URL}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...init?.headers,
      },
    });
  } catch {
    throw new ApiError("NETWORK_ERROR", `无法连接管理 API（${API_URL}），请检查服务、VPN 和 CORS 配置`);
  }
  const text = await response.text();
  let body: { data?: T; error?: AdminErrorBody["error"]; traceId?: string } = {};
  try { body = text ? JSON.parse(text) as typeof body : {}; }
  catch { throw new ApiError("RESPONSE_INVALID", "管理 API 返回了无法解析的响应", undefined); }
  if (!response.ok) {
    if (response.status === 401 && authenticated) {
      clearToken();
      window.dispatchEvent(new Event("admin:unauthorized"));
    }
    throw new ApiError(body.error?.code ?? "REQUEST_FAILED", body.error?.message ?? "管理请求失败", body.traceId, body.error?.details);
  }
  if (body.data === undefined) throw new ApiError("RESPONSE_INVALID", "管理 API 响应缺少数据", body.traceId);
  return body.data;
}

function post(path: string, body: unknown, confirmation?: string): Promise<unknown> {
  return call(path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: confirmation ? { "X-Admin-Confirmation": confirmation } : {},
  });
}

export type { KnowledgeBaseDocument, PlaytestTranscriptItem, ReviewScores, StoredKnowledgeRecord, TopicIdea };

export const adminApi = {
  login: (email: string, password: string) => call<{ token: string; expiresAt: string; admin: AdminIdentity }>("/api/admin/login", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  }, false),
  me: () => call<{ admin: AdminIdentity; epoch: number; role: "owner" | "operator"; account?: AdminAccountSummary }>("/api/admin/me"),
  logout: () => post("/api/admin/logout", {}),
  puzzles: () => call<PuzzlePackage[]>("/api/admin/puzzles"),
  puzzle: (id: string) => call<{ puzzle: PuzzlePackage; record: StoredKnowledgeRecord }>(`/api/admin/puzzles/${encodeURIComponent(id)}`),
  ideas: () => call<TopicIdea[]>("/api/admin/ideas"),
  audit: () => call<AdminAuditEntry[]>("/api/admin/audit?limit=100"),
  users: () => call<AdminUser[]>("/api/admin/users"),
  createDraft: (puzzle: unknown, reason: string, confirmation: string) => post("/api/admin/puzzles", { puzzle, reason }, confirmation),
  saveDraft: (id: string, puzzle: unknown, reason: string, confirmation: string) => call(`/api/admin/puzzles/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ puzzle, reason }), headers: { "X-Admin-Confirmation": confirmation } }),
  createIdea: (idea: unknown, reason: string, confirmation: string) => post("/api/admin/ideas", { idea, reason }, confirmation),
  decideIdea: (id: string, decision: "APPROVED" | "REJECTED", reason: string, confirmation: string) => post(`/api/admin/ideas/${encodeURIComponent(id)}/decision`, { decision, reason }, confirmation),
  transition: (id: string, action: "auto-check" | "human-review" | "playtest" | "approve" | "publish" | "deprecate" | "rollback", reason: string, confirmation: string, payload: Record<string, unknown> = {}) =>
    post(`/api/admin/puzzles/${encodeURIComponent(id)}/${action}`, { ...payload, reason }, confirmation),
  hostConfig: () => call<{ document: PublicHostConfig; resolved: HostConfigVersion | null }>("/api/admin/host-config"),
  createHostConfig: (input: Record<string, unknown>, reason: string, confirmation: string) => post("/api/admin/host-config", { ...input, reason }, confirmation),
  testHostConfig: (version: number, reason: string, confirmation: string) => post("/api/admin/host-config/test", { version, reason }, confirmation),
  activateHostConfig: (version: number, reason: string, confirmation: string) => post("/api/admin/host-config/activate", { version, reason }, confirmation),
  rollbackHostConfig: (reason: string, confirmation: string) => post("/api/admin/host-config/rollback", { reason }, confirmation),
  accounts: () => call<AdminAccountSummary[]>("/api/admin/accounts"),
  reviewers: () => call<{ reviewers: ReviewerSummary[]; applications: ReviewerApplication[]; assignments: ReviewAssignment[] }>("/api/admin/reviewers"),
  inviteReviewer: (input: Record<string, unknown>, reason: string, confirmation: string) => post("/api/admin/reviewers/invite", { ...input, reason }, confirmation),
  setReviewerStatus: (id: string, status: Exclude<ReviewerStatus, "INVITED">, note: string, reason: string, confirmation: string) =>
    post(`/api/admin/reviewers/${encodeURIComponent(id)}/status`, { status, note, reason }, confirmation),
  assignReviewer: (id: string, input: Record<string, unknown>, reason: string, confirmation: string) =>
    post(`/api/admin/reviewers/${encodeURIComponent(id)}/assign`, { ...input, reason }, confirmation),
  transferAssignment: (id: string, reviewerId: string, note: string, reason: string, confirmation: string) =>
    post(`/api/admin/assignments/${encodeURIComponent(id)}/transfer`, { reviewerId, note, reason }, confirmation),
  withdrawAssignment: (id: string, note: string, reason: string, confirmation: string) =>
    post(`/api/admin/assignments/${encodeURIComponent(id)}/withdraw`, { note, reason }, confirmation),
  rejectApplication: (id: string, reason: string, confirmation: string) =>
    post(`/api/admin/reviewer-applications/${encodeURIComponent(id)}/reject`, { reason }, confirmation),
  assistConfig: () => call<{ document: PublicContentAssist; resolved: ContentAssistDocument["versions"][number] | null }>("/api/admin/assist-config"),
  createAssistConfig: (input: Record<string, unknown>, reason: string, confirmation: string) => post("/api/admin/assist-config", { ...input, reason }, confirmation),
  testAssistConfig: (version: number, reason: string, confirmation: string) => post("/api/admin/assist-config/test", { version, reason }, confirmation),
  activateAssistConfig: (version: number, reason: string, confirmation: string) => post("/api/admin/assist-config/activate", { version, reason }, confirmation),
  rollbackAssistConfig: (reason: string, confirmation: string) => post("/api/admin/assist-config/rollback", { reason }, confirmation),
  assistRuns: (puzzleId: string) => call<AssistRun[]>(`/api/admin/assist-runs?puzzleId=${encodeURIComponent(puzzleId)}`),
  runAssist: (puzzleId: string, reason: string, confirmation: string, configVersion?: number) =>
    post(`/api/admin/puzzles/${encodeURIComponent(puzzleId)}/assist`, { ...(configVersion ? { configVersion } : {}), reason }, confirmation),
  changePassword: (currentPassword: string, newPassword: string, reason: string, confirmation: string) => post("/api/admin/password", { currentPassword, newPassword, reason }, confirmation),
  revokeSessions: (reason: string, confirmation: string) => post("/api/admin/sessions/revoke", { reason }, confirmation),
  revokeAccount: (id: string, reason: string, confirmation: string) => post(`/api/admin/accounts/${encodeURIComponent(id)}/revoke`, { reason }, confirmation),
  bootstrap: (email: string, password: string, displayName: string, setupToken: string) => call<{ token: string; expiresAt: string; admin: AdminIdentity }>("/api/admin/bootstrap", {
    method: "POST",
    body: JSON.stringify({ email, password, displayName }),
    headers: { "X-Admin-Setup-Token": setupToken },
  }, false),
};

export type { AdminAccountSummary, HostConfigVersion, PublicHostConfig, AssistRun, ReviewAssignment, ReviewerApplication, ReviewerStatus, ReviewerSummary, ContentAssistDocument, PublicContentAssist };
