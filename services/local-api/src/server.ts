import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { DomainError } from "../../../packages/domain/src/errors.ts";
import { PolicyQuestionValidator } from "../../../packages/domain/src/host-strategy.ts";
import { publicPuzzle } from "../../../packages/domain/src/puzzle-schema.ts";
import { MemoryCommandRepository, MemoryGameRepository } from "../../../packages/domain/src/repositories.ts";
import { RuleKernel } from "../../../packages/domain/src/rule-kernel.ts";
import { publicState } from "../../../packages/domain/src/game.ts";
import type { CommandRepository, GameCommand, GameRepository, GameState, PublicGameState } from "../../../packages/domain/src/game.ts";
import type { PuzzlePackage } from "../../../packages/domain/src/types.ts";
import { builtInPuzzles } from "./builtin-puzzles.ts";
import { HostRouter, type HostConfigSnapshot, type HostConfigSource } from "./host-router.ts";
import type { PlayableCatalogSource } from "./published-catalog.ts";
import { resolveHostConfig } from "../../../packages/domain/src/host-config.ts";

const LOCAL_PLAYER_ID = "local_player";
const MAX_BODY_BYTES = 32 * 1024;
const allowedCommands = new Set(["SUBMIT_QUESTION", "REQUEST_HINT", "SUBMIT_FINAL_ANSWER", "REVEAL_SOLUTION", "COMPLETE_REVIEW"]);
const mimeTypes: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".wav": "audio/wav", ".ico": "image/x-icon", ".woff2": "font/woff2" };

export interface RevealPayload {
  title: string;
  surface: string;
  solution: string;
  result: "WIN" | "ABANDONED";
  keyEyes: { clueText: string; hit: boolean }[];
  answers: PublicGameState["answers"];
}

export interface LocalApiOptions {
  webOrigin?: string;
  isOriginAllowed?: (origin: string) => boolean;
  puzzles?: readonly PuzzlePackage[];
  catalog?: PlayableCatalogSource;
  hostConfigSource?: HostConfigSource;
  /** Test/demo only: use the deterministic substitute intent provider. */
  useStubProvider?: boolean;
  games?: GameRepository;
  commands?: CommandRepository;
  webRoot?: string;
  mode?: "local-demo" | "desktop-offline";
  storage?: {
    health(): Promise<{ ok: boolean; error?: string; hasBackup: boolean }>;
    recover(): Promise<void>;
    clear(): Promise<void>;
  };
}

export interface LocalApi {
  server: Server;
  games: GameRepository;
  close(): Promise<void>;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) throw new DomainError("CONTENT_TYPE_INVALID", "Content-Type must be application/json");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new DomainError("PAYLOAD_TOO_LARGE", "Request body exceeds 32 KB");
    chunks.push(buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!isRecord(value)) throw new Error("not an object");
    return value;
  } catch {
    throw new DomainError("JSON_INVALID", "Request body must be a valid JSON object");
  }
}

function commandFromBody(gameId: string, body: Record<string, unknown>): GameCommand {
  if (typeof body.type !== "string" || !allowedCommands.has(body.type)) throw new DomainError("COMMAND_NOT_ALLOWED", "This command is not available in single-player mode");
  if (typeof body.commandId !== "string" || body.commandId.length < 8 || body.commandId.length > 100) throw new DomainError("COMMAND_ID_INVALID", "commandId must contain 8–100 characters");
  if (!Number.isInteger(body.expectedVersion) || (body.expectedVersion as number) < 0) throw new DomainError("VERSION_INVALID", "expectedVersion must be a non-negative integer");
  if (typeof body.createdAt !== "string" || !Number.isFinite(Date.parse(body.createdAt))) throw new DomainError("TIMESTAMP_INVALID", "createdAt must be an ISO date string");
  const base = { commandId: body.commandId, gameId, actorId: LOCAL_PLAYER_ID, expectedVersion: body.expectedVersion as number, createdAt: body.createdAt, type: body.type };
  switch (body.type) {
    case "SUBMIT_QUESTION":
      if (typeof body.question !== "string" || !body.question.trim() || body.question.length > 200) throw new DomainError("QUESTION_INVALID", "Question must contain 1–200 characters");
      return { ...base, type: "SUBMIT_QUESTION", question: body.question.trim() };
    case "SUBMIT_FINAL_ANSWER":
      if (typeof body.answer !== "string" || !body.answer.trim() || body.answer.length > 3000) throw new DomainError("ANSWER_INVALID", "Answer must contain 1–3000 characters");
      return { ...base, type: "SUBMIT_FINAL_ANSWER", answer: body.answer.trim() };
    case "REQUEST_HINT":
    case "REVEAL_SOLUTION":
    case "COMPLETE_REVIEW":
      return base as GameCommand;
    default:
      throw new DomainError("COMMAND_NOT_ALLOWED", "Unsupported command");
  }
}

