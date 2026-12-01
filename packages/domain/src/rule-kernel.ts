import { createHash, randomUUID } from "node:crypto";
import { DomainError } from "./errors.ts";
import { FactGraphIndex } from "./fact-graph.ts";
import { normalizeQuestion, validatePuzzle } from "./puzzle-schema.ts";
import { publicState } from "./game.ts";
import type { CommandContext, CommandRepository, CommandResult, CreateGameInput, DomainEvent, FinalAnswerScore, GameCommand, GameRepository, GameState, HostAnswer, HostStrategy, PublicGameState, QuestionValidator } from "./game.ts";
import type { JudgeOutcome, PuzzlePackage } from "./types.ts";

const transitions: Record<GameState["status"], readonly GameState["status"][]> = {
  LOBBY: ["READY_CHECK", "PLAYING", "CANCELLED"],
  READY_CHECK: ["PLAYING", "LOBBY", "CANCELLED"],
  PLAYING: ["ANSWER_REVIEW", "REVEAL", "CANCELLED"],
  ANSWER_REVIEW: ["PLAYING", "REVEAL", "CANCELLED"],
  REVEAL: ["REVIEW", "CANCELLED"],
  REVIEW: ["CANCELLED"],
  CANCELLED: [],
};

const displayAnswers: Record<JudgeOutcome, PublicGameState["answers"][number]["displayAnswer"]> = {
  YES: "是",
  NO: "否",
  UNDETERMINED: "无法判断",
  IRRELEVANT: "不重要",
  REPHRASE: "请把问题拆开",
};

export interface RuleKernelOptions {
  questionValidator?: QuestionValidator;
  voteCooldownSeconds?: number;
  reconnectGraceSeconds?: number;
}

export class RuleKernel {
  private readonly puzzles: ReadonlyMap<string, PuzzlePackage>;
  private readonly host: HostStrategy;
  private readonly games: GameRepository;
  private readonly commands: CommandRepository;
  private readonly queues = new Map<string, Promise<void>>();
  private readonly validator: QuestionValidator;
  private readonly voteCooldownSeconds: number;
  private readonly reconnectGraceSeconds: number;

  constructor(
    puzzles: ReadonlyMap<string, PuzzlePackage>,
    host: HostStrategy,
    games: GameRepository,
    commands: CommandRepository,
    options: RuleKernelOptions = {},
  ) {
    this.puzzles = puzzles;
    this.host = host;
    this.games = games;
    this.commands = commands;
    this.validator = options.questionValidator ?? { validate: (question) => question.trim() ? { ok: true } : { ok: false, code: "EMPTY_QUESTION", message: "问题不能为空" } };
    this.voteCooldownSeconds = options.voteCooldownSeconds ?? 300;
    this.reconnectGraceSeconds = options.reconnectGraceSeconds ?? 90;
  }

  async createGame(input: CreateGameInput): Promise<PublicGameState> {
    const puzzle = this.puzzles.get(`${input.puzzle.id}:${input.puzzle.version}`);
    if (!puzzle || puzzle.version !== input.puzzle.version) throw new DomainError("PUZZLE_NOT_FOUND", "Puzzle version not found");
    const validation = validatePuzzle(puzzle, { profile: "publish" });
    if (!validation.ok) throw new DomainError("PUZZLE_NOT_PUBLISHABLE", "Puzzle failed publication validation", { issues: validation.issues });
    if (input.playMode === "SOLO" && input.hostKind !== "AI") throw new DomainError("SOLO_REQUIRES_AI", "Solo mode requires an AI host");
    const players = input.playMode === "SOLO" || input.hostKind === "AI" || input.hostPlayerId !== input.ownerId
      ? [{ playerId: input.hostPlayerId, displayName: input.hostDisplayName, joinedAt: input.now, status: "ACTIVE" as const, ready: input.playMode === "SOLO", hintPoints: 3, consecutiveTimeouts: 0 }]
      : [];
    const state: GameState = {
      gameId: input.gameId,
      ownerId: input.ownerId,
      puzzleId: puzzle.id,
      puzzleVersion: puzzle.version,
      mode: "classic",
      playMode: input.playMode,
      status: input.playMode === "SOLO" ? "PLAYING" : "LOBBY",
      version: 0,
      createdAt: input.now,
      updatedAt: input.now,
      players,
      host: { kind: input.hostKind, ...(input.hostKind === "HUMAN" ? { hostId: input.ownerId } : {}), connected: true },
      ...(input.hostConfig ? {
        hostConfigVersion: input.hostConfig.version,
        hostConfigProvider: input.hostConfig.provider,
        hostConfigModel: input.hostConfig.model,
      } : {}),
      ...(input.playMode === "SOLO" ? { currentPlayerId: input.hostPlayerId } : {}),
      turnSeconds: input.turnSeconds ?? 60,
      answers: [],
      hintLevel: 0,
      hitEyeIds: [],
      flags: { paused: false, hostHandoverRequired: false, aiDegraded: false, waitingForPlayers: false },
    };
    await this.games.put(state);
    return publicState(state, puzzle);
  }

