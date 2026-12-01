import type { PublicPuzzle } from "../../../packages/domain/src/types.ts";

export interface PlayerProfile { id: string; email: string; nickname: string; verified: boolean; }
export interface OnlinePuzzle { id: string; version: number; title: string; surface: string; metadata: PublicPuzzle["metadata"]; }
export interface ReviewerApplicationView {
  application: { id: string; status: "APPLIED" | "INVITED" | "REJECTED"; statement: string; availability: string; createdAt: string; updatedAt: string } | null;
  decision: { status: "INVITED" | "REJECTED"; at: string; note: string } | null;
  invitationExpiresAt?: string;
  note?: string;
}

const base = import.meta.env.VITE_PLAYER_API_URL || "http://127.0.0.1:4100";

export class OnlineError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 0) { super(message); }
}

async function request<T>(path: string, method = "GET", body?: unknown, token?: string | null, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${base}${path}`, { method, signal, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new OnlineError("NETWORK_UNAVAILABLE", "在线服务暂不可用，离线游戏不受影响");
  }
  const payload = await response.json() as { data?: T; error?: { code: string; message: string } };
  if (!response.ok || payload.data === undefined) throw new OnlineError(payload.error?.code ?? "ONLINE_ERROR", payload.error?.message ?? "在线请求失败", response.status);
  return payload.data;
}

export class PlayerOnlineClient {
  private readonly token: string | null;
  constructor(token: string | null) { this.token = token; }
  async status(): Promise<{ ok: boolean }> { return request("/api/health", "GET", undefined, this.token, AbortSignal.timeout(2500)); }
  async register(email: string, nickname: string, password: string): Promise<{ message: string }> { return request("/api/auth/register", "POST", { email, nickname: nickname.trim(), password }); }
  async verify(token: string): Promise<{ verified: boolean }> { return request("/api/auth/verify", "POST", { token }); }
  async login(email: string, password: string): Promise<{ token: string; user: PlayerProfile }> {
    const result = await request<{ token: string; audience: string }>("/api/auth/login", "POST", { email, password });
    const profile = await request<{ user: PlayerProfile }>("/api/me", "GET", undefined, result.token);
    return { token: result.token, user: profile.user };
  }
  async logout(): Promise<void> { await request("/api/auth/logout", "POST", {}, this.token); }
  async me(): Promise<{ user: PlayerProfile }> { return request("/api/me", "GET", undefined, this.token); }
  async resetRequest(email: string): Promise<{ message: string }> { return request("/api/password/reset/request", "POST", { email }); }
  async reset(token: string, password: string): Promise<{ reset: boolean }> { return request("/api/password/reset", "POST", { token, newPassword: password }); }
  async changePassword(currentPassword: string, newPassword: string): Promise<void> { await request("/api/password/change", "POST", { currentPassword, newPassword }, this.token); }
  async notes(puzzleId: string, content: string): Promise<void> { await request("/api/notes", "PUT", { puzzleId, content }, this.token); }
  async publishedPuzzles(): Promise<OnlinePuzzle[]> { return request("/api/published-puzzles"); }
  async stats(): Promise<Record<string, unknown>> { return request("/api/stats", "GET", undefined, this.token); }
  async reviewerApplication(): Promise<ReviewerApplicationView> { return request("/api/reviewer/application", "GET", undefined, this.token); }
  async applyReviewer(statement: string, availability: string): Promise<{ application: ReviewerApplicationView["application"] }> {
    return request("/api/reviewer/application", "POST", { statement, availability }, this.token);
  }
}

export function extractVerificationToken(value: string): string {
  const trimmed = value.trim();
  try { const url = new URL(trimmed); return url.searchParams.get("token") ?? trimmed; } catch { return trimmed; }
}
