import type { ValidationIssue, ValidationResult } from "./types.ts";
import { isIsoDate, isNonEmptyString, isRecord } from "./errors.ts";
import { ASSIST_CHECKS, type AssistCheckId } from "../../reviewer-contracts/src/index.ts";

export const CONTENT_ASSIST_SCHEMA_VERSION = 1 as const;
export const ASSIST_PROVIDER_IDS = ["local-heuristic", "openai-compatible"] as const;
export type AssistProviderId = (typeof ASSIST_PROVIDER_IDS)[number];

/**
 * Content-assist configuration is versioned and switched independently from the
 * host (narration/question) configuration, so enabling assisted review never
 * changes how the game answers players.
 */
export interface ContentAssistConfigVersion {
  version: number;
  label: string;
  provider: AssistProviderId;
  model: string;
  baseUrl?: string;
  timeoutMs: number;
  checks: AssistCheckId[];
  /** Fragment permissions for remote processing. Local checks ignore them. */
  allowSolution: boolean;
  allowRights: boolean;
  allowTestCases: boolean;
  enabled: boolean;
  createdAt: string;
  createdBy: string;
  note: string;
}

export interface ContentAssistDocument {
  schemaVersion: typeof CONTENT_ASSIST_SCHEMA_VERSION;
  activeVersion: number;
  previousActiveVersion?: number;
  versions: ContentAssistConfigVersion[];
}

export interface ContentAssistSecretEntry {
  version: number;
  apiKey: string;
}

export interface ContentAssistSecretsDocument {
  schemaVersion: typeof CONTENT_ASSIST_SCHEMA_VERSION;
  entries: ContentAssistSecretEntry[];
}

export interface PublicContentAssistVersion extends Omit<ContentAssistConfigVersion, "baseUrl"> {
  baseUrl?: string;
  hasSecret: boolean;
  secretHint?: string;
}

export interface PublicContentAssist {
  schemaVersion: typeof CONTENT_ASSIST_SCHEMA_VERSION;
  activeVersion: number;
  previousActiveVersion?: number;
  versions: PublicContentAssistVersion[];
}

export function defaultContentAssistConfig(now: string, createdBy = "deployment"): ContentAssistDocument {
  return {
    schemaVersion: CONTENT_ASSIST_SCHEMA_VERSION,
    activeVersion: 1,
    versions: [{
      version: 1,
      label: "本地离线辅审",
      provider: "local-heuristic",
      model: "local-heuristic-v1",
      timeoutMs: 2_000,
      checks: [...ASSIST_CHECKS],
      allowSolution: false,
      allowRights: false,
      allowTestCases: true,
      enabled: true,
      createdAt: now,
      createdBy,
      note: "离线默认配置：只做确定性规则检查，不发送任何稿件片段。",
    }],
  };
}

