import { timingSafeEqual } from "node:crypto";
import { getRequestHeader, type H3Event, setResponseHeader } from "h3";

import type { PresentedToken } from "./presented-token.js";
import { isValidActor } from "./session-exchange.js";
import { readApiTokenFromFile } from "./token.js";

/**
 * A service in front of this installation signs people in and presents its own credential. With each
 * `/v1` request it names who is asking and what that person may do there. The credential can read; with
 * `FLEET_API_SERVICE_ANSWERS=1` it can also answer a question for a signed-in account.
 */
const SERVICE_ACTOR_HEADER = "x-fleet-actor";
const SERVICE_SCOPES_HEADER = "x-fleet-scopes";

/** Records and budgets see this id, never the bare name: that could be a local login's. */
const TOKEN_ID_PREFIX = "service:";

/** The scopes a named caller may give, one per request. `message` needs the switch below. */
const READ_SCOPE = "read";
const ANSWER_SCOPE = "message";

/** The name of a `message` caller: an opaque account id. */
const ACCOUNT_ID_PATTERN = /^acc_[0-9a-f]{32}$/;

let credential: string | null = null;
let answers = false;

/**
 * Read the credential once, at start. An absent or empty setting means that there is none; a file that
 * breaks a rule of the API token file, or repeats the shared bearer, refuses the start.
 */
export function configureServiceCredentialFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  credential = null;
  answers = false;
  const file = env.FLEET_API_SERVICE_TOKEN_FILE;
  if (file === undefined || file === "") {
    return { ok: true };
  }
  const token = readApiTokenFromFile(file.trim());
  if (token === null || token === readApiTokenFromFile(env.FLEET_API_TOKEN_FILE?.trim() ?? "")) {
    return { ok: false, reason: "invalid FLEET_API_SERVICE_TOKEN_FILE" };
  }
  credential = token;
  answers = env.FLEET_API_SERVICE_ANSWERS === "1";
  return { ok: true };
}

/** Tests only; at runtime the credential comes from its file. */
export function setServiceCredential(token: string | null, serviceAnswers = false): void {
  credential = token;
  answers = serviceAnswers;
}

export function matchesServiceCredential(candidate: string): boolean {
  if (credential === null) {
    return false;
  }
  const expected = Buffer.from(credential, "utf8");
  const presented = Buffer.from(candidate, "utf8");
  return expected.length === presented.length && timingSafeEqual(expected, presented);
}

/** True when the request has anything to do with a service caller: its credential or one of the headers. */
export function claimsServiceCaller(event: H3Event): boolean {
  return (
    presentsCredential(event) ||
    getRequestHeader(event, SERVICE_ACTOR_HEADER) !== undefined ||
    getRequestHeader(event, SERVICE_SCOPES_HEADER) !== undefined
  );
}

/**
 * Let a named caller pass. The answer repeats the name, so that the service can see that this
 * installation read it: one that does not know the headers would answer without a word about them.
 */
export function acceptServiceCaller(event: H3Event): boolean {
  if (resolveServiceCaller(event) === null) {
    return false;
  }
  setResponseHeader(event, SERVICE_ACTOR_HEADER, getRequestHeader(event, SERVICE_ACTOR_HEADER));
  return true;
}

/**
 * The person that the service names, or null unless the credential and both headers are right. A repeated
 * header arrives joined by a comma and a space, which neither form allows.
 */
export function resolveServiceCaller(event: H3Event): PresentedToken | null {
  if (credential === null) {
    return null;
  }
  const actor = getRequestHeader(event, SERVICE_ACTOR_HEADER);
  const scopes = getRequestHeader(event, SERVICE_SCOPES_HEADER);
  if (!presentsCredential(event) || !isValidActor(actor)) {
    return null;
  }
  const tokenId = `${TOKEN_ID_PREFIX}${actor}`;
  if (scopes === READ_SCOPE) {
    return { tokenId, scopes: [READ_SCOPE] };
  }
  if (answers && scopes === ANSWER_SCOPE && ACCOUNT_ID_PATTERN.test(actor)) {
    return { tokenId, scopes: [ANSWER_SCOPE], answerActor: actor };
  }
  return null;
}

export function isServiceTokenId(tokenId: string): boolean {
  return tokenId.startsWith(TOKEN_ID_PREFIX);
}

function presentsCredential(event: H3Event): boolean {
  const header = getRequestHeader(event, "authorization");
  return (
    typeof header === "string" &&
    header.startsWith("Bearer ") &&
    matchesServiceCredential(header.slice("Bearer ".length).trim())
  );
}
