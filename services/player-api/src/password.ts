import { argon2Sync, randomBytes, timingSafeEqual } from "node:crypto";

/** Node 24 native Argon2id parameters, encoded in standard PHC string format. */
export const PASSWORD_PARAMETERS = { memory: 19_456, passes: 2, parallelism: 1, tagLength: 32 } as const;

export function validatePassword(value: unknown): value is string {
  return typeof value === "string" && value.length >= 12 && value.length <= 128;
}

function derive(password: string, salt: Buffer): Buffer {
  return argon2Sync("argon2id", { message: password, nonce: salt, ...PASSWORD_PARAMETERS });
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  return `$argon2id$v=19$m=19456,t=2,p=1$${salt.toString("base64")}$${derive(password, salt).toString("base64")}`;
}

export function verifyPassword(password: string, encoded: string): boolean {
  try {
    const match = /^\$argon2id\$v=19\$m=19456,t=2,p=1\$([A-Za-z0-9+/]+={0,2})\$([A-Za-z0-9+/]+={0,2})$/.exec(encoded);
    if (!match?.[1] || !match[2]) return false;
    const salt = Buffer.from(match[1], "base64");
    const expected = Buffer.from(match[2], "base64");
    if (salt.length !== 16 || expected.length !== PASSWORD_PARAMETERS.tagLength) return false;
    const actual = derive(password, salt);
    return timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}
