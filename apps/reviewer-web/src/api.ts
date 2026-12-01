import type { AssistRun, ReviewAssignment, ReviewerAssignmentView, ReviewerStatus } from "../../../packages/reviewer-contracts/src/index.ts";
import type { ReviewScores, TopicIdea } from "../../../packages/domain/src/knowledge.ts";
import type { PuzzleStatus } from "../../../packages/domain/src/types.ts";
import { DEFAULT_ADMIN_API_ORIGIN } from "../../../packages/admin-contracts/src/index.ts";

const API_URL = (import.meta.env.VITE_REVIEWER_API_URL || DEFAULT_ADMIN_API_ORIGIN).replace(/\/$/, "");
const TOKEN_KEY = "mitang-reviewer-session";

export class ReviewerApiError extends Error {
  constructor(readonly code: string, message: string, readonly traceId?: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = "ReviewerApiError";
  }
}

export function storedToken(): string | null {
  try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
}
export function storeToken(token: string): void {
  sessionStorage.setItem(TOKEN_KEY, token);
}
export function clearToken(): void {
  try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* Storage can be disabled by policy. */ }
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
    throw new ReviewerApiError("NETWORK_ERROR", `无法连接审查服务（${API_URL}），请检查服务与网络`);
  }
  const text = await response.text();
  let body: { data?: T; error?: { code: string; message: string; details?: Record<string, unknown> }; traceId?: string } = {};
  try { body = text ? JSON.parse(text) as typeof body : {}; }
  catch { throw new ReviewerApiError("RESPONSE_INVALID", "审查服务返回了无法解析的响应"); }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      if (response.status === 401) { clearToken(); window.dispatchEvent(new Event("reviewer:unauthorized")); }
    }
    throw new ReviewerApiError(body.error?.code ?? "REQUEST_FAILED", body.error?.message ?? "审查请求失败", body.traceId, body.error?.details);
  }
  if (body.data === undefined) throw new ReviewerApiError("RESPONSE_INVALID", "审查响应缺少数据", body.traceId);
  return body.data;
}

function post(path: string, body: unknown): Promise<unknown> {
  return call(path, { method: "POST", body: JSON.stringify(body) });
}

export interface AssignmentListItem {
  assignment: ReviewAssignment;
  stale: boolean;
  staleReason?: string;
  title: string;
  puzzleStatus: PuzzleStatus | null;
}

export const reviewerApi = {
  activate: (email: string, inviteCode: string, password: string) => call<{ activated: boolean; status: ReviewerStatus; message: string }>("/api/review/activate", { method: "POST", body: JSON.stringify({ email, inviteCode, password }) }, false),
  login: (email: string, password: string) => call<{ token: string; expiresAt: string; status: ReviewerStatus; reviewer: { id: string; email: string; displayName: string } }>("/api/review/login", { method: "POST", body: JSON.stringify({ email, password }) }, false),
  me: () => call<{ reviewer: { id: string; email: string; displayName: string }; status: ReviewerStatus; permissions: string[]; assignments: { total: number; open: number } }>("/api/review/me"),
  logout: () => post("/api/review/logout", {}),
  assignments: () => call<AssignmentListItem[]>("/api/review/assignments"),
  assignment: (id: string) => call<ReviewerAssignmentView>(`/api/review/assignments/${encodeURIComponent(id)}`),
  assistRuns: (id: string) => call<AssistRun[]>(`/api/review/assignments/${encodeURIComponent(id)}/assist`),
  runAssist: (id: string) => post(`/api/review/assignments/${encodeURIComponent(id)}/assist`, {}),
  decide: (id: string, input: { decision: "PASS" | "REVISE" | "REJECT"; scores: ReviewScores; compliancePassed: boolean; opinion: string }) =>
    post(`/api/review/assignments/${encodeURIComponent(id)}/decision`, input),
  ideas: () => call<TopicIdea[]>("/api/review/ideas"),
  createIdea: (idea: Record<string, unknown>) => post("/api/review/ideas", { idea }),
};

export type { AssistRun, ReviewAssignment, ReviewerAssignmentView, ReviewerStatus, ReviewScores, TopicIdea };