  async execute(command: GameCommand, context: CommandContext): Promise<CommandResult> {
    this.validateEnvelope(command);
    const previous = this.queues.get(command.gameId) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => current);
    this.queues.set(command.gameId, tail);
    await previous;
    try {
      return await this.executeSerialized(command, context);
    } finally {
      release?.();
      if (this.queues.get(command.gameId) === tail) this.queues.delete(command.gameId);
    }
  }

  private validateEnvelope(command: GameCommand): void {
    if (!command.commandId || !command.gameId || !command.actorId || !Number.isInteger(command.expectedVersion) || command.expectedVersion < 0 || !Number.isFinite(Date.parse(command.createdAt))) {
      throw new DomainError("COMMAND_ENVELOPE_INVALID", "Invalid command envelope");
    }
  }

  private async executeSerialized(command: GameCommand, context: CommandContext): Promise<CommandResult> {
    const requestHash = createHash("sha256").update(JSON.stringify(command)).digest("hex");
    const stored = await this.commands.get(command.commandId);
    if (stored) {
      if (stored.gameId !== command.gameId || stored.actorId !== command.actorId || stored.requestHash !== requestHash) throw new DomainError("IDEMPOTENCY_CONFLICT", "commandId was reused with different content");
      await this.games.get(command.gameId);
      return { ...stored.result, duplicate: true };
    }
    const existing = await this.games.get(command.gameId);
    if (!existing) throw new DomainError("GAME_NOT_FOUND", "Game not found");
    if (existing.version !== command.expectedVersion) throw new DomainError("VERSION_CONFLICT", "Stale command", { expected: command.expectedVersion, actual: existing.version });
    const puzzle = this.puzzles.get(`${existing.puzzleId}:${existing.puzzleVersion}`);
    if (!puzzle || puzzle.version !== existing.puzzleVersion) throw new DomainError("PUZZLE_VERSION_UNAVAILABLE", "Pinned puzzle version is unavailable");
    const state = structuredClone(existing);
    if (state.status === "CANCELLED") throw new DomainError("GAME_CLOSED", "Game is closed");
    const pausedExceptions = new Set<GameCommand["type"]>(["RECONNECT", "HANDOVER_HOST", "LEAVE_GAME", "REVEAL_SOLUTION"]);
    if (state.flags.paused && !pausedExceptions.has(command.type)) throw new DomainError("GAME_PAUSED", "Game is paused");
    const events: DomainEvent[] = [];
    const now = context.now ?? command.createdAt;
    let decision: JudgeOutcome | undefined;

    const emit = (type: string, payload: Record<string, unknown> = {}): void => {
      events.push({ eventId: randomUUID(), gameId: state.gameId, sequence: state.version, version: state.version, type, actorId: command.actorId, occurredAt: now, payload });
    };
    const mutate = (): void => { state.version += 1; state.updatedAt = now; };
    const transition = (next: GameState["status"]): void => {
      if (!transitions[state.status].includes(next)) throw new DomainError("INVALID_STATE_TRANSITION", `Cannot transition from ${state.status} to ${next}`);
      state.status = next;
    };
    const activePlayers = (): GameState["players"] => state.players.filter((player) => player.status === "ACTIVE");
    const requirePlayer = (): GameState["players"][number] => {
      const player = activePlayers().find((candidate) => candidate.playerId === command.actorId);
      if (!player) throw new DomainError("NOT_ACTIVE_PLAYER", "Actor is not an active player");
      return player;
    };
    const requireTurn = (): void => {
      if (state.currentPlayerId !== command.actorId) throw new DomainError("NOT_YOUR_TURN", "It is not the actor's turn");
    };
    const requireHumanHost = (): void => {
      if (state.host.kind !== "HUMAN" || state.host.hostId !== command.actorId) throw new DomainError("NOT_HOST", "Actor is not the human host");
    };
    const addEyes = (eyeIds: readonly string[]): void => {
      const valid = new Set(puzzle.eyes.map((eye) => eye.id));
      for (const id of eyeIds) if (valid.has(id) && !state.hitEyeIds.includes(id)) state.hitEyeIds.push(id);
    };
    const nextTurn = (): void => {
      const active = activePlayers();
      if (active.length === 0) { state.currentPlayerId = undefined; return; }
      const index = active.findIndex((player) => player.playerId === state.currentPlayerId);
      const next = active[(index + 1) % active.length];
      state.currentPlayerId = next?.playerId;
      if (state.playMode === "MULTIPLAYER") state.turnDeadlineAt = new Date(Date.parse(now) + state.turnSeconds * 1000).toISOString();
    };
    const finish = (result: "WIN" | "ABANDONED"): void => {
      state.result = result;
      state.currentPlayerId = undefined;
      state.pendingQuestion = undefined;
      state.pendingFinalAnswer = undefined;
      state.vote = undefined;
      transition("REVEAL");
    };
    const verifyEvidence = (ids: string[]): void => {
      const graph = new FactGraphIndex(puzzle.factGraph);
      for (const id of ids) graph.get(id);
    };

    switch (command.type) {
      case "JOIN_GAME": {
        if (context.role !== "PLAYER") throw new DomainError("ROLE_REQUIRED", "Player role required");
        if (state.status !== "LOBBY") throw new DomainError("JOIN_NOT_ALLOWED", "Game already started");
        if (state.players.some((player) => player.playerId === command.actorId)) throw new DomainError("ALREADY_JOINED", "Player already joined");
        if (state.players.length >= puzzle.metadata.playerCount.max) throw new DomainError("ROOM_FULL", "Room is full");
        if (!command.displayName.trim()) throw new DomainError("DISPLAY_NAME_REQUIRED", "Display name is required");
        state.players.push({ playerId: command.actorId, displayName: command.displayName.trim().slice(0, 40), joinedAt: now, status: "ACTIVE", ready: false, hintPoints: 3, consecutiveTimeouts: 0 });
        mutate(); emit("PLAYER_JOINED", { playerId: command.actorId });
        break;
      }
      case "READY": {
        requirePlayer();
        if (state.status !== "LOBBY" && state.status !== "READY_CHECK") throw new DomainError("READY_NOT_ALLOWED", "Cannot ready in current state");
        const player = requirePlayer();
        player.ready = command.ready;
        mutate(); emit(command.ready ? "PLAYER_READY" : "PLAYER_UNREADY", { playerId: player.playerId });
        break;
      }
      case "START_GAME": {
        if (command.actorId !== state.ownerId) throw new DomainError("OWNER_REQUIRED", "Only the owner can start");
        if (state.playMode === "SOLO") throw new DomainError("ALREADY_STARTED", "Solo game is already running");
        if (state.status !== "LOBBY") throw new DomainError("START_NOT_ALLOWED", "Game already started");
        const players = activePlayers();
        if (players.length < puzzle.metadata.playerCount.min) throw new DomainError("INSUFFICIENT_PLAYERS", "Not enough players", { minimum: puzzle.metadata.playerCount.min, actual: players.length });
        if (!players.every((player) => player.ready)) throw new DomainError("PLAYERS_NOT_READY", "All players must be ready");
        if (!state.host.connected) throw new DomainError("HOST_NOT_CONNECTED", "Host is not connected");
        transition("READY_CHECK");
        transition("PLAYING");
        state.currentPlayerId = players[0]?.playerId;
        if (state.playMode === "MULTIPLAYER") state.turnDeadlineAt = new Date(Date.parse(now) + state.turnSeconds * 1000).toISOString();
        mutate(); emit("GAME_STARTED", { playerCount: players.length });
        break;
      }
      case "SUBMIT_QUESTION": {
        requirePlayer(); requireTurn();
        if (state.status !== "PLAYING" || state.pendingQuestion || state.vote) throw new DomainError("QUESTION_NOT_ALLOWED", "Question not allowed now");
        const validation = this.validator.validate(command.question);
        if (!validation.ok) throw new DomainError("QUESTION_REJECTED", validation.message, { code: validation.code });
        if (state.host.kind === "HUMAN") {
          state.pendingQuestion = { questionId: randomUUID(), playerId: command.actorId, question: command.question.trim(), submittedAt: now };
          transition("ANSWER_REVIEW");
          mutate(); emit("QUESTION_SUBMITTED", { playerId: command.actorId });
        } else {
          const answer = await this.host.answerQuestion({ gameId: state.gameId, questionId: randomUUID(), question: command.question, puzzle, previousAnswers: state.answers });
          this.applyQuestionAnswer(state, puzzle, command.actorId, command.question.trim(), answer, now, emit);
          decision = answer.outcome;
          mutate(); emit("QUESTION_ANSWERED", { playerId: command.actorId, outcome: answer.outcome, needsReview: answer.needsReview });
          if (answer.outcome !== "REPHRASE") nextTurn();
        }
        break;
      }
      case "ANSWER_QUESTION": {
        requireHumanHost();
        if (state.status !== "ANSWER_REVIEW" || !state.pendingQuestion) throw new DomainError("NO_PENDING_QUESTION", "No question is awaiting a host answer");
        const pending = state.pendingQuestion;
        verifyEvidence(command.evidenceFactIds);
        const policy = puzzle.questionPolicies.find((candidate) => candidate.expectedAnswer === command.outcome && command.evidenceFactIds.every((id) => candidate.evidenceFactIds.includes(id)));
        const eyeIds = policy?.eyeIds ?? puzzle.eyes.filter((eye) => eye.factIds.some((id) => command.evidenceFactIds.includes(id))).map((eye) => eye.id);
        const answer: HostAnswer = { outcome: command.outcome, confidence: 1, evidenceFactIds: command.evidenceFactIds, ...(policy ? { policyId: policy.id } : {}), needsReview: !policy };
        this.applyQuestionAnswer(state, puzzle, pending.playerId, pending.question, answer, now, emit);
        state.pendingQuestion = undefined;
        transition("PLAYING");
        decision = command.outcome;
        mutate(); emit("QUESTION_ANSWERED", { playerId: pending.playerId, outcome: command.outcome, needsReview: answer.needsReview });
        nextTurn();
        break;
      }
      case "REQUEST_HINT": {
        requirePlayer();
        if (state.status !== "PLAYING") throw new DomainError("HINT_NOT_ALLOWED", "Hint not allowed now");
        const hint = puzzle.hints[state.hintLevel];
        if (!hint) throw new DomainError("HINTS_EXHAUSTED", "No hints remain");
        const player = requirePlayer();
        if (player.hintPoints < hint.cost) throw new DomainError("INSUFFICIENT_HINT_POINTS", "Not enough hint points");
        player.hintPoints -= hint.cost;
        state.hintLevel += 1;
        addEyes(hint.eyeIds);
        mutate(); emit("HINT_REVEALED", { playerId: player.playerId, level: hint.level });
        break;
      }
      case "SUBMIT_FINAL_ANSWER": {
        requirePlayer(); requireTurn();
        if (state.status !== "PLAYING" || state.pendingQuestion || state.vote) throw new DomainError("ANSWER_NOT_ALLOWED", "Final answer not allowed now");
        if (!command.answer.trim()) throw new DomainError("ANSWER_REQUIRED", "Final answer cannot be empty");
        if (state.host.kind === "HUMAN") {
          state.pendingFinalAnswer = { playerId: command.actorId, answer: command.answer.trim(), submittedAt: now };
          transition("ANSWER_REVIEW");
          mutate(); emit("FINAL_ANSWER_SUBMITTED", { playerId: command.actorId });
        } else {
          const score = await this.host.scoreFinalAnswer({ gameId: state.gameId, answer: command.answer, puzzle, alreadyHitEyeIds: state.hitEyeIds });
          this.applyFinalScore(state, puzzle, score, transition, emit);
          mutate(); emit("FINAL_ANSWER_SCORED", { playerId: command.actorId, passed: score.passed });
          if (!score.passed) nextTurn();
        }
        break;
      }
      case "SCORE_FINAL_ANSWER": {
        requireHumanHost();
        if (state.status !== "ANSWER_REVIEW" || !state.pendingFinalAnswer) throw new DomainError("NO_PENDING_FINAL_ANSWER", "No final answer is awaiting review");
        const pending = state.pendingFinalAnswer;
        verifyEvidence(command.contradictedFactIds);
        const validEyes = new Set(puzzle.eyes.map((eye) => eye.id));
        if (!command.matchedEyeIds.every((id) => validEyes.has(id))) throw new DomainError("UNKNOWN_EYE", "Final score references an unknown eye");
        const totalWeight = puzzle.eyes.reduce((sum, eye) => sum + eye.weight, 0);
        const matchedWeight = puzzle.eyes.filter((eye) => command.matchedEyeIds.includes(eye.id)).reduce((sum, eye) => sum + eye.weight, 0);
        const requiredCoverage = puzzle.eyes.filter((eye) => eye.required && !command.matchedEyeIds.includes(eye.id)).reduce((sum, eye) => sum + eye.weight, 0) / totalWeight;
        const score: FinalAnswerScore = { passed: command.feedback === "WIN" && requiredCoverage === 0 && matchedWeight / totalWeight >= 0.8, matchedEyeIds: command.matchedEyeIds, contradictedFactIds: command.contradictedFactIds, coverage: matchedWeight / totalWeight, requiredCoverage, feedback: command.feedback };
        this.applyFinalScore(state, puzzle, score, transition, emit);
        state.pendingFinalAnswer = undefined;
        mutate(); emit("FINAL_ANSWER_SCORED", { playerId: pending.playerId, passed: score.passed });
        if (!score.passed) { transition("PLAYING"); nextTurn(); }
        break;
      }
      case "START_VOTE": {
        requirePlayer();
        if (state.status !== "PLAYING" || state.vote || state.pendingQuestion || state.pendingFinalAnswer) throw new DomainError("VOTE_NOT_ALLOWED", "Vote not allowed now");
        if (state.lastVoteStartedAt && Date.parse(now) - Date.parse(state.lastVoteStartedAt) < this.voteCooldownSeconds * 1000) throw new DomainError("VOTE_COOLDOWN", "Vote is on cooldown");
        state.vote = { voteId: randomUUID(), initiatorId: command.actorId, eligiblePlayerIds: activePlayers().map((player) => player.playerId), votes: {}, startedAt: now };
        state.lastVoteStartedAt = now;
        mutate(); emit("VOTE_STARTED", { initiatorId: command.actorId });
        break;
      }
      case "CAST_VOTE": {
        requirePlayer();
        if (!state.vote || !state.vote.eligiblePlayerIds.includes(command.actorId)) throw new DomainError("VOTE_NOT_ALLOWED", "No active vote for this player");
        if (state.vote.votes[command.actorId] !== undefined) throw new DomainError("ALREADY_VOTED", "Vote already cast");
        state.vote.votes[command.actorId] = command.agree;
        mutate(); emit("VOTE_CAST", { playerId: command.actorId, agree: command.agree });
        const votes = Object.values(state.vote.votes);
        const agree = votes.filter(Boolean).length;
        if (agree > state.vote.eligiblePlayerIds.length / 2) finish("ABANDONED");
        else if (votes.length === state.vote.eligiblePlayerIds.length) { state.vote = undefined; emit("VOTE_REJECTED"); }
        break;
      }
      case "PASS_TURN": {
        if (state.playMode === "SOLO") throw new DomainError("UNTIMED_SOLO", "单人模式不限时，无需跳过回合");
        if (context.role !== "SYSTEM" && command.actorId !== state.currentPlayerId) throw new DomainError("NOT_YOUR_TURN", "Only the current player or system can pass");
        if (state.status !== "PLAYING") throw new DomainError("TURN_NOT_ACTIVE", "No active turn");
        const player = activePlayers().find((candidate) => candidate.playerId === state.currentPlayerId);
        if (player) {
          player.consecutiveTimeouts += 1;
          if (player.consecutiveTimeouts >= 2 && state.playMode === "MULTIPLAYER") {
            player.status = "DISCONNECTED";
            state.flags.reconnectGraceUntil = new Date(Date.parse(now) + this.reconnectGraceSeconds * 1000).toISOString();
            emit("PLAYER_TIMED_OUT", { playerId: player.playerId });
          }
        }
        mutate(); emit("TURN_PASSED", { playerId: command.actorId });
        nextTurn();
        break;
      }
      case "LEAVE_GAME": {
        if (state.host.kind === "HUMAN" && state.host.hostId === command.actorId) {
          state.host.connected = false;
          state.flags.hostHandoverRequired = true;
          state.flags.paused = true;
          mutate(); emit("HOST_LEFT", { requiresHandover: true });
          break;
        }
        const player = state.players.find((candidate) => candidate.playerId === command.actorId);
        if (!player || player.status === "LEFT") throw new DomainError("NOT_IN_GAME", "Player is not in this game");
        player.status = "LEFT";
        mutate(); emit("PLAYER_LEFT", { playerId: player.playerId });
        if (state.playMode === "SOLO") { transition("CANCELLED"); state.result = "CANCELLED"; }
        else if (activePlayers().length < puzzle.metadata.playerCount.min) { state.flags.waitingForPlayers = true; state.flags.paused = true; emit("WAITING_FOR_PLAYERS"); }
        else if (player.playerId === state.currentPlayerId) nextTurn();
        break;
      }
      case "RECONNECT": {
        const player = state.players.find((candidate) => candidate.playerId === command.actorId);
        if (state.host.hostId === command.actorId) {
          state.host.connected = true;
          if (state.flags.hostHandoverRequired) throw new DomainError("HANDOVER_STILL_REQUIRED", "Reconnect does not cancel a required handover");
        } else if (player && player.status === "DISCONNECTED") player.status = "ACTIVE";
        else throw new DomainError("NOT_DISCONNECTED", "Actor has no reconnectable session");
        state.flags.reconnectGraceUntil = undefined;
        mutate(); emit("PLAYER_RECONNECTED", { playerId: command.actorId });
        break;
      }
      case "HANDOVER_HOST": {
        if (command.actorId !== state.ownerId && context.role !== "ADMIN") throw new DomainError("OWNER_REQUIRED", "Only owner or admin can hand over host");
        if (!state.flags.hostHandoverRequired) throw new DomainError("HANDOVER_NOT_REQUIRED", "Host handover is not required");
        state.host = { kind: "AI", connected: true };
        state.flags.hostHandoverRequired = false;
        state.flags.paused = false;
        mutate(); emit("HOST_HANDOVER", { to: "AI" });
        break;
      }
      case "REVEAL_SOLUTION": {
        if (command.actorId !== state.ownerId && context.role !== "HOST" && context.role !== "ADMIN") throw new DomainError("REVEAL_NOT_ALLOWED", "Actor cannot reveal the solution");
        if (state.status !== "PLAYING" && state.status !== "ANSWER_REVIEW") throw new DomainError("REVEAL_NOT_ALLOWED", "Cannot reveal in current state");
        finish("ABANDONED");
        mutate(); emit("SOLUTION_REVEALED", { reason: "ABANDONED" });
        break;
      }
      case "COMPLETE_REVIEW": {
        requirePlayer();
        if (state.status !== "REVIEW") throw new DomainError("REVIEW_NOT_ACTIVE", "Game is not in review");
        transition("CANCELLED");
        mutate(); emit("GAME_ARCHIVED");
        break;
      }
      default: {
        const exhaustive: never = command;
        throw new DomainError("UNKNOWN_COMMAND", "Unknown command", { command: exhaustive });
      }
    }

    const result: CommandResult = { commandId: command.commandId, accepted: true, duplicate: false, state: publicState(state, puzzle), events, ...(decision ? { decision } : {}) };
    await this.commands.put(command.commandId, { gameId: command.gameId, actorId: command.actorId, requestHash, result, state });
    await this.games.put(state);
    return result;
  }

  private applyQuestionAnswer(state: GameState, puzzle: PuzzlePackage, playerId: string, question: string, answer: HostAnswer, now: string, emit: (type: string, payload?: Record<string, unknown>) => void): void {
    const graph = new FactGraphIndex(puzzle.factGraph);
    for (const id of answer.evidenceFactIds) graph.get(id);
    if (answer.outcome !== "REPHRASE") {
      const policy = puzzle.questionPolicies.find((candidate) => candidate.id === answer.policyId);
      if (policy) {
        if (policy.expectedAnswer !== answer.outcome || !answer.evidenceFactIds.every((id) => policy.evidenceFactIds.includes(id))) throw new DomainError("HOST_DECISION_INVALID", "Host decision conflicts with its cited policy");
      } else if (answer.evidenceFactIds.length === 0 && answer.outcome !== "IRRELEVANT") throw new DomainError("HOST_EVIDENCE_REQUIRED", "A substantive answer requires evidence facts");
    }
    let outcome = answer.outcome;
    let needsReview = answer.needsReview;
    if (!Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1) throw new DomainError("HOST_CONFIDENCE_INVALID", "Confidence must be between 0 and 1");
    if (answer.confidence < 0.75) { outcome = "REPHRASE"; needsReview = true; }
    else if (answer.confidence < 0.9) needsReview = true;
    const displayAnswer = outcome === "REPHRASE" && answer.reason === "OPEN_QUESTION" ? "请改成是非问题" : displayAnswers[outcome];
    const policy = puzzle.questionPolicies.find((candidate) => candidate.id === answer.policyId);
    const eyeIds = policy?.eyeIds ?? puzzle.eyes.filter((eye) => eye.factIds.some((id) => answer.evidenceFactIds.includes(id))).map((eye) => eye.id);
    state.answers.push({ questionId: randomUUID(), playerId, question, outcome, displayAnswer, answeredAt: now, needsReview, formal: outcome !== "REPHRASE", ...(outcome !== "REPHRASE" ? { eyeIds } : {}), ...(answer.execution ? { execution: answer.execution } : {}) });
    if (outcome !== "REPHRASE") {
      for (const id of eyeIds) if (!state.hitEyeIds.includes(id)) state.hitEyeIds.push(id);
      const player = state.players.find((candidate) => candidate.playerId === playerId);
      if (player) player.consecutiveTimeouts = 0;
    }
    if (needsReview) emit("ANSWER_MARKED_FOR_REVIEW", { playerId, reason: answer.reason ?? "LOW_CONFIDENCE" });
  }

  private applyFinalScore(state: GameState, puzzle: PuzzlePackage, score: FinalAnswerScore, transition: (next: GameState["status"]) => void, emit: (type: string, payload?: Record<string, unknown>) => void): void {
    const validEyes = new Set(puzzle.eyes.map((eye) => eye.id));
    if (!score.matchedEyeIds.every((id) => validEyes.has(id))) throw new DomainError("UNKNOWN_EYE", "Score references an unknown eye");
    if (score.coverage < 0 || score.coverage > 1 || score.requiredCoverage < 0 || score.requiredCoverage > 1) throw new DomainError("SCORE_RANGE_INVALID", "Score values must be between 0 and 1");
    if (score.passed && (score.requiredCoverage > 0 || score.coverage < 0.8)) throw new DomainError("SCORE_THRESHOLD_INVALID", "Passing score misses required eyes or minimum coverage");
    for (const id of score.matchedEyeIds) if (!state.hitEyeIds.includes(id)) state.hitEyeIds.push(id);
    if (score.passed) { state.result = "WIN"; state.currentPlayerId = undefined; transition("REVEAL"); emit("GAME_WON"); }
    else emit("FINAL_ANSWER_REJECTED", { feedback: score.feedback });
  }
}
