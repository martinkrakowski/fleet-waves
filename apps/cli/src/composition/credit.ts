/**
 * The conductor's optional real-credit floor (SPEND-1B).
 *
 * `FLEET_CREDIT_FLOOR_USD` turns the check on: absent or empty leaves the
 * conductor exactly as it was. A malformed, non-positive or out-of-range floor
 * fails closed, and so does a valid floor without a usable key-proxy endpoint:
 * the conductor halts instead of dispatching blind.
 *
 * The balance itself is read by the infrastructure adapter (the only place in
 * the platform that performs that network call); this module resolves the
 * operator's configuration and wires the adapter, so it performs no I/O.
 */
import {
  CREDIT_PROXY_BASE_URL_VAR,
  ProxyCreditProbeAdapter,
  resolveCreditProxyBaseUrl,
} from '@fleet/work-execution';

/** The operator variable naming the dollar floor below which dispatch halts. */
export const CREDIT_FLOOR_USD_VAR = 'FLEET_CREDIT_FLOOR_USD';

/** The largest floor the conductor accepts, in dollars. */
export const CREDIT_FLOOR_MAX_USD = 10_000;

/** The environment the credit floor and the key proxy are read from. */
export type CreditEnvironment = Readonly<Record<string, string | undefined>>;

export type CreditFloorParseResult =
  | { readonly state: 'absent' }
  | { readonly state: 'invalid' }
  | { readonly state: 'valid'; readonly minUsd: number };

/** The resolved floor: the dollar floor and the probe that reads the balance. */
export interface CreditFloorOption {
  readonly minUsd: number;
  readonly readCredit: (
    timeoutMs: number,
  ) => Promise<{ readonly usd: number } | { readonly unavailable: true }>;
  /** The configuration is invalid; the pass fails closed instead of reading a balance. */
  readonly configError?: true;
}

/** Parse the configured dollar floor. Absent or empty leaves the check off; every other invalid value fails closed. */
export function parseCreditFloorUsd(raw: string | undefined): CreditFloorParseResult {
  if (raw === undefined || raw === '') {
    return { state: 'absent' };
  }
  if (!/^\d+(?:\.\d+)?$/.test(raw)) {
    return { state: 'invalid' };
  }
  const minUsd = Number(raw);
  if (!Number.isFinite(minUsd) || minUsd <= 0 || minUsd > CREDIT_FLOOR_MAX_USD) {
    return { state: 'invalid' };
  }
  return { state: 'valid', minUsd };
}

/**
 * The credit probe over the operator's key proxy; absent without a usable
 * endpoint, so a caller can tell "no proxy configured" from "a proxy to read".
 */
export function composeCreditProbe(env: CreditEnvironment): ProxyCreditProbeAdapter | undefined {
  const baseUrl = resolveCreditProxyBaseUrl(env[CREDIT_PROXY_BASE_URL_VAR]);
  return baseUrl === undefined ? undefined : new ProxyCreditProbeAdapter({ baseUrl });
}

/**
 * The optional pass credit floor from the operator environment. The returned
 * option never exposes the proxy URL; an invalid floor or a missing or unsafe
 * proxy URL is an explicit configuration error and fails closed.
 */
export function composeCreditFloor(env: CreditEnvironment): CreditFloorOption | undefined {
  const parsed = parseCreditFloorUsd(env[CREDIT_FLOOR_USD_VAR]);
  if (parsed.state === 'absent') {
    return undefined;
  }
  if (parsed.state === 'invalid') {
    return { minUsd: Number.NaN, readCredit: async () => ({ unavailable: true }), configError: true };
  }
  const probe = composeCreditProbe(env);
  if (probe === undefined) {
    return { minUsd: parsed.minUsd, readCredit: async () => ({ unavailable: true }), configError: true };
  }
  return { minUsd: parsed.minUsd, readCredit: (timeoutMs) => probe.readCredit(timeoutMs) };
}
