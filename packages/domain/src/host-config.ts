import type { ValidationIssue, ValidationResult } from "./types.ts";
import { isIsoDate, isNonEmptyString, isRecord } from "./errors.ts";

export const HOST_CONFIG_SCHEMA_VERSION = 1 as const;

export type HostProviderId = "local-policy" | "openai-compatible";
export type HostCapability = "narration" | "question";

export const HOST_PROVIDER_IDS: readonly HostProviderId[] = ["local-policy", "openai-compatible"];
export const HOST_CAPABILITIES: readonly HostCapability[] = ["narration", "question"];

/**
 * One immutable-by-version host configuration. Games pin `version` so an
 * administrator switching the default never mutates a running session.
 */
export interface HostConfigVersion {
  version: number;
  label: string;
  provider: HostProviderId;
  model: string;
  baseUrl?: string;
  capabilities: HostCapability[];
  timeoutMs: number;
  enabled: boolean;
  createdAt: string;
  createdBy: string;
  note: string;
}

export interface HostConfigDocument {
  schemaVersion: typeof HOST_CONFIG_SCHEMA_VERSION;
  activeVersion: number;
  previousActiveVersion?: number;
  versions: HostConfigVersion[];
}

export interface HostSecretEntry {
  version: number;
  apiKey: string;
}

export interface HostSecretsDocument {
  schemaVersion: typeof HOST_CONFIG_SCHEMA_VERSION;
  entries: HostSecretEntry[];
}

export interface PublicHostConfigVersion extends Omit<HostConfigVersion, "baseUrl"> {
  baseUrl?: string;
  hasSecret: boolean;
  secretHint?: string;
}

export interface PublicHostConfig {
  schemaVersion: typeof HOST_CONFIG_SCHEMA_VERSION;
  activeVersion: number;
  previousActiveVersion?: number;
  versions: PublicHostConfigVersion[];
}

export function defaultHostConfig(now: string, createdBy = "deployment"): HostConfigDocument {
  return {
    schemaVersion: HOST_CONFIG_SCHEMA_VERSION,
    activeVersion: 1,
    versions: [{
      version: 1,
      label: "本地规则主持",
      provider: "local-policy",
      model: "local-policy-v1",
      capabilities: ["narration", "question"],
      timeoutMs: 2_000,
      enabled: true,
      createdAt: now,
      createdBy,
      note: "离线默认配置：规则内核直接裁决，不依赖外部服务。",
    }],
  };
}

/** Masks a server-side secret so the admin UI can show that one exists. */
export function maskSecret(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 4) return "••••";
  return `••••${trimmed.slice(-4)}`;
}

