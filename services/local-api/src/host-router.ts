import { readFile } from "node:fs/promises";
import {
  CandidateIntentHost,
  HeuristicCandidateProvider,
  HttpCandidateIntentProvider,
  LocalPolicyHost,
  PolicyQuestionValidator,
  resolveHostConfig,
  secretForVersion,
  validateHostConfigDocument,
  validateHostSecretsDocument,
  type HostConfigDocument,
  type HostSecretsDocument,
} from "../../../packages/domain/src/index.ts";
import type {
  FinalAnswerInput,
  FinalAnswerScore,
  GameRepository,
  HostAnswer,
  HostExecution,
  HostQuestionInput,
  HostStrategy,
  QuestionValidator,
} from "../../../packages/domain/src/game.ts";

export interface HostConfigSnapshot {
  document: HostConfigDocument;
  secrets?: HostSecretsDocument;
}

export interface HostConfigSource {
  load(): Promise<HostConfigSnapshot | undefined>;
}

async function readOptional(filePath: string): Promise<string | undefined> {
  try { return await readFile(filePath, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

/** Reads the deployment's host configuration; secrets are optional on player devices. */
export class FileHostConfigSource implements HostConfigSource {
  private readonly configPath: string;
  private readonly secretsPath?: string;

  constructor(configPath: string, secretsPath?: string) {
    this.configPath = configPath;
    this.secretsPath = secretsPath;
  }

  async load(): Promise<HostConfigSnapshot | undefined> {
    const raw = await readOptional(this.configPath);
    if (raw === undefined) return undefined;
    const document = validateHostConfigDocument(JSON.parse(raw));
    if (!document.ok || !document.value) return undefined;
    if (!this.secretsPath) return { document: document.value };
    const secretsRaw = await readOptional(this.secretsPath);
    if (secretsRaw === undefined) return { document: document.value };
    const secrets = validateHostSecretsDocument(JSON.parse(secretsRaw));
    return secrets.ok && secrets.value ? { document: document.value, secrets: secrets.value } : { document: document.value };
  }
}

export interface HostRouterOptions {
  games: GameRepository;
  config: () => HostConfigSnapshot | undefined;
  /** Test-only substitute provider; results are labelled stub-heuristic-v1. */
  useStubProvider?: boolean;
  validator?: QuestionValidator;
}

function execution(path: HostExecution["path"], configVersion: number, provider: string, model: string, startedAt: number, degradedReason?: string): HostExecution {
  return { path, configVersion, provider, model, latencyMs: Math.max(0, Date.now() - startedAt), ...(degradedReason ? { degradedReason } : {}) };
}

/**
 * Routes each question to the host configuration pinned on the game. A missing,
 * disabled or credential-less configuration degrades to the local rule host and
 * the reason is recorded on the answer.
 */
export class HostRouter implements HostStrategy {
  readonly id = "host-router";
  private readonly options: HostRouterOptions;
  private readonly validator: QuestionValidator;

  constructor(options: HostRouterOptions) {
    this.options = options;
    this.validator = options.validator ?? new PolicyQuestionValidator();
  }

  private localAnswer(input: HostQuestionInput, startedAt: number, configVersion: number, provider: string, model: string, reason?: string): Promise<HostAnswer> {
    const host = new LocalPolicyHost(input.puzzle, this.validator);
    const fallbackReasons = new Set(["CONFIG_NOT_FOUND", "CONFIG_DISABLED", "MISSING_CREDENTIAL", "BASE_URL_MISSING", "CAPABILITY_QUESTION_MISSING", "PROVIDER_ERROR"]);
    const path = reason && fallbackReasons.has(reason) ? "fallback" : "local";
    return host.answerQuestion(input).then((answer) => ({
      ...answer,
      execution: execution(path, configVersion, provider, model, startedAt, reason),
    }));
  }

  async answerQuestion(input: HostQuestionInput): Promise<HostAnswer> {
    const startedAt = Date.now();
    const game = await this.options.games.get(input.gameId);
    const pinned = game?.hostConfigVersion;
    if (pinned === undefined) {
      if (game && game.host.kind === "HUMAN") {
        // Human hosts answer through ANSWER_QUESTION; this path is only a safety net.
        return this.localAnswer(input, startedAt, 0, "local-policy", "local-policy-v1", "LEGACY_GAME");
      }
      return this.localAnswer(input, startedAt, 0, "local-policy", "local-policy-v1", "LEGACY_GAME");
    }
    const snapshot = this.options.config();
    const config = snapshot ? resolveHostConfig(snapshot.document, pinned) : undefined;
    if (!config) return this.localAnswer(input, startedAt, pinned, "local-policy", "local-policy-v1", "CONFIG_NOT_FOUND");
    if (!config.enabled) return this.localAnswer(input, startedAt, pinned, config.provider, config.model, "CONFIG_DISABLED");
    if (config.provider === "local-policy" || !config.capabilities.includes("question")) {
      return this.localAnswer(input, startedAt, pinned, config.provider, config.model, config.provider === "local-policy" ? undefined : "CAPABILITY_QUESTION_MISSING");
    }
    const apiKey = secretForVersion(snapshot?.secrets, pinned);
    let provider;
    if (this.options.useStubProvider) {
      provider = new HeuristicCandidateProvider();
    } else if (apiKey && config.baseUrl) {
      provider = new HttpCandidateIntentProvider({ baseUrl: config.baseUrl, apiKey, model: config.model });
    } else {
      return this.localAnswer(input, startedAt, pinned, config.provider, config.model, apiKey ? "BASE_URL_MISSING" : "MISSING_CREDENTIAL");
    }
    const host = new CandidateIntentHost(input.puzzle, provider, {
      configVersion: pinned,
      providerId: config.provider,
      model: config.model,
      timeoutMs: config.timeoutMs,
      validator: this.validator,
    });
    try {
      return await host.answerQuestion(input);
    } catch {
      return this.localAnswer(input, startedAt, pinned, config.provider, config.model, "PROVIDER_ERROR");
    }
  }

  scoreFinalAnswer(input: FinalAnswerInput): Promise<FinalAnswerScore> {
    return new LocalPolicyHost(input.puzzle, this.validator).scoreFinalAnswer(input);
  }
}
