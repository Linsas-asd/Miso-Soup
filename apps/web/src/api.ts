import type { PublicGameState } from "../../../packages/domain/src/game.ts";
import type { PublicPuzzle } from "../../../packages/domain/src/types.ts";

export interface RevealPayload {
  title: string;
  surface: string;
  solution: string;
  result: "WIN" | "ABANDONED";
  keyEyes: { clueText: string; hit: boolean }[];
  answers: PublicGameState["answers"];
}

export class ApiError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      headers: { "Content-Type": "application/json", ...init?.headers },
    });
  } catch {
    throw new ApiError("LOCAL_API_UNAVAILABLE", "本地游戏服务暂不可用，请重新打开程序；离线存档未被删除");
  }
  let body: { data?: T; error?: { code: string; message: string }; traceId?: string };
  try { body = await response.json() as typeof body; }
  catch { throw new ApiError("LOCAL_API_INVALID_RESPONSE", "本地游戏服务返回异常，请重新打开程序"); }
  if (!response.ok || !body.data) throw new ApiError(body.error?.code ?? "REQUEST_FAILED", body.error?.message ?? "请求失败，请稍后重试");
  return body.data;
}

export interface StorageHealth { ok: boolean; error?: string; hasBackup: boolean; }
export interface CatalogStatus { status: string; message?: string; puzzleCount: number; catalogVersion?: string; catalogHash?: string; }

export const api = {
  puzzles: () => call<PublicPuzzle[]>("/api/puzzles"),
  catalogStatus: () => call<CatalogStatus>("/api/catalog-status"),
  health: () => call<{ status: string; mode: string; storage?: StorageHealth }>("/api/health"),
  maintainStorage: (action: "recover" | "clear") => call<{ ok: boolean }>("/api/storage/maintenance", { method: "POST", body: JSON.stringify({ action, ...(action === "clear" ? { confirm: "CLEAR_LOCAL_SAVE" } : {}) }) }),
  createGame: (puzzleId: string, displayName: string, puzzleVersion?: number) => call<{ state: PublicGameState; puzzle: PublicPuzzle }>("/api/games", { method: "POST", body: JSON.stringify({ puzzleId, displayName, ...(puzzleVersion !== undefined ? { puzzleVersion } : {}) }) }),
  state: (gameId: string) => call<{ state: PublicGameState }>(`/api/games/${gameId}`),
  reveal: (gameId: string) => call<RevealPayload>(`/api/games/${gameId}/reveal`),
  command: (gameId: string, command: Record<string, unknown>) => call<{ state: PublicGameState; duplicate: boolean; decision?: string }>(`/api/games/${gameId}/commands`, { method: "POST", body: JSON.stringify(command) }),
};
