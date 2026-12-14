// Request limits for the /runner path space: a bounded failed-auth counter, the transport
// rule for remote listeners, and the declared body-size check. All state is in memory and
// bounded; every unknown or hostile input is refused or ignored, never thrown.
import { createHash } from "node:crypto";
import { types } from "node:util";
import { readBoundedDenseArray, snapshotPlainDataRecord } from "@fleet/work-execution";

import { MAX_JSON_BODY_BYTES } from "../http-input.js";

/** Pull class body cap. */
export const RUNNER_PULL_BODY_MAX_BYTES = MAX_JSON_BODY_BYTES;
/**
 * Job class body cap: hostd's MAX_FRAME_BYTES (packages/hostd-protocol/src/errors.ts) plus one, because
 * the host agent posts frames carrying up to 524,288-byte chunks and encodeFrame appends a newline to a
 * body of up to MAX_FRAME_BYTES, so the largest legal POST is MAX_FRAME_BYTES + 1 bytes.
 * hostd-transport-vectors.test.ts pins it.
 */
export const RUNNER_JOB_BODY_MAX_BYTES = 1_048_577;

export const RUNNER_AUTH_MAX_FAILURES = 10;
export const RUNNER_AUTH_WINDOW_MS = 60_000;
export const RUNNER_RATE_LIMIT_MAX_KEYS = 4096;
export const RUNNER_MAX_TRUSTED_PROXIES = 32;
/** Completed-outcome capture bounds: how many assembled `outcome.json` artifacts the lease store keeps, and the largest one it keeps whole. */
export const MAX_COMPLETED_OUTCOMES = 64;
export const MAX_OUTCOME_BYTES = 16 * 1024;
const MAX_KEY_LENGTH = 256;
const MAX_ADDRESS_LENGTH = 64;
export const UNKNOWN_SOURCE = "unknown";

type Entry = { count: number; windowStart: number };
export type RateDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };
export interface RateInput {
  readonly source?: unknown;
  readonly credentialId?: unknown;
  readonly nowMs?: number;
}

const sourceEntries = new Map<string, Entry>();
const credentialEntries = new Map<string, Entry>();

export function resetRunnerAuthRateLimiter(): void {
  sourceEntries.clear();
  credentialEntries.clear();
}

/** Hex SHA-256 of a value: the only form in which a credential or job key is held. */
export function runnerKeyDigest(...parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\u0000"), "utf8").digest("hex");
}

function readInput(input: unknown): { source: string | null; credentialId: string | null; nowMs: number } {
  let snapshot: Record<string, unknown> | null = null;
  try {
    snapshot = snapshotPlainDataRecord(input);
  } catch {
    snapshot = null;
  }
  const key = (value: unknown): string | null =>
    typeof value === "string" && value.length > 0 && value.length <= MAX_KEY_LENGTH ? value : null;
  const now = snapshot?.nowMs;
  return {
    source: key(snapshot?.source),
    credentialId: key(snapshot?.credentialId),
    nowMs: typeof now === "number" && Number.isFinite(now) ? now : Date.now(),
  };
}

function live(entry: Entry | undefined, nowMs: number): Entry | undefined {
  // A clock that stepped backwards (nowMs < windowStart) keeps the entry live: a step back never unblocks a key.
  return entry !== undefined && nowMs - entry.windowStart < RUNNER_AUTH_WINDOW_MS ? entry : undefined;
}

function retryAfter(entry: Entry, nowMs: number): number {
  return Math.max(1, Math.ceil((entry.windowStart + RUNNER_AUTH_WINDOW_MS - Math.max(nowMs, entry.windowStart)) / 1000));
}

function blockedSeconds(map: Map<string, Entry>, key: string | null, nowMs: number): number {
  if (key === null) {
    return 0;
  }
  const entry = live(map.get(key), nowMs);
  return entry !== undefined && entry.count >= RUNNER_AUTH_MAX_FAILURES ? retryAfter(entry, nowMs) : 0;
}

function decide(source: string | null, credentialId: string | null, nowMs: number): RateDecision {
  const seconds = Math.max(blockedSeconds(sourceEntries, source, nowMs), blockedSeconds(credentialEntries, credentialId, nowMs));
  return seconds > 0 ? { allowed: false, retryAfterSeconds: seconds } : { allowed: true };
}

function bump(map: Map<string, Entry>, key: string | null, nowMs: number): void {
  if (key === null) {
    return;
  }
  const entry = live(map.get(key), nowMs);
  if (entry !== undefined) {
    entry.count += 1;
    return;
  }
  map.delete(key);
  if (map.size >= RUNNER_RATE_LIMIT_MAX_KEYS) {
    for (const [other, value] of map) {
      if (live(value, nowMs) === undefined) {
        map.delete(other);
      }
    }
  }
  if (map.size >= RUNNER_RATE_LIMIT_MAX_KEYS) {
    // Evict the oldest entry that is not blocked; a blocked key is never dropped.
    for (const [other, value] of map) {
      if (value.count < RUNNER_AUTH_MAX_FAILURES) {
        map.delete(other);
        break;
      }
    }
  }
  if (map.size >= RUNNER_RATE_LIMIT_MAX_KEYS) {
    return; // every tracked key is blocked: this key stays untracked (allowed by this map only)
  }
  map.set(key, { count: 1, windowStart: nowMs });
}

