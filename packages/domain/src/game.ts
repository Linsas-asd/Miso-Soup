import type { JudgeOutcome, PuzzlePackage } from "./types.ts";

export type GameModeId = "classic";
export type GameStatus = "LOBBY" | "READY_CHECK" | "PLAYING" | "ANSWER_REVIEW" | "REVEAL" | "REVIEW" | "CANCELLED";
export type PlayerStatus = "ACTIVE" | "DISCONNECTED" | "LEFT";
export type HostKind = "AI" | "HUMAN";
export type ActorRole = "PLAYER" | "HOST" | "SYSTEM" | "ADMIN";

export interface PlayerSeat {
  playerId: string;
  displayName: string;
  joinedAt: string;
  status: PlayerStatus;
  ready: boolean;
  hintPoints: number;
  consecutiveTimeouts: number;
}

export interface HostState {
  kind: HostKind;
  hostId?: string;
  connected: boolean;
}

/**
 * Which host path actually produced a verdict. Recorded per answer so operators
 * can tell a real model-assisted session from a local fallback.
 */
export interface HostExecution {
  path: "local" | "assisted" | "fallback";
  configVersion: number;
  provider: string;
  model: string;
  latencyMs: number;
  degradedReason?: string;
}

export interface PublicAnswer {
  questionId: string;
  playerId: string;
  question: string;
  outcome: JudgeOutcome | "PARTIAL";
  displayAnswer: "是" | "否" | "无法判断" | "不重要" | "请把问题拆开" | "请改成是非问题" | "是也不是" | "与此无关" | "不是";
  answeredAt: string;
  needsReview: boolean;
  formal: boolean;
  eyeIds?: string[];
  execution?: HostExecution;
}

export interface GameFlags {
  paused: boolean;
  reconnectGraceUntil?: string;
  hostHandoverRequired: boolean;
  aiDegraded: boolean;
  waitingForPlayers: boolean;
}

export interface VoteState {
  voteId: string;
  initiatorId: string;
  eligiblePlayerIds: string[];
  votes: Record<string, boolean>;
  startedAt: string;
}

export interface PendingQuestion {
  questionId: string;
  playerId: string;
  question: string;
  submittedAt: string;
}

export interface PendingFinalAnswer {
  playerId: string;
  answer: string;
  submittedAt: string;
}

export interface GameState {
  gameId: string;
  ownerId: string;
  puzzleId: string;
  puzzleVersion: number;
  mode: GameModeId;
  playMode: "SOLO" | "MULTIPLAYER";
  status: GameStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
  players: PlayerSeat[];
  host: HostState;
  /** Host configuration pinned at game creation; never re-read for a running session. */
  hostConfigVersion?: number;
  hostConfigProvider?: string;
  hostConfigModel?: string;
  currentPlayerId?: string;
  pendingQuestion?: PendingQuestion;
  pendingFinalAnswer?: PendingFinalAnswer;
  lastVoteStartedAt?: string;
  turnDeadlineAt?: string;
  turnSeconds: number;
  answers: PublicAnswer[];
  hintLevel: number;
  hitEyeIds: string[];
  vote?: VoteState;
  result?: "WIN" | "ABANDONED" | "CANCELLED";
  flags: GameFlags;
}

export interface PublicGameState {
  gameId: string;
  ownerId: string;
  puzzleId: string;
  puzzleVersion: number;
  mode: GameModeId;
  playMode: "SOLO" | "MULTIPLAYER";
  status: GameStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
  players: PlayerSeat[];
  host: { kind: HostKind; connected: boolean };
  hostConfigVersion?: number;
  currentPlayerId?: string;
  turnDeadlineAt?: string;
  answers: PublicAnswer[];
  revealedHints: { level: number; text: string }[];
  totalClues: number;
  nextHintCost: number;
  clueTexts: string[];
  clues: { id: string; text: string; category: "人物" | "地点" | "时间" | "物件" }[];
  clueProgress: { id: string; category: "人物" | "地点" | "时间" | "物件"; required: boolean; discovered: boolean }[];
  atmosphereStage: "FOG" | "GLIMMER" | "APPROACH" | "TRUTH";
  vote?: VoteState;
  result?: "WIN" | "ABANDONED" | "CANCELLED";
  flags: GameFlags;
}

export interface CommandBase {
  commandId: string;
  gameId: string;
  actorId: string;
  expectedVersion: number;
  createdAt: string;
}

export type GameCommand =
  | (CommandBase & { type: "JOIN_GAME"; displayName: string })
  | (CommandBase & { type: "READY"; ready: boolean })
  | (CommandBase & { type: "START_GAME" })
  | (CommandBase & { type: "SUBMIT_QUESTION"; question: string })
  | (CommandBase & { type: "ANSWER_QUESTION"; outcome: Exclude<JudgeOutcome, "REPHRASE">; evidenceFactIds: string[] })
  | (CommandBase & { type: "REQUEST_HINT" })
  | (CommandBase & { type: "SUBMIT_FINAL_ANSWER"; answer: string })
  | (CommandBase & { type: "SCORE_FINAL_ANSWER"; matchedEyeIds: string[]; contradictedFactIds: string[]; feedback: "WIN" | "CLOSE" | "INCOMPLETE" })
  | (CommandBase & { type: "START_VOTE" })
  | (CommandBase & { type: "CAST_VOTE"; agree: boolean })
  | (CommandBase & { type: "PASS_TURN" })
  | (CommandBase & { type: "LEAVE_GAME" })
  | (CommandBase & { type: "RECONNECT" })
  | (CommandBase & { type: "HANDOVER_HOST"; to: "AI" })
  | (CommandBase & { type: "REVEAL_SOLUTION" })
  | (CommandBase & { type: "COMPLETE_REVIEW" });

