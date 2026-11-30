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
  const response = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  const body = await response.json() as { data?: T; error?: { code: string; message: string }; traceId?: string };
  if (!response.ok || !body.data) throw new ApiError(body.error?.code ?? "REQUEST_FAILED", body.error?.message ?? "请求失败，请稍后重试");
  return body.data;
}

export const api = {
  puzzles: () => call<PublicPuzzle[]>("/api/puzzles"),
  createGame: (puzzleId: string, displayName: string) => call<{ state: PublicGameState; puzzle: PublicPuzzle }>("/api/games", { method: "POST", body: JSON.stringify({ puzzleId, displayName }) }),
  state: (gameId: string) => call<{ state: PublicGameState }>(`/api/games/${gameId}`),
  reveal: (gameId: string) => call<RevealPayload>(`/api/games/${gameId}/reveal`),
  command: (gameId: string, command: Record<string, unknown>) => call<{ state: PublicGameState; duplicate: boolean; decision?: string }>(`/api/games/${gameId}/commands`, { method: "POST", body: JSON.stringify(command) }),
};