export function validateContentAssistVersion(input: unknown, index: number): { value?: ContentAssistConfigVersion; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = [];
  const path = `versions[${index}]`;
  if (!isRecord(input)) return { issues: [{ path, code: "TYPE", message: "Content assist version must be an object" }] };
  if (!Number.isInteger(input.version) || (input.version as number) < 1) issues.push({ path: `${path}.version`, code: "RANGE", message: "version must be a positive integer" });
  if (!isNonEmptyString(input.label) || Array.from(input.label).length > 80) issues.push({ path: `${path}.label`, code: "LENGTH", message: "label must contain 1–80 characters" });
  if (!ASSIST_PROVIDER_IDS.includes(input.provider as AssistProviderId)) issues.push({ path: `${path}.provider`, code: "ENUM", message: "Unknown assist provider" });
  if (!isNonEmptyString(input.model) || Array.from(input.model).length > 120) issues.push({ path: `${path}.model`, code: "LENGTH", message: "model must contain 1–120 characters" });
  if (input.baseUrl !== undefined) {
    if (!isNonEmptyString(input.baseUrl) || !/^https?:\/\//.test(input.baseUrl)) issues.push({ path: `${path}.baseUrl`, code: "FORMAT", message: "baseUrl must be an http(s) URL" });
  } else if (input.provider === "openai-compatible") {
    issues.push({ path: `${path}.baseUrl`, code: "REQUIRED", message: "Remote assist requires an explicit baseUrl" });
  }
  if (!Array.isArray(input.checks) || input.checks.length === 0) issues.push({ path: `${path}.checks`, code: "MIN_ITEMS", message: "At least one assist check is required" });
  else if (!input.checks.every((check) => ASSIST_CHECKS.includes(check as AssistCheckId))) issues.push({ path: `${path}.checks`, code: "ENUM", message: "Unknown assist check" });
  for (const flag of ["allowSolution", "allowRights", "allowTestCases", "enabled"] as const) {
    if (typeof input[flag] !== "boolean") issues.push({ path: `${path}.${flag}`, code: "TYPE", message: `${flag} must be boolean` });
  }
  if (!Number.isInteger(input.timeoutMs) || (input.timeoutMs as number) < 200 || (input.timeoutMs as number) > 30_000) issues.push({ path: `${path}.timeoutMs`, code: "RANGE", message: "timeoutMs must be 200–30000" });
  if (!isIsoDate(input.createdAt)) issues.push({ path: `${path}.createdAt`, code: "DATE", message: "createdAt must be an ISO date" });
  if (!isNonEmptyString(input.createdBy)) issues.push({ path: `${path}.createdBy`, code: "REQUIRED", message: "createdBy is required" });
  if (typeof input.note !== "string" || Array.from(input.note).length > 500) issues.push({ path: `${path}.note`, code: "LENGTH", message: "note must contain 0–500 characters" });
  return issues.length === 0 ? { value: input as unknown as ContentAssistConfigVersion, issues } : { issues };
}

export function validateContentAssistDocument(input: unknown): ValidationResult<ContentAssistDocument> {
  const issues: ValidationIssue[] = [];
  if (!isRecord(input)) return { ok: false, issues: [{ path: "$", code: "TYPE", message: "Content assist config must be an object" }] };
  if (input.schemaVersion !== CONTENT_ASSIST_SCHEMA_VERSION) issues.push({ path: "schemaVersion", code: "VERSION", message: "Unsupported content assist schema" });
  if (!Number.isInteger(input.activeVersion)) issues.push({ path: "activeVersion", code: "RANGE", message: "activeVersion must be an integer" });
  if (!Array.isArray(input.versions) || input.versions.length === 0) issues.push({ path: "versions", code: "MIN_ITEMS", message: "At least one content assist version is required" });
  const versions: ContentAssistConfigVersion[] = [];
  if (Array.isArray(input.versions)) {
    const seen = new Set<number>();
    input.versions.forEach((entry, index) => {
      const result = validateContentAssistVersion(entry, index);
      issues.push(...result.issues);
      if (!result.value) return;
      if (seen.has(result.value.version)) issues.push({ path: `versions[${index}].version`, code: "DUPLICATE_ID", message: `Duplicate content assist version ${result.value.version}` });
      seen.add(result.value.version);
      versions.push(result.value);
    });
    if (!seen.has(input.activeVersion as number)) issues.push({ path: "activeVersion", code: "UNKNOWN_REFERENCE", message: "activeVersion must reference an existing version" });
  }
  if (input.previousActiveVersion !== undefined && !versions.some((entry) => entry.version === input.previousActiveVersion)) {
    issues.push({ path: "previousActiveVersion", code: "UNKNOWN_REFERENCE", message: "previousActiveVersion must reference an existing version" });
  }
  return issues.length === 0 ? { ok: true, value: input as unknown as ContentAssistDocument, issues } : { ok: false, issues };
}

export function validateContentAssistSecrets(input: unknown): ValidationResult<ContentAssistSecretsDocument> {
  if (!isRecord(input) || input.schemaVersion !== CONTENT_ASSIST_SCHEMA_VERSION || !Array.isArray(input.entries)) {
    return { ok: false, issues: [{ path: "$", code: "TYPE", message: "Assist secrets must contain {schemaVersion:1,entries:[...]}" }] };
  }
  const seen = new Set<number>();
  for (const [index, entry] of input.entries.entries()) {
    if (!isRecord(entry) || !Number.isInteger(entry.version) || typeof entry.apiKey !== "string" || !entry.apiKey) {
      return { ok: false, issues: [{ path: `entries[${index}]`, code: "REQUIRED", message: "Each secret entry requires version and apiKey" }] };
    }
    if (seen.has(entry.version as number)) return { ok: false, issues: [{ path: `entries[${index}].version`, code: "DUPLICATE_ID", message: "Duplicate secret version" }] };
    seen.add(entry.version as number);
  }
  return { ok: true, value: input as unknown as ContentAssistSecretsDocument, issues: [] };
}

export function resolveContentAssistConfig(document: ContentAssistDocument, version?: number): ContentAssistConfigVersion | undefined {
  const target = version ?? document.activeVersion;
  return document.versions.find((entry) => entry.version === target);
}

export function publicContentAssist(document: ContentAssistDocument, secrets?: ContentAssistSecretsDocument): PublicContentAssist {
  return {
    schemaVersion: document.schemaVersion,
    activeVersion: document.activeVersion,
    ...(document.previousActiveVersion !== undefined ? { previousActiveVersion: document.previousActiveVersion } : {}),
    versions: document.versions.map((entry) => {
      const secret = secrets?.entries.find((candidate) => candidate.version === entry.version)?.apiKey;
      return {
        ...structuredClone(entry),
        hasSecret: Boolean(secret),
        ...(secret ? { secretHint: `••••${secret.slice(-4)}` } : {}),
      };
    }),
  };
}

export function createContentAssistVersion(
  document: ContentAssistDocument,
  input: Omit<ContentAssistConfigVersion, "version">,
): ContentAssistDocument {
  const nextVersion = Math.max(...document.versions.map((entry) => entry.version)) + 1;
  return { ...document, versions: [...document.versions, { ...input, version: nextVersion }] };
}
