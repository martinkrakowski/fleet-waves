// Operator configuration of the /runner path space, read once at API startup from the API process
// environment only. Neither setting is ever placed in a subprocess environment allow-list.
// Refusal reasons are fixed codes that name the setting, never its value.
import { isIP } from "node:net";

import { createDigestFileCredentialPort, readRunnerDigestFile } from "./runner-digest-file.js";
import { createJobTokenVerifier } from "./runner-job-verifier.js";
import { configureJobTokenVerifierPort, configureRunnerCredentialPort } from "./runner-credentials.js";
import { RUNNER_MAX_TRUSTED_PROXIES, configureTrustedTlsProxies } from "./runner-limits.js";

export const RUNNER_TRUSTED_PROXIES_ENV = "FLEET_RUNNER_TRUSTED_PROXIES";
export const RUNNER_DIGEST_FILE_ENV = "FLEET_RUNNER_DIGEST_FILE";

const MAX_RAW_PROXIES_LENGTH = 2048;
const MAX_DIGEST_PATH_LENGTH = 1024;

export type RunnerConfigRefusal = `invalid ${typeof RUNNER_TRUSTED_PROXIES_ENV}` | `invalid ${typeof RUNNER_DIGEST_FILE_ENV}`;
export type RunnerConfigResult = { readonly ok: true } | { readonly ok: false; readonly reason: RunnerConfigRefusal };

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/** Eight 16-bit groups of a valid IPv6 literal without zone, or null. */
function ipv6Groups(text: string): number[] | null {
  let work = text;
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(work);
  if (tail !== null) {
    const octets = tail[1]!.split(".").map(Number);
    work = `${work.slice(0, work.length - tail[1]!.length)}${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  }
  const halves = work.split("::");
  if (halves.length > 2) {
    return null;
  }
  const parse = (part: string): number[] => (part === "" ? [] : part.split(":").map((g) => parseInt(g, 16)));
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  if (halves.length === 1) {
    return head.length === 8 ? head : null;
  }
  const fill = 8 - head.length - rest.length;
  return fill < 1 ? null : [...head, ...new Array<number>(fill).fill(0), ...rest];
}

/** The text a socket reports for an IPv6 peer (inet_ntop form). */
function inetNtop6(groups: readonly number[]): string {
  const dotted = (hi: number, lo: number): string => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const zeroHead = groups.slice(0, 5).every((g) => g === 0);
  if (zeroHead && groups[5] === 0xffff) {
    return `::ffff:${dotted(groups[6]!, groups[7]!)}`;
  }
  if (zeroHead && groups[5] === 0 && groups[6]! !== 0) {
    return `::${dotted(groups[6]!, groups[7]!)}`;
  }
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) {
      j++;
    }
    if (j - i > bestLen) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = (slice: readonly number[]): string => slice.map((g) => g.toString(16)).join(":");
  if (bestLen < 2) {
    return hex(groups);
  }
  return `${hex(groups.slice(0, bestStart))}::${hex(groups.slice(bestStart + bestLen))}`;
}

/** True only for the exact spelling Node reports as socket.remoteAddress for a non-wildcard address. */
function isCanonicalPeerAddress(text: string): boolean {
  const family = isIP(text);
  if (family === 4) {
    return text !== "0.0.0.0" && text.split(".").every((o) => String(Number(o)) === o);
  }
  if (family === 6) {
    const groups = ipv6Groups(text);
    // fe80::/10 peers carry a zone id in Node's report, so no canonical spelling exists: refused.
    return (
      groups !== null &&
      !groups.every((g) => g === 0) &&
      (groups[0]! & 0xffc0) !== 0xfe80 &&
      inetNtop6(groups) === text
    );
  }
  return false;
}

export type ParsedProxies =
  | { readonly ok: true; readonly addresses: readonly string[] | null }
  | { readonly ok: false };

/** Absent, empty or whitespace-only means no proxy is trusted. Any other malformed value is refused. */
export function parseTrustedTlsProxies(raw: string | undefined): ParsedProxies {
  if (raw === undefined || raw.trim() === "") {
    return { ok: true, addresses: null };
  }
  if (raw.length > MAX_RAW_PROXIES_LENGTH || hasControlChar(raw)) {
    return { ok: false };
  }
  const items = raw.split(",");
  if (items.length > RUNNER_MAX_TRUSTED_PROXIES) {
    return { ok: false };
  }
  const seen = new Set<string>();
  for (const item of items) {
    if (item !== item.trim() || !isCanonicalPeerAddress(item) || seen.has(item)) {
      return { ok: false };
    }
    seen.add(item);
  }
  return { ok: true, addresses: [...seen] };
}

function reset(): void {
  configureTrustedTlsProxies(null);
  configureRunnerCredentialPort(null);
  configureJobTokenVerifierPort(null);
}

/**
 * The one startup entry for runner operator configuration. Any refusal leaves proxies and the
 * credential port unset. The job-token verifier is configured only together with the digest file port.
 */
export function configureRunnerFromEnv(env: Record<string, string | undefined>): RunnerConfigResult {
  reset();
  const proxies = parseTrustedTlsProxies(env.FLEET_RUNNER_TRUSTED_PROXIES);
  if (!proxies.ok) {
    return { ok: false, reason: `invalid ${RUNNER_TRUSTED_PROXIES_ENV}` };
  }
  const digestPath = env.FLEET_RUNNER_DIGEST_FILE;
  if (digestPath !== undefined && digestPath !== "") {
    // The exact string is validated and handed to the adapter: no trim, resolve or normalize.
    if (
      digestPath.trim() === "" ||
      digestPath !== digestPath.trim() ||
      digestPath.length > MAX_DIGEST_PATH_LENGTH ||
      hasControlChar(digestPath) ||
      !digestPath.startsWith("/") ||
      !readRunnerDigestFile(digestPath).ok
    ) {
      return { ok: false, reason: `invalid ${RUNNER_DIGEST_FILE_ENV}` };
    }
  }
  if (proxies.addresses !== null && !configureTrustedTlsProxies([...proxies.addresses]).ok) {
    reset();
    return { ok: false, reason: `invalid ${RUNNER_TRUSTED_PROXIES_ENV}` };
  }
  if (digestPath !== undefined && digestPath !== "") {
    configureRunnerCredentialPort(createDigestFileCredentialPort(digestPath));
    configureJobTokenVerifierPort(createJobTokenVerifier());
  }
  return { ok: true };
}
