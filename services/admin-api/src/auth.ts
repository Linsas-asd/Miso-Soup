import { argon2Sync, createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { ADMIN_AUDIENCE, ADMIN_SESSION_TTL_SECONDS, type AdminIdentity, type AdminSession } from "../../../packages/admin-contracts/src/index.ts";

interface TokenPayload {
  sub: string;
  email: string;
  aud: typeof ADMIN_AUDIENCE;
  jti: string;
  iat: number;
  exp: number;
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

export function verifyAdminPassword(passwordHash: string, password: string): boolean {
  const match = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([^$]+)\$([^$]+)$/.exec(passwordHash);
  if (!match) return false;
  const memoryCost = Number(match[1]);
  const timeCost = Number(match[2]);
  const parallelism = Number(match[3]);
  if (![memoryCost, timeCost, parallelism].every(Number.isSafeInteger) || memoryCost < 8 || memoryCost > 524_288
    || timeCost < 1 || timeCost > 10 || parallelism < 1 || parallelism > 16) return false;
  try {
    const salt = Buffer.from(match[4] ?? "", "base64");
    const expected = Buffer.from(match[5] ?? "", "base64");
    if (salt.length < 8 || expected.length === 0) return false;
    const calculated = argon2Sync("argon2id", {
      message: password,
      nonce: salt,
      parallelism,
      tagLength: expected.length,
      memory: memoryCost,
      passes: timeCost,
    });
    return calculated.length === expected.length && timingSafeEqual(calculated, expected);
  } catch {
    return false;
  }
}

export function createAdminSession(admin: AdminIdentity, secret: string, now: Date): { token: string; session: AdminSession } {
  const issuedAt = Math.floor(now.getTime() / 1000);
  const payload: TokenPayload = {
    sub: admin.id,
    email: admin.email,
    aud: ADMIN_AUDIENCE,
    jti: randomUUID(),
    iat: issuedAt,
    exp: issuedAt + ADMIN_SESSION_TTL_SECONDS,
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const token = `v1.${body}.${signature(body, secret)}`;
  return {
    token,
    session: {
      tokenHash: hashToken(token),
      admin,
      audience: ADMIN_AUDIENCE,
      createdAt: now.toISOString(),
      expiresAt: new Date((issuedAt + ADMIN_SESSION_TTL_SECONDS) * 1000).toISOString(),
    },
  };
}

export function readAdminSession(token: string, secret: string, now: Date): AdminSession | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  const [version, body, providedSignature] = parts;
  if (version !== "v1" || !body || !providedSignature || !equal(providedSignature, signature(body, secret))) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<TokenPayload>;
    const nowSeconds = Math.floor(now.getTime() / 1000);
    if (payload.aud !== ADMIN_AUDIENCE || payload.sub !== "deployment-admin" || typeof payload.email !== "string"
      || typeof payload.jti !== "string" || typeof payload.iat !== "number" || typeof payload.exp !== "number"
      || payload.exp <= nowSeconds || payload.iat > nowSeconds + 60) return undefined;
    return {
      tokenHash: hashToken(token),
      admin: { id: payload.sub, email: payload.email },
      audience: ADMIN_AUDIENCE,
      createdAt: new Date(payload.iat * 1000).toISOString(),
      expiresAt: new Date(payload.exp * 1000).toISOString(),
    };
  } catch {
    return undefined;
  }
}
