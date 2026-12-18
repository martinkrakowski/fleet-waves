import { randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * The authority trail of the organisation token routes.
 *
 * Every create, rotate and revoke appends one event here, so a token change
 * is always attributable to an actor and a moment. The event mirrors FC12A's
 * authority event (`eventId`, `kind`, `actor`, `organizationId`, `atIso`) and
 * adds the two facts a token change needs: the action and the token it
 * concerns.
 *
 * The trail never carries a secret or a digest: it records that an authority
 * changed, never what the authority is.
 */

/** The token authority trail's file inside the state directory. */
export const TOKEN_AUTHORITY_EVENTS_FILE = "token-authority-events.jsonl";

/** The action one event records. */
export type TokenAuthorityAction = "create" | "rotate" | "revoke";

/** One authority event for a token change. */
export interface TokenAuthorityEvent {
  readonly eventId: string;
  readonly kind: "key-change";
  readonly action: TokenAuthorityAction;
  readonly actor: string;
  readonly organizationId: string;
  readonly atIso: string;
  readonly tokenId: string;
}

/**
 * Append one event to the trail. The file is created with owner-only
 * permissions; the write never rewrites an earlier line.
 */
export async function appendTokenAuthorityEvent(
  stateDir: string,
  event: TokenAuthorityEvent,
): Promise<void> {
  await mkdir(stateDir, { recursive: true });
  await appendFile(
    join(stateDir, TOKEN_AUTHORITY_EVENTS_FILE),
    `${JSON.stringify(event)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
}

/** A fresh event id. */
export function newTokenAuthorityEventId(): string {
  return `evt_${randomUUID()}`;
}
