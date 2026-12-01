import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import {
  defaultHostConfig,
  validateHostConfigDocument,
  validateHostSecretsDocument,
  type HostConfigDocument,
  type HostSecretsDocument,
} from "../../../packages/domain/src/index.ts";

export interface HostConfigState {
  document: HostConfigDocument;
  secrets?: HostSecretsDocument;
}

export interface HostConfigStore {
  read(): Promise<HostConfigState>;
  write(document: HostConfigDocument, secrets?: HostSecretsDocument): Promise<void>;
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

/** File-backed host configuration with server-only secrets. */
export class FileHostConfigStore implements HostConfigStore {
  private readonly configPath: string;
  private readonly secretsPath: string;
  private readonly clock: () => Date;
  private queue: Promise<void> = Promise.resolve();

  constructor(configPath: string, secretsPath: string, clock: () => Date = () => new Date()) {
    this.configPath = configPath;
    this.secretsPath = secretsPath;
    this.clock = clock;
  }

  async read(): Promise<HostConfigState> {
    const raw = await readOptional(this.configPath);
    if (raw === undefined) return { document: defaultHostConfig(this.clock().toISOString()) };
    const parsed: unknown = JSON.parse(raw);
    const result = validateHostConfigDocument(parsed);
    if (!result.ok || !result.value) throw new Error(`Host config is invalid: ${result.issues[0]?.message ?? "unknown"}`);
    const secretsRaw = await readOptional(this.secretsPath);
    if (secretsRaw === undefined) return { document: result.value };
    const secrets = validateHostSecretsDocument(JSON.parse(secretsRaw));
    if (!secrets.ok || !secrets.value) throw new Error(`Host secrets are invalid: ${secrets.issues[0]?.message ?? "unknown"}`);
    return { document: result.value, secrets: secrets.value };
  }

  write(document: HostConfigDocument, secrets?: HostSecretsDocument): Promise<void> {
    const operation = this.queue.then(async () => {
      const configCheck = validateHostConfigDocument(document);
      if (!configCheck.ok) throw new Error(`Refusing to persist invalid host config: ${configCheck.issues[0]?.message ?? "unknown"}`);
      await atomicWrite(this.configPath, `${JSON.stringify(document, null, 2)}\n`);
      if (secrets) {
        const secretCheck = validateHostSecretsDocument(secrets);
        if (!secretCheck.ok) throw new Error(`Refusing to persist invalid host secrets: ${secretCheck.issues[0]?.message ?? "unknown"}`);
        await atomicWrite(this.secretsPath, `${JSON.stringify(secrets, null, 2)}\n`);
      }
    });
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }
}

export class MemoryHostConfigStore implements HostConfigStore {
  private state: HostConfigState;

  constructor(initial?: HostConfigState, clock: () => Date = () => new Date()) {
    this.state = initial ?? { document: defaultHostConfig(clock().toISOString()) };
  }

  async read(): Promise<HostConfigState> { return structuredClone(this.state); }
  async write(document: HostConfigDocument, secrets?: HostSecretsDocument): Promise<void> {
    this.state = { document: structuredClone(document), ...(secrets ? { secrets: structuredClone(secrets) } : {}) };
  }
}
