import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { hashAdminPassword } from "./auth.ts";

export const ADMIN_ACCOUNT_SCHEMA_VERSION = 1 as const;

export type AdminRole = "owner" | "operator";

/** Server-side administrator account. Password hashes never leave this module unmasked. */
export interface AdminAccount {
  id: string;
  email: string;
  passwordHash: string;
  displayName: string;
  role: AdminRole;
  disabled: boolean;
  /** Bumped on password change / revoke-all; older session tokens are rejected. */
  sessionEpoch: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdminAccountsDocument {
  schemaVersion: typeof ADMIN_ACCOUNT_SCHEMA_VERSION;
  accounts: AdminAccount[];
}

export interface AdminAccountSummary {
  id: string;
  email: string;
  displayName: string;
  role: AdminRole;
  disabled: boolean;
  sessionEpoch: number;
  createdAt: string;
  updatedAt: string;
}

export function summarizeAdminAccount(account: AdminAccount): AdminAccountSummary {
  return {
    id: account.id,
    email: account.email,
    displayName: account.displayName,
    role: account.role,
    disabled: account.disabled,
    sessionEpoch: account.sessionEpoch,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
  };
}

export interface AdminAccountStore {
  list(): Promise<AdminAccount[]>;
  findById(id: string): Promise<AdminAccount | undefined>;
  findByEmail(email: string): Promise<AdminAccount | undefined>;
  create(input: { email: string; password: string; displayName?: string; role?: AdminRole; now: string }): Promise<AdminAccount>;
  /** Imports an already-hashed deployment administrator (env-based installs). */
  importDeploymentAdmin(input: { id: string; email: string; passwordHash: string }, now: string): Promise<AdminAccount>;
  update(id: string, patch: Partial<Pick<AdminAccount, "passwordHash" | "sessionEpoch" | "disabled" | "displayName" | "role" | "updatedAt">>): Promise<AdminAccount | undefined>;
  /** Number of accounts, used to allow exactly one first-run bootstrap. */
  count(): Promise<number>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseDocument(value: unknown): AdminAccountsDocument {
  if (!isRecord(value) || value.schemaVersion !== ADMIN_ACCOUNT_SCHEMA_VERSION || !Array.isArray(value.accounts)) {
    throw new Error("Admin accounts file must contain {schemaVersion:1,accounts:[...]}");
  }
  const accounts = value.accounts.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`Admin account ${index} must be an object`);
    const fields = ["id", "email", "passwordHash", "displayName", "createdAt", "updatedAt"] as const;
    for (const field of fields) if (typeof entry[field] !== "string" || !(entry[field] as string).trim()) throw new Error(`Admin account ${index}.${field} is required`);
    if (entry.role !== "owner" && entry.role !== "operator") throw new Error(`Admin account ${index}.role is invalid`);
    if (typeof entry.disabled !== "boolean") throw new Error(`Admin account ${index}.disabled must be boolean`);
    if (!Number.isSafeInteger(entry.sessionEpoch) || (entry.sessionEpoch as number) < 0) throw new Error(`Admin account ${index}.sessionEpoch is invalid`);
    return entry as unknown as AdminAccount;
  });
  const emails = new Set<string>();
  for (const account of accounts) {
    if (emails.has(account.email)) throw new Error(`Duplicate administrator email: ${account.email}`);
    emails.add(account.email);
  }
  return { schemaVersion: ADMIN_ACCOUNT_SCHEMA_VERSION, accounts };
}

export class MemoryAdminAccountStore implements AdminAccountStore {
  private accounts: AdminAccount[] = [];

  constructor(seed: AdminAccount[] = []) { this.accounts = structuredClone(seed); }

  async list(): Promise<AdminAccount[]> { return structuredClone(this.accounts); }
  async findById(id: string): Promise<AdminAccount | undefined> { return structuredClone(this.accounts.find((account) => account.id === id)); }
  async findByEmail(email: string): Promise<AdminAccount | undefined> {
    const normalized = email.trim().toLowerCase();
    return structuredClone(this.accounts.find((account) => account.email === normalized));
  }
  async count(): Promise<number> { return this.accounts.length; }

  async create(input: { email: string; password: string; displayName?: string; role?: AdminRole; now: string }): Promise<AdminAccount> {
    const email = input.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("A valid administrator email is required");
    if (this.accounts.some((account) => account.email === email)) throw new Error("Administrator email already exists");
    const account: AdminAccount = {
      id: `adm_${randomUUID().replaceAll("-", "").slice(0, 20)}`,
      email,
      passwordHash: hashAdminPassword(input.password, randomBytes(16)),
      displayName: input.displayName?.trim() || email.split("@")[0] || "管理员",
      role: input.role ?? (this.accounts.length === 0 ? "owner" : "operator"),
      disabled: false,
      sessionEpoch: 0,
      createdAt: input.now,
      updatedAt: input.now,
    };
    this.accounts.push(account);
    return structuredClone(account);
  }