export function validateHostConfigVersion(input: unknown, index: number): { value?: HostConfigVersion; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = [];
  const path = `versions[${index}]`;
  if (!isRecord(input)) return { issues: [{ path, code: "TYPE", message: "Host config version must be an object" }] };
  if (!Number.isInteger(input.version) || (input.version as number) < 1) issues.push({ path: `${path}.version`, code: "RANGE", message: "version must be a positive integer" });
  if (!isNonEmptyString(input.label) || Array.from(input.label).length > 80) issues.push({ path: `${path}.label`, code: "LENGTH", message: "label must contain 1–80 characters" });
  if (!HOST_PROVIDER_IDS.includes(input.provider as HostProviderId)) issues.push({ path: `${path}.provider`, code: "ENUM", message: "Unknown provider" });
  if (!isNonEmptyString(input.model) || Array.from(input.model).length > 120) issues.push({ path: `${path}.model`, code: "LENGTH", message: "model must contain 1–120 characters" });
  if (input.baseUrl !== undefined) {
    if (!isNonEmptyString(input.baseUrl) || !/^https?:\/\//.test(input.baseUrl)) issues.push({ path: `${path}.baseUrl`, code: "FORMAT", message: "baseUrl must be an http(s) URL" });
  } else if (input.provider === "openai-compatible") {
    issues.push({ path: `${path}.baseUrl`, code: "REQUIRED", message: "Remote hosts require an explicit baseUrl" });
  }
  if (!Array.isArray(input.capabilities) || input.capabilities.length === 0) issues.push({ path: `${path}.capabilities`, code: "MIN_ITEMS", message: "At least one capability is required" });
  else if (!input.capabilities.every((capability) => HOST_CAPABILITIES.includes(capability as HostCapability))) issues.push({ path: `${path}.capabilities`, code: "ENUM", message: "Unknown capability" });
  if (!Number.isInteger(input.timeoutMs) || (input.timeoutMs as number) < 200 || (input.timeoutMs as number) > 30_000) issues.push({ path: `${path}.timeoutMs`, code: "RANGE", message: "timeoutMs must be 200–30000" });
  if (typeof input.enabled !== "boolean") issues.push({ path: `${path}.enabled`, code: "TYPE", message: "enabled must be boolean" });
  if (!isIsoDate(input.createdAt)) issues.push({ path: `${path}.createdAt`, code: "DATE", message: "createdAt must be an ISO date" });
  if (!isNonEmptyString(input.createdBy)) issues.push({ path: `${path}.createdBy`, code: "REQUIRED", message: "createdBy is required" });
  if (typeof input.note !== "string" || Array.from(input.note).length > 500) issues.push({ path: `${path}.note`, code: "LENGTH", message: "note must contain 0–500 characters" });
  return issues.length === 0 ? { value: input as unknown as HostConfigVersion, issues } : { issues };
}

export function validateHostConfigDocument(input: unknown): ValidationResult<HostConfigDocument> {
  const issues: ValidationIssue[] = [];
  if (!isRecord(input)) return { ok: false, issues: [{ path: "$", code: "TYPE", message: "Host config must be an object" }] };
  if (input.schemaVersion !== HOST_CONFIG_SCHEMA_VERSION) issues.push({ path: "schemaVersion", code: "VERSION", message: "Unsupported host config schema" });
  if (!Number.isInteger(input.activeVersion)) issues.push({ path: "activeVersion", code: "RANGE", message: "activeVersion must be an integer" });
  if (!Array.isArray(input.versions) || input.versions.length === 0) issues.push({ path: "versions", code: "MIN_ITEMS", message: "At least one host config version is required" });
  const versions: HostConfigVersion[] = [];
  if (Array.isArray(input.versions)) {
    const seen = new Set<number>();
    input.versions.forEach((entry, index) => {
      const result = validateHostConfigVersion(entry, index);
      issues.push(...result.issues);
      if (!result.value) return;
      if (seen.has(result.value.version)) issues.push({ path: `versions[${index}].version`, code: "DUPLICATE_ID", message: `Duplicate host config version ${result.value.version}` });
      seen.add(result.value.version);
      versions.push(result.value);
    });
    if (!seen.has(input.activeVersion as number)) issues.push({ path: "activeVersion", code: "UNKNOWN_REFERENCE", message: "activeVersion must reference an existing version" });
  }
  if (input.previousActiveVersion !== undefined && !versions.some((entry) => entry.version === input.previousActiveVersion)) {
    issues.push({ path: "previousActiveVersion", code: "UNKNOWN_REFERENCE", message: "previousActiveVersion must reference an existing version" });
  }
  return issues.length === 0 ? { ok: true, value: input as unknown as HostConfigDocument, issues } : { ok: false, issues };
}

export function validateHostSecretsDocument(input: unknown): ValidationResult<HostSecretsDocument> {
  if (!isRecord(input) || input.schemaVersion !== HOST_CONFIG_SCHEMA_VERSION || !Array.isArray(input.entries)) {
    return { ok: false, issues: [{ path: "$", code: "TYPE", message: "Host secrets must contain {schemaVersion:1,entries:[...]}" }] };
  }
  const seen = new Set<number>();
  for (const [index, entry] of input.entries.entries()) {
    if (!isRecord(entry) || !Number.isInteger(entry.version) || typeof entry.apiKey !== "string" || !entry.apiKey) {
      return { ok: false, issues: [{ path: `entries[${index}]`, code: "REQUIRED", message: "Each secret entry requires version and apiKey" }] };
    }
    if (seen.has(entry.version as number)) return { ok: false, issues: [{ path: `entries[${index}].version`, code: "DUPLICATE_ID", message: "Duplicate secret version" }] };
    seen.add(entry.version as number);
  }
  return { ok: true, value: input as unknown as HostSecretsDocument, issues: [] };
}

export function resolveHostConfig(document: HostConfigDocument, version?: number): HostConfigVersion | undefined {
  const target = version ?? document.activeVersion;
  return document.versions.find((entry) => entry.version === target);
}

export function secretForVersion(secrets: HostSecretsDocument | undefined, version: number): string | undefined {
  return secrets?.entries.find((entry) => entry.version === version)?.apiKey;
}

/**
 * Removes server-side credentials before the document crosses the admin HTTP
 * boundary. Only a masked hint is exposed so operators can tell whether a key
 * was stored for that version.
 */
export function publicHostConfig(document: HostConfigDocument, secrets?: HostSecretsDocument): PublicHostConfig {
  return {
    schemaVersion: document.schemaVersion,
    activeVersion: document.activeVersion,
    ...(document.previousActiveVersion !== undefined ? { previousActiveVersion: document.previousActiveVersion } : {}),
    versions: document.versions.map((entry) => {
      const secret = secretForVersion(secrets, entry.version);
      return {
        ...structuredClone(entry),
        hasSecret: Boolean(secret),
        ...(secret ? { secretHint: maskSecret(secret) } : {}),
      };
    }),
  };
}

export function createHostConfigVersion(
  document: HostConfigDocument,
  input: Omit<HostConfigVersion, "version" | "createdAt"> & { createdAt?: string },
): HostConfigDocument {
  const nextVersion = Math.max(...document.versions.map((entry) => entry.version)) + 1;
  const created: HostConfigVersion = {
    ...input,
    version: nextVersion,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
  return { ...document, versions: [...document.versions, created] };
}
