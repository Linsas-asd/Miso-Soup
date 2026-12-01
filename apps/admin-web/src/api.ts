import {
  DEFAULT_ADMIN_API_ORIGIN,
  type AdminAuditEntry,
  type AdminErrorBody,
  type AdminIdentity,
  type AdminUser,
} from "../../../packages/admin-contracts/src/index.ts";
import type { KnowledgeBaseDocument, PlaytestTranscriptItem, ReviewScores, TopicIdea } from "../../../packages/domain/src/knowledge.ts";
import type { StoredKnowledgeRecord } from "../../../services/admin-api/src/repository.ts";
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
  me: () => call<{ admin: AdminIdentity }>("/api/admin/me"),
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
};
