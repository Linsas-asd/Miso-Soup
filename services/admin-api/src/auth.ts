import { argon2Sync, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { ADMIN_AUDIENCE, ADMIN_SESSION_TTL_SECONDS, type AdminIdentity, type AdminSession } from "../../../packages/admin-contracts/src/index.ts";
import { REVIEWER_AUDIENCE, REVIEWER_SESSION_TTL_SECONDS, type ReviewerIdentity, type ReviewerSession } from "../../../packages/reviewer-contracts/src/index.ts";

interface TokenPayload {
  sub: string;
  email: string;
  aud: typeof ADMIN_AUDIENCE | typeof REVIEWER_AUDIENCE;
  jti: string;
  iat: number;
  exp: number;
  /** Session epoch. Incremented on password reset / revoke-all to invalidate old tokens. */
  epoch: number;
  name?: string;
}

export const ADMIN_PASSWORD_PARAMETERS = { memory: 19_456, passes: 2, parallelism: 1, saltLength: 16, tagLength: 32 } as const;

export function hasStrongAdminSecret(value: string | undefined): value is string {
  return typeof value === "string" && Buffer.byteLength(value, "utf8") >= 32;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function signature(body: string, secret: string): string {
  return createHmac("sha256", secret).update(`v1.${body}`).digest("base64url");
}

function equal(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

interface DecodedAdminPasswordHash {
  memory: number;
  passes: number;
  parallelism: number;
  salt: Buffer;
  expected: Buffer;
}

export function decodeAdminPasswordHash(value: string): DecodedAdminPasswordHash | undefined {
  const match = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+={0,2})\$([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match?.[1] || !match[2] || !match[3] || !match[4] || !match[5]) return undefined;
  const memory = Number(match[1]);
  const passes = Number(match[2]);
  const parallelism = Number(match[3]);
  if (![memory, passes, parallelism].every(Number.isSafeInteger)
    || memory < ADMIN_PASSWORD_PARAMETERS.memory || memory > 524_288
    || passes < ADMIN_PASSWORD_PARAMETERS.passes || passes > 10
    || parallelism < ADMIN_PASSWORD_PARAMETERS.parallelism || parallelism > 16) return undefined;
  try {
    const salt = Buffer.from(match[4], "base64");
    const expected = Buffer.from(match[5], "base64");
    if (salt.length !== ADMIN_PASSWORD_PARAMETERS.saltLength || expected.length !== ADMIN_PASSWORD_PARAMETERS.tagLength
      || salt.toString("base64") !== match[4] || expected.toString("base64") !== match[5]) return undefined;
    return { memory, passes, parallelism, salt, expected };
  } catch {
    return undefined;
  }
}

/**
 * Produces a PHC-format Argon2id hash compatible with `verifyAdminPassword`.
 * Used by first-run bootstrap and password reset.
 */
export function hashAdminPassword(password: string, salt: Buffer = randomBytes(ADMIN_PASSWORD_PARAMETERS.saltLength)): string {
  if (Array.from(password).length < 12) throw new Error("Administrator password must contain at least 12 characters");
  const tag = argon2Sync("argon2id", {
    message: password,
    nonce: salt,
    parallelism: ADMIN_PASSWORD_PARAMETERS.parallelism,
    tagLength: ADMIN_PASSWORD_PARAMETERS.tagLength,
    memory: ADMIN_PASSWORD_PARAMETERS.memory,
    passes: ADMIN_PASSWORD_PARAMETERS.passes,
  });
  return `$argon2id$v=19$m=${ADMIN_PASSWORD_PARAMETERS.memory},t=${ADMIN_PASSWORD_PARAMETERS.passes},p=${ADMIN_PASSWORD_PARAMETERS.parallelism}$${salt.toString("base64")}$${tag.toString("base64")}`;
}

export function verifyAdminPassword(passwordHash: string, password: string): boolean {
  const decoded = decodeAdminPasswordHash(passwordHash);
  if (!decoded) return false;
  try {
    const calculated = argon2Sync("argon2id", {
      message: password,
      nonce: decoded.salt,
      parallelism: decoded.parallelism,
      tagLength: decoded.expected.length,
      memory: decoded.memory,
      passes: decoded.passes,
    });
    return timingSafeEqual(decoded.expected, calculated);
  } catch {
    return false;
  }
}

export function createAdminSession(admin: AdminIdentity, secret: string, now: Date, epoch = 0): { token: string; session: AdminSession } {
  if (!hasStrongAdminSecret(secret)) throw new Error("ADMIN_SESSION_SECRET must contain at least 32 bytes");
  const issuedAt = Math.floor(now.getTime() / 1000);
  const payload: TokenPayload = {
    sub: admin.id,
    email: admin.email,
    aud: ADMIN_AUDIENCE,
    jti: randomUUID(),
    iat: issuedAt,
    exp: issuedAt + ADMIN_SESSION_TTL_SECONDS,
    epoch,
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const token = `v1.${body}.${signature(body, secret)}`;
  return {
    token,
    session: {
      tokenHash: hashToken(token),
      admin,
      audience: ADMIN_AUDIENCE,
      epoch,
      createdAt: now.toISOString(),
      expiresAt: new Date((issuedAt + ADMIN_SESSION_TTL_SECONDS) * 1000).toISOString(),
    },
  };
}

export function readAdminSession(token: string, secret: string, now: Date): AdminSession | undefined {
  if (!hasStrongAdminSecret(secret)) return undefined;
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  const [version, body, providedSignature] = parts;
  if (version !== "v1" || !body || !providedSignature || !equal(providedSignature, signature(body, secret))) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<TokenPayload>;
    const nowSeconds = Math.floor(now.getTime() / 1000);
    if (payload.aud !== ADMIN_AUDIENCE || typeof payload.sub !== "string" || !payload.sub || typeof payload.email !== "string"
      || typeof payload.jti !== "string" || typeof payload.iat !== "number" || typeof payload.exp !== "number"
      || typeof payload.epoch !== "number" || !Number.isSafeInteger(payload.epoch) || payload.epoch < 0
      || payload.exp <= nowSeconds || payload.iat > nowSeconds + 60) return undefined;
    return {
      tokenHash: hashToken(token),
      admin: { id: payload.sub, email: payload.email },
      audience: ADMIN_AUDIENCE,
      epoch: payload.epoch,
      createdAt: new Date(payload.iat * 1000).toISOString(),
      expiresAt: new Date(payload.exp * 1000).toISOString(),
    };
  } catch {
    return undefined;
  }
}

/**
 * Reviewer sessions use a distinct audience on the same signing key. An admin
 * token can never be parsed as a reviewer token and vice versa, so neither
 * surface can be reached by replaying the other's credential.
 */
export function createReviewerSession(reviewer: ReviewerIdentity, secret: string, now: Date, epoch = 0): { token: string; session: ReviewerSession } {
  if (!hasStrongAdminSecret(secret)) throw new Error("ADMIN_SESSION_SECRET must contain at least 32 bytes");
  const issuedAt = Math.floor(now.getTime() / 1000);
  const payload: TokenPayload = {
    sub: reviewer.id,
    email: reviewer.email,
    aud: REVIEWER_AUDIENCE,
    jti: randomUUID(),
    iat: issuedAt,
    exp: issuedAt + REVIEWER_SESSION_TTL_SECONDS,
    epoch,
    name: reviewer.displayName,
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const token = `v1.${body}.${signature(body, secret)}`;
  return {
    token,
    session: {
      tokenHash: hashToken(token),
      reviewer,
      audience: REVIEWER_AUDIENCE,
      epoch,
      createdAt: now.toISOString(),
      expiresAt: new Date((issuedAt + REVIEWER_SESSION_TTL_SECONDS) * 1000).toISOString(),
    },
  };
}

export function readReviewerSession(token: string, secret: string, now: Date): ReviewerSession | undefined {
  if (!hasStrongAdminSecret(secret)) return undefined;
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  const [version, body, providedSignature] = parts;
  if (version !== "v1" || !body || !providedSignature || !equal(providedSignature, signature(body, secret))) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<TokenPayload>;
    const nowSeconds = Math.floor(now.getTime() / 1000);
    if (payload.aud !== REVIEWER_AUDIENCE || typeof payload.sub !== "string" || !payload.sub || typeof payload.email !== "string"
      || typeof payload.jti !== "string" || typeof payload.iat !== "number" || typeof payload.exp !== "number"
      || typeof payload.epoch !== "number" || !Number.isSafeInteger(payload.epoch) || payload.epoch < 0
      || payload.exp <= nowSeconds || payload.iat > nowSeconds + 60) return undefined;
    return {
      tokenHash: hashToken(token),
      reviewer: { id: payload.sub, email: payload.email, displayName: typeof payload.name === "string" ? payload.name : payload.email },
      audience: REVIEWER_AUDIENCE,
      epoch: payload.epoch,
      createdAt: new Date(payload.iat * 1000).toISOString(),
      expiresAt: new Date(payload.exp * 1000).toISOString(),
    };
  } catch {
    return undefined;
  }
}