function publicReveal(state: GameState, puzzle: PuzzlePackage): RevealPayload {
  if (state.status !== "REVEAL" && state.status !== "REVIEW") throw new DomainError("NOT_REVEALED", "Solution is not available before reveal");
  return {
    title: puzzle.title,
    surface: puzzle.surface,
    solution: puzzle.solution,
    result: state.result === "WIN" ? "WIN" : "ABANDONED",
    keyEyes: puzzle.eyes.map((eye) => ({ clueText: eye.clueText, hit: state.hitEyeIds.includes(eye.id) })),
    answers: state.answers,
  };
}

async function serveFile(webRoot: string, pathname: string): Promise<Response> {
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { return new Response("Bad request", { status: 400 }); }
  const root = resolve(webRoot);
  let filePath = resolve(root, `.${decoded}`);
  if (!filePath.startsWith(`${root}${sep}`) && filePath !== root) return new Response("Forbidden", { status: 403 });
  try {
    if ((await stat(filePath)).isDirectory()) filePath = resolve(filePath, "index.html");
  } catch {
    if (!extname(decoded)) filePath = resolve(root, "index.html");
    else return new Response("Not found", { status: 404 });
  }
  try {
    const content = await readFile(filePath);
    return new Response(content, { headers: { "Content-Type": mimeTypes[extname(filePath)] ?? "application/octet-stream", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  } catch {
    return new Response("Not found", { status: 404 });
  }
}

export function createLocalApi(options: LocalApiOptions = {}): LocalApi {
  const fallbackPuzzles = structuredClone(options.puzzles ?? builtInPuzzles);
  let puzzles = fallbackPuzzles;
  let publicPuzzles = puzzles.map((puzzle) => publicPuzzle(puzzle));
  let puzzleMap = new Map(puzzles.map((puzzle) => [`${puzzle.id}:${puzzle.version}`, puzzle]));
  let catalogState: { status: string; message?: string; catalogVersion?: string; catalogHash?: string } = { status: options.catalog ? "unavailable" : "builtin" };
  let refreshQueue: Promise<void> = Promise.resolve();
  const games = options.games ?? new MemoryGameRepository();
  const commands = options.commands ?? new MemoryCommandRepository();
  const webOrigin = options.webOrigin ?? "http://127.0.0.1:5173";
  let hostConfigSnapshot: HostConfigSnapshot | undefined;
  let kernel = createKernel(puzzles);

  function createKernel(candidates: readonly PuzzlePackage[]): RuleKernel {
    const host = new HostRouter({ games, config: () => hostConfigSnapshot, ...(options.useStubProvider ? { useStubProvider: true } : {}) });
    return new RuleKernel(new Map(candidates.map((puzzle) => [`${puzzle.id}:${puzzle.version}`, puzzle])), host, games, commands, { questionValidator: new PolicyQuestionValidator() });
  }

  async function refreshHostConfig(): Promise<void> {
    if (!options.hostConfigSource) return;
    try { hostConfigSnapshot = await options.hostConfigSource.load(); }
    catch { hostConfigSnapshot = undefined; }
  }

  async function refreshCatalog(): Promise<void> {
    if (!options.catalog) return;
    const operation = refreshQueue.then(async () => {
      const loaded = await options.catalog?.load(fallbackPuzzles);
      if (!loaded) return;
      puzzles = loaded.puzzles;
      publicPuzzles = loaded.publicPuzzles;
      puzzleMap = new Map(puzzles.map((puzzle) => [`${puzzle.id}:${puzzle.version}`, puzzle]));
      kernel = createKernel(puzzles);
      catalogState = { status: loaded.status, ...(loaded.message ? { message: loaded.message } : {}), catalogVersion: loaded.catalog.catalogVersion, catalogHash: loaded.catalog.catalogHash };
    });
    refreshQueue = operation.catch(() => undefined);
    await operation;
  }

  const handler = async (request: IncomingMessage): Promise<Response> => {
    const traceId = randomUUID();
    try {
      const origin = request.headers.origin;
      if (origin && !(options.isOriginAllowed?.(origin) ?? origin === webOrigin)) throw new DomainError("ORIGIN_REJECTED", "Request origin is not allowed");
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
      if (!url.pathname.startsWith("/api/")) {
        if (!options.webRoot) throw new DomainError("NOT_FOUND", "Endpoint not found", { status: 404 });
        if (request.method !== "GET" && request.method !== "HEAD") throw new DomainError("METHOD_NOT_ALLOWED", "Method not allowed", { status: 405 });
        return serveFile(options.webRoot, url.pathname);
      }

      await refreshCatalog();
      await refreshHostConfig();
      if (request.method === "GET" && url.pathname === "/api/catalog-status") {
        const active = hostConfigSnapshot ? resolveHostConfig(hostConfigSnapshot.document) : undefined;
        return jsonResponse(200, {
          data: {
            ...catalogState,
            puzzleCount: publicPuzzles.length,
            host: active ? { version: active.version, provider: active.provider, model: active.model, capabilities: active.capabilities, enabled: active.enabled } : null,
          },
          traceId,
        });
      }
      if (request.method === "GET" && url.pathname === "/api/health") return jsonResponse(200, { data: { status: "ok", mode: options.mode ?? "local-demo", storage: await options.storage?.health() }, traceId });
      if (request.method === "POST" && url.pathname === "/api/storage/maintenance") {
        if (!options.storage) throw new DomainError("STORAGE_UNAVAILABLE", "当前模式不支持存档维护", { status: 404 });
        const body = await readJson(request);
        if (body.action === "recover") await options.storage.recover();
        else if (body.action === "clear" && body.confirm === "CLEAR_LOCAL_SAVE") await options.storage.clear();
        else throw new DomainError("MAINTENANCE_INVALID", "无效的存档维护操作");
        return jsonResponse(200, { data: { ok: true }, traceId });
      }
      if (request.method === "GET" && url.pathname === "/api/puzzles") return jsonResponse(200, { data: publicPuzzles, traceId });
      if (request.method === "POST" && url.pathname === "/api/games") {
        const body = await readJson(request);
        const publicPuzzle = publicPuzzles.find((candidate) => candidate.id === body.puzzleId && (body.puzzleVersion === undefined || candidate.version === body.puzzleVersion));
        if (!publicPuzzle) throw new DomainError("PUZZLE_NOT_PUBLISHED", "Puzzle or requested version is not published");
        const puzzle = puzzleMap.get(`${publicPuzzle.id}:${publicPuzzle.version}`);
        if (!puzzle) throw new DomainError("PUZZLE_VERSION_UNAVAILABLE", "Pinned puzzle version is unavailable");
        if (typeof body.displayName !== "string" || !body.displayName.trim() || body.displayName.length > 40) throw new DomainError("DISPLAY_NAME_INVALID", "Display name must contain 1–40 characters");
        const gameId = randomUUID();
        const active = hostConfigSnapshot ? resolveHostConfig(hostConfigSnapshot.document) : undefined;
        // Pin even a disabled version so the player can explain why the session
        // fell back to local rules instead of silently losing the configuration.
        const hostConfig = active ? { version: active.version, provider: active.provider, model: active.model } : undefined;
        const state = await kernel.createGame({ gameId, ownerId: LOCAL_PLAYER_ID, puzzle, playMode: "SOLO", hostKind: "AI", hostPlayerId: LOCAL_PLAYER_ID, hostDisplayName: body.displayName.trim(), now: new Date().toISOString(), ...(hostConfig ? { hostConfig } : {}) });
        return jsonResponse(201, { data: { state, puzzle: publicPuzzle }, traceId });
      }
      const match = /^\/api\/games\/([a-f0-9-]{36})(?:\/(commands|reveal))?$/.exec(url.pathname);
      if (!match || !match[1]) throw new DomainError("NOT_FOUND", "Endpoint not found", { status: 404 });
      const gameId = match[1];
      const action = match[2];
      const state = await games.get(gameId);
      if (!state) throw new DomainError("GAME_NOT_FOUND", "Game not found", { status: 404 });
      const puzzle = puzzleMap.get(`${state.puzzleId}:${state.puzzleVersion}`);
      if (!puzzle) throw new DomainError("PUZZLE_VERSION_UNAVAILABLE", "Pinned puzzle version is unavailable");

      if (request.method === "GET" && !action) return jsonResponse(200, { data: { state: publicState(state, puzzle) }, traceId });
      if (request.method === "GET" && action === "reveal") return jsonResponse(200, { data: publicReveal(state, puzzle), traceId });
      if (request.method === "POST" && action === "commands") {
        const command = commandFromBody(gameId, await readJson(request));
        const result = await kernel.execute(command, { role: "PLAYER" });
        return jsonResponse(200, { data: result, traceId });
      }
      throw new DomainError("METHOD_NOT_ALLOWED", "Method not allowed", { status: 405 });
    } catch (error) {
      const domain = error instanceof DomainError ? error : undefined;
      const status = domain ? domain.details.status === 404 ? 404 : domain.details.status === 405 ? 405 : domain?.code === "VERSION_CONFLICT" ? 409 : domain?.code === "PAYLOAD_TOO_LARGE" ? 413 : 400 : 500;
      if (!domain) console.error(JSON.stringify({ traceId, error: error instanceof Error ? error.message : String(error) }));
      return jsonResponse(status, { error: { code: domain?.code ?? "INTERNAL_ERROR", message: domain?.message ?? "Internal server error", ...(domain ? { details: domain.details } : {}) }, traceId });
    }
  };

  const server = createServer(async (request, response) => {
    try {
      const result = await handler(request);
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(Buffer.from(await result.arrayBuffer()));
    } catch (error) {
      console.error(error);
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } }));
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return { server, games, close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? 3001);
  const api = createLocalApi({ webOrigin: process.env.WEB_ORIGIN ?? "http://127.0.0.1:5173", webRoot: process.env.WEB_ROOT });
  api.server.listen(port, "127.0.0.1", () => console.log(`Turtle Soup local API: http://127.0.0.1:${port}`));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void api.close().then(() => process.exit(0)));
}
