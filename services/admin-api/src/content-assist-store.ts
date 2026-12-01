import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import {
  defaultContentAssistConfig,
  validateContentAssistDocument,
  validateContentAssistSecrets,
  type ContentAssistDocument,
  type ContentAssistSecretsDocument,
} from "../../../packages/domain/src/index.ts";
import type { AssistRun } from "../../../packages/reviewer-contracts/src/index.ts";

export interface ContentAssistState {
  document: ContentAssistDocument;
  secrets?: ContentAssistSecretsDocument;
}

export interface ContentAssistConfigStore {
  read(): Promise<ContentAssistState>;
  write(document: ContentAssistDocument, secrets?: ContentAssistSecretsDocument): Promise<void>;
}

export interface AssistRunStore {
  list(puzzleId?: string): Promise<AssistRun[]>;
  append(run: AssistRun): Promise<void>;
}

async function readOptional(filePath: string): Promise<string | undefined> {
  try { return await readFile(filePath, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, filePath);
}

export class FileContentAssistStore implements ContentAssistConfigStore {
  private readonly configPath: string;
  private readonly secretsPath: string;
  private readonly clock: () => Date;
  private queue: Promise<void> = Promise.resolve();

  constructor(configPath: string, secretsPath: string, clock: () => Date = () => new Date()) {
    this.configPath = configPath;
    this.secretsPath = secretsPath;
    this.clock = clock;
  }

  async read(): Promise<ContentAssistState> {
    const raw = await readOptional(this.configPath);
    if (raw === undefined) return { document: defaultContentAssistConfig(this.clock().toISOString()) };
    const result = validateContentAssistDocument(JSON.parse(raw));
    if (!result.ok || !result.value) throw new Error(`Content assist config is invalid: ${result.issues[0]?.message ?? "unknown"}`);
    const secretsRaw = await readOptional(this.secretsPath);
    if (secretsRaw === undefined) return { document: result.value };
    const secrets = validateContentAssistSecrets(JSON.parse(secretsRaw));
    if (!secrets.ok || !secrets.value) throw new Error(`Content assist secrets are invalid: ${secrets.issues[0]?.message ?? "unknown"}`);
    return { document: result.value, secrets: secrets.value };
  }

  write(document: ContentAssistDocument, secrets?: ContentAssistSecretsDocument): Promise<void> {
    const operation = this.queue.then(async () => {
      const check = validateContentAssistDocument(document);
      if (!check.ok) throw new Error(`Refusing to persist invalid content assist config: ${check.issues[0]?.message ?? "unknown"}`);
      await atomicWrite(this.configPath, `${JSON.stringify(document, null, 2)}\n`);
      if (secrets) {
        const secretCheck = validateContentAssistSecrets(secrets);
        if (!secretCheck.ok) throw new Error(`Refusing to persist invalid content assist secrets: ${secretCheck.issues[0]?.message ?? "unknown"}`);
        await atomicWrite(this.secretsPath, `${JSON.stringify(secrets, null, 2)}\n`);
      }
    });
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }
}

export class MemoryContentAssistStore implements ContentAssistConfigStore {
  private state: ContentAssistState;
  constructor(initial?: ContentAssistState, clock: () => Date = () => new Date()) {
    this.state = initial ?? { document: defaultContentAssistConfig(clock().toISOString()) };
  }
  async read() { return structuredClone(this.state); }
  async write(document: ContentAssistDocument, secrets?: ContentAssistSecretsDocument) {
    this.state = { document: structuredClone(document), ...(secrets ? { secrets: structuredClone(secrets) } : {}) };
  }
}

const MAX_RUNS = 400;

function parseRuns(value: unknown): AssistRun[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
  const runs = (value as { runs?: unknown }).runs;
  return Array.isArray(runs) ? runs as AssistRun[] : [];
}

/** Assistant output is append-only evidence; it is never part of the workflow state. */
export class FileAssistRunStore implements AssistRunStore {
  private readonly filePath: string;
  private runs?: AssistRun[];
  private queue: Promise<void> = Promise.resolve();

  constructor(filePath: string) { this.filePath = filePath; }

  private async load(): Promise<AssistRun[]> {
    if (this.runs) return this.runs;
    const raw = await readOptional(this.filePath);
    this.runs = raw === undefined ? [] : parseRuns(JSON.parse(raw));
    return this.runs;
  }

  async list(puzzleId?: string): Promise<AssistRun[]> {
    const runs = await this.load();
    const filtered = puzzleId ? runs.filter((run) => run.puzzleId === puzzleId) : runs;
    return structuredClone([...filtered].reverse());
  }

  append(run: AssistRun): Promise<void> {
    const operation = this.queue.then(async () => {
      const runs = await this.load();
      runs.push(structuredClone(run));
      while (runs.length > MAX_RUNS) runs.shift();
      await atomicWrite(this.filePath, `${JSON.stringify({ schemaVersion: 1, runs }, null, 2)}\n`);
    });
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }
}

export class MemoryAssistRunStore implements AssistRunStore {
  private runs: AssistRun[] = [];
  async list(puzzleId?: string) {
    return structuredClone([...(puzzleId ? this.runs.filter((run) => run.puzzleId === puzzleId) : this.runs)].reverse());
  }
  async append(run: AssistRun) { this.runs.push(structuredClone(run)); }
}
