import { createHash, randomBytes } from "node:crypto";

/**
 * The secret and id material of an organisation token.
 *
 * The secret is shown once, in the answer of the create or rotate route, and
 * only its digest is stored. The digest is a plain SHA-256 hex digest
 * because the secret carries 256 bits of CSPRNG output: it has no guessable
 * structure, so a slow password KDF would cost work without adding
 * resistance to a stolen digest.
 */

/**
 * A fresh secret: 32 CSPRNG bytes in base64url, 43 characters, no control
 * character and no character a URL or a header would mangle.
 */
export function mintTokenSecret(): string {
  return randomBytes(32).toString("base64url");
}

/** The stored digest of a secret: 64 lowercase hex characters. */
export function digestTokenSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

/**
 * A fresh token id: `tok_` plus 24 hex characters. The id travels in a URL
 * segment and in the list, so it stays inside the safe path parameter shape.
 */
export function mintTokenId(): string {
  return `tok_${randomBytes(12).toString("hex")}`;
}