/** Whether the keys are currently over budget. The decision never names which key tripped. */
export function checkRunnerAuthRateLimit(input: RateInput): RateDecision {
  const read = readInput(input);
  return decide(read.source, read.credentialId, read.nowMs);
}

/** Count one failed authentication against each given key, then return the new decision. */
export function recordRunnerAuthFailure(input: RateInput): RateDecision {
  const read = readInput(input);
  bump(sourceEntries, read.source, read.nowMs);
  bump(credentialEntries, read.credentialId, read.nowMs);
  return decide(read.source, read.credentialId, read.nowMs);
}

// ---- transport ----

let trustedProxies: ReadonlySet<string> = new Set();

export function getTrustedTlsProxies(): readonly string[] {
  return [...trustedProxies];
}

/**
 * Merge condition: trusted TLS proxy wiring (configureTrustedTlsProxies from operator config) must land
 * before any /runner route is mounted. Until then no proxy is trusted: a remote listener refuses every
 * non-TLS runner request and the rate-limit source is the peer address.
 *
 * null clears the set; anything but a bounded dense array of plain address strings is refused unchanged. */
export function configureTrustedTlsProxies(
  addresses: unknown,
): { ok: true } | { ok: false; reason: "invalid-proxies" } {
  if (addresses === null) {
    trustedProxies = new Set();
    return { ok: true };
  }
  if (types.isProxy(addresses)) {
    return { ok: false, reason: "invalid-proxies" };
  }
  const dense = readBoundedDenseArray(addresses, RUNNER_MAX_TRUSTED_PROXIES);
  if (dense === null) {
    return { ok: false, reason: "invalid-proxies" };
  }
  const next = new Set<string>();
  for (const item of dense.array) {
    if (typeof item !== "string" || item.length === 0 || item.length > MAX_ADDRESS_LENGTH || item !== item.trim()) {
      return { ok: false, reason: "invalid-proxies" };
    }
    next.add(item);
  }
  trustedProxies = next;
  return { ok: true };
}

interface RequestView {
  readonly peer: string | null;
  readonly encrypted: boolean;
  readonly header: (name: string) => unknown;
}

function viewOf(event: unknown): RequestView | null {
  try {
    const req = (event as { node?: { req?: { socket?: unknown; headers?: unknown } } } | null)?.node?.req;
    if (req === undefined || req === null) {
      return null;
    }
    const socket = req.socket as { remoteAddress?: unknown; encrypted?: unknown } | undefined | null;
    const remote = socket?.remoteAddress;
    const headers = req.headers as Record<string, unknown> | undefined | null;
    return {
      peer: typeof remote === "string" && remote.length > 0 && remote.length <= MAX_ADDRESS_LENGTH ? remote : null,
      encrypted: socket?.encrypted === true,
      header: (name) => headers?.[name],
    };
  } catch {
    return null;
  }
}

/**
 * Remote listeners (FLEET_API_ALLOW_REMOTE exactly "1") serve runner paths only over TLS: a
 * direct TLS socket, or a configured trusted proxy peer whose single-valued X-Forwarded-Proto
 * is exactly "https". Any unknown state is refused.
 */
export function isRunnerTransportAllowed(
  event: unknown,
  env: Record<string, string | undefined> = process.env,
): { ok: true } | { ok: false; reason: "plain-http-refused" } {
  if (env.FLEET_API_ALLOW_REMOTE !== "1") {
    return { ok: true };
  }
  const refused = { ok: false, reason: "plain-http-refused" } as const;
  try {
    const view = viewOf(event);
    if (view === null) {
      return refused;
    }
    if (view.encrypted) {
      return { ok: true };
    }
    const proto = view.header("x-forwarded-proto");
    if (view.peer !== null && trustedProxies.has(view.peer) && typeof proto === "string" && proto.trim().toLowerCase() === "https") {
      return { ok: true };
    }
  } catch {
    return refused;
  }
  return refused;
}

/** The rate-limit source: the peer address; behind a trusted proxy, the rightmost X-Forwarded-For entry. */
export function runnerSourceKey(event: unknown): string {
  const view = viewOf(event);
  if (view === null || view.peer === null) {
    return UNKNOWN_SOURCE;
  }
  if (!trustedProxies.has(view.peer)) {
    return view.peer;
  }
  try {
    const forwarded = view.header("x-forwarded-for");
    if (typeof forwarded === "string") {
      const last = forwarded.slice(forwarded.lastIndexOf(",") + 1).trim();
      if (last.length > 0 && last.length <= MAX_ADDRESS_LENGTH) {
        return last;
      }
    }
  } catch {
    // fall through to the peer address
  }
  return view.peer;
}

/** True when a declared content-length (any form) is over the cap or unparseable: refused before any read. */
export function declaredBodyTooLarge(event: unknown, limit: number = MAX_JSON_BODY_BYTES): boolean {
  const view = viewOf(event);
  if (view === null) {
    return false;
  }
  try {
    const declared = view.header("content-length");
    if (declared === undefined) {
      return false;
    }
    if (typeof declared !== "string" || !/^[0-9]{1,15}$/.test(declared.trim())) {
      return true;
    }
    return Number(declared.trim()) > limit;
  } catch {
    return true;
  }
}