export interface CommandContext {
  role: ActorRole;
  now?: string;
}

export interface DomainEvent {
  eventId: string;
  gameId: string;
  sequence: number;
  version: number;
  type: string;
  actorId: string;
  occurredAt: string;
  payload: Record<string, unknown>;
}

export interface CommandResult {
  commandId: string;
  accepted: boolean;
  duplicate: boolean;
  state: PublicGameState;
  events: DomainEvent[];
  decision?: JudgeOutcome;
}

export interface CreateGameInput {
  gameId: string;
  ownerId: string;
  puzzle: PuzzlePackage;
  playMode: "SOLO" | "MULTIPLAYER";
  hostKind: HostKind;
  hostId?: string;
  hostPlayerId: string;
  hostDisplayName: string;
  now: string;
  turnSeconds?: number;
  hintPoints?: number;
  /** Host configuration pinned for the whole session. */
  hostConfig?: { version: number; provider: string; model: string };
}

export interface HostQuestionInput {
  gameId: string;
  questionId: string;
  question: string;
  puzzle: PuzzlePackage;
  previousAnswers: PublicAnswer[];
}

export interface HostAnswer {
  outcome: JudgeOutcome;
  confidence: number;
  evidenceFactIds: string[];
  policyId?: string;
  needsReview: boolean;
  reason?: string;
  execution?: HostExecution;
}

export interface FinalAnswerInput {
  gameId: string;
  answer: string;
  puzzle: PuzzlePackage;
  alreadyHitEyeIds: string[];
}

export interface FinalAnswerScore {
  passed: boolean;
  matchedEyeIds: string[];
  coverage: number;
  requiredCoverage: number;
  contradictedFactIds: string[];
  feedback: "WIN" | "CLOSE" | "INCOMPLETE";
}

export interface HostStrategy {
  readonly id: string;
  answerQuestion(input: HostQuestionInput): Promise<HostAnswer>;
  scoreFinalAnswer(input: FinalAnswerInput): Promise<FinalAnswerScore>;
}

export interface QuestionValidator {
  validate(question: string): { ok: true } | { ok: false; code: "OPEN_QUESTION" | "COMPOUND_QUESTION" | "EMPTY_QUESTION" | "TOO_LONG"; message: string };
}

export interface CommandRepository {
  get(commandId: string): Promise<StoredCommand | undefined>;
  put(commandId: string, result: StoredCommand): Promise<void>;
}

export interface StoredCommand {
  gameId: string;
  actorId: string;
  requestHash: string;
  result: CommandResult;
  state?: GameState;
}

export interface GameRepository {
  get(gameId: string): Promise<GameState | undefined>;
  put(state: GameState): Promise<void>;
}

export function publicState(state: GameState, puzzle: PuzzlePackage): PublicGameState {
  const totalWeight = puzzle.eyes.reduce((sum, eye) => sum + eye.weight, 0);
  const hitWeight = puzzle.eyes.filter((eye) => state.hitEyeIds.includes(eye.id)).reduce((sum, eye) => sum + eye.weight, 0);
  const progress = totalWeight === 0 ? 0 : hitWeight / totalWeight;
  return structuredClone({
    gameId: state.gameId,
    ownerId: state.ownerId,
    puzzleId: state.puzzleId,
    puzzleVersion: state.puzzleVersion,
    mode: state.mode,
    playMode: state.playMode,
    status: state.status,
    version: state.version,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    players: state.players,
    host: { kind: state.host.kind, connected: state.host.connected },
    ...(state.hostConfigVersion !== undefined ? { hostConfigVersion: state.hostConfigVersion } : {}),
    currentPlayerId: state.currentPlayerId,
    turnDeadlineAt: state.playMode === "MULTIPLAYER" ? state.turnDeadlineAt : undefined,
    answers: state.answers.map((answer) => answer.outcome === "PARTIAL" ? { ...answer, formal: false } : answer),
    revealedHints: puzzle.hints.slice(0, state.hintLevel).map((hint) => ({ level: hint.level, text: hint.text })),
    totalClues: puzzle.eyes.length,
    nextHintCost: puzzle.hints[state.hintLevel]?.cost ?? 0,
    clueTexts: puzzle.eyes.filter((eye) => state.hitEyeIds.includes(eye.id)).map((eye) => eye.clueText),
    clues: puzzle.eyes.filter((eye) => state.hitEyeIds.includes(eye.id)).map((eye) => {
      const types = new Set(eye.factIds.map((id) => puzzle.factGraph.nodes.find((node) => node.id === id)?.type));
      const category = types.has("PERSON") ? "人物" : types.has("PLACE") ? "地点" : types.has("OBJECT") ? "物件" : "时间";
      return { id: eye.id, text: eye.clueText, category };
    }),
    clueProgress: puzzle.eyes.map((eye) => {
      const types = new Set(eye.factIds.map((id) => puzzle.factGraph.nodes.find((node) => node.id === id)?.type));
      const category = types.has("PERSON") ? "人物" : types.has("PLACE") ? "地点" : types.has("OBJECT") ? "物件" : "时间";
      return { id: eye.id, category, required: eye.required, discovered: state.hitEyeIds.includes(eye.id) };
    }),
    atmosphereStage: progress >= 0.75 ? "TRUTH" as const : progress >= 0.5 ? "APPROACH" as const : progress >= 0.25 ? "GLIMMER" as const : "FOG" as const,
    vote: state.vote,
    result: state.result,
    flags: state.flags,
  });
}