  async update(id: string, patch: Partial<Pick<AdminAccount, "passwordHash" | "sessionEpoch" | "disabled" | "displayName" | "role" | "updatedAt">>): Promise<AdminAccount | undefined> {
    const account = this.accounts.find((candidate) => candidate.id === id);
    if (!account) return undefined;
    Object.assign(account, patch);
    return structuredClone(account);
  }

  async importDeploymentAdmin(input: { id: string; email: string; passwordHash: string }, now: string): Promise<AdminAccount> {
    const email = input.email.trim().toLowerCase();
    const existing = this.accounts.find((account) => account.email === email || account.id === input.id);
    if (existing) return structuredClone(existing);
    const account: AdminAccount = {
      id: input.id,
      email,
      passwordHash: input.passwordHash,
      displayName: email.split("@")[0] || "管理员",
      role: "owner",
      disabled: false,
      sessionEpoch: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.accounts.push(account);
    return structuredClone(account);
  }
}

export class FileAdminAccountStore implements AdminAccountStore {
  private readonly filePath: string;
  private accounts?: AdminAccount[];
  private queue: Promise<void> = Promise.resolve();

  constructor(filePath: string) { this.filePath = filePath; }

  private async load(): Promise<AdminAccount[]> {
    if (this.accounts) return this.accounts;
    try {
      this.accounts = parseDocument(JSON.parse(await readFile(this.filePath, "utf8"))).accounts;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") this.accounts = [];
      else throw error;
    }
    return this.accounts;
  }

  private async persist(): Promise<void> {
    const accounts = await this.load();
    await mkdir(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ schemaVersion: ADMIN_ACCOUNT_SCHEMA_VERSION, accounts }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, this.filePath);
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async list(): Promise<AdminAccount[]> { return structuredClone(await this.load()); }
  async findById(id: string): Promise<AdminAccount | undefined> { return structuredClone((await this.load()).find((account) => account.id === id)); }
  async findByEmail(email: string): Promise<AdminAccount | undefined> {
    const normalized = email.trim().toLowerCase();
    return structuredClone((await this.load()).find((account) => account.email === normalized));
  }
  async count(): Promise<number> { return (await this.load()).length; }

  create(input: { email: string; password: string; displayName?: string; role?: AdminRole; now: string }): Promise<AdminAccount> {
    return this.exclusive(async () => {
      const accounts = await this.load();
      const email = input.email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("A valid administrator email is required");
      if (accounts.some((account) => account.email === email)) throw new Error("Administrator email already exists");
      const account: AdminAccount = {
        id: `adm_${randomUUID().replaceAll("-", "").slice(0, 20)}`,
        email,
        passwordHash: hashAdminPassword(input.password, randomBytes(16)),
        displayName: input.displayName?.trim() || email.split("@")[0] || "管理员",
        role: input.role ?? (accounts.length === 0 ? "owner" : "operator"),
        disabled: false,
        sessionEpoch: 0,
        createdAt: input.now,
        updatedAt: input.now,
      };
      accounts.push(account);
      await this.persist();
      return structuredClone(account);
    });
  }

  update(id: string, patch: Partial<Pick<AdminAccount, "passwordHash" | "sessionEpoch" | "disabled" | "displayName" | "role" | "updatedAt">>): Promise<AdminAccount | undefined> {
    return this.exclusive(async () => {
      const accounts = await this.load();
      const account = accounts.find((candidate) => candidate.id === id);
      if (!account) return undefined;
      Object.assign(account, patch);
      await this.persist();
      return structuredClone(account);
    });
  }

  importDeploymentAdmin(input: { id: string; email: string; passwordHash: string }, now: string): Promise<AdminAccount> {
    return this.exclusive(async () => {
      const accounts = await this.load();
      const email = input.email.trim().toLowerCase();
      const existing = accounts.find((account) => account.email === email || account.id === input.id);
      if (existing) return structuredClone(existing);
      const account: AdminAccount = {
        id: input.id,
        email,
        passwordHash: input.passwordHash,
        displayName: email.split("@")[0] || "管理员",
        role: "owner",
        disabled: false,
        sessionEpoch: 0,
        createdAt: now,
        updatedAt: now,
      };
      accounts.push(account);
      await this.persist();
      return structuredClone(account);
    });
  }
}
