import { readWebClientApiToken } from "../../lib/api-client";
import {
  createEndpointReader,
  type LiveEndpointResult,
  type LiveEndpointSource,
} from "../../lib/api/transport";
import { NOT_CONFIGURED_REASON } from "../attempt/live";
import { parseTokenListEnvelope, type TokenListItem } from "./tokens-view";

export type { TokenListItem } from "./tokens-view";

const DEFAULT_TIMEOUT_MS = 10_000;

export type TokenEndpointReader = (
  path: string,
  fallback: null,
) => Promise<LiveEndpointResult<unknown>>;

export interface ListedTokensData {
  readonly view: "listed";
  readonly tokens: readonly TokenListItem[];
  readonly source: LiveEndpointSource;
  readonly fallbackReason: string | null;
  readonly observedAtIso: string;
}

export interface NotConfiguredTokensData {
  readonly view: "not-configured";
  readonly source: LiveEndpointSource;
  readonly fallbackReason: string | null;
  readonly observedAtIso: string;
}

export interface UnavailableTokensData {
  readonly view: "unavailable";
  readonly source: LiveEndpointSource;
  readonly fallbackReason: string | null;
  readonly observedAtIso: string;
}

export interface ErrorTokensData {
  readonly view: "error";
  readonly reason: string;
  readonly source: LiveEndpointSource;
  readonly fallbackReason: string | null;
  readonly observedAtIso: string;
}

export interface QueryRefusedTokensData {
  readonly view: "query-refused";
  readonly source: "local";
  readonly fallbackReason: string;
  readonly observedAtIso: string;
}

export type TokensData =
  | ListedTokensData
  | NotConfiguredTokensData
  | UnavailableTokensData
  | ErrorTokensData
  | QueryRefusedTokensData;

function createDefaultReader(): TokenEndpointReader {
  const baseUrl =
    (process.env.FLEET_API_URL ?? process.env.NEXT_PUBLIC_FLEET_API_URL)?.trim() ?? "";
  const read = createEndpointReader({
    baseUrl,
    fetchImpl: globalThis.fetch.bind(globalThis),
    timeoutMs: DEFAULT_TIMEOUT_MS,
    token: readWebClientApiToken(),
  });
  return (path, fallback) => read(path, fallback);
}

function observedAt(now: () => Date): string {
  try {
    const value = now().toISOString();
    if (value.length > 0) {
      return value;
    }
  } catch {
    // A broken clock must not turn a refused read into a successful one.
  }
  return new Date().toISOString();
}

function isEndpointResult(value: unknown): value is LiveEndpointResult<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "source" in value &&
    (value.source === "api" || value.source === "fixture-fallback")
  );
}

export async function loadTokens(
  reader: TokenEndpointReader = createDefaultReader(),
  now: () => Date = () => new Date(),
): Promise<TokensData> {
  const observedAtIso = observedAt(now);
  let endpoint: LiveEndpointResult<unknown>;
  try {
    endpoint = await reader("/v1/tokens", null);
  } catch {
    return {
      view: "error",
      reason: "the api boundary could not be read",
      source: "fixture-fallback",
      fallbackReason: "the api boundary could not be read",
      observedAtIso,
    };
  }
  if (!isEndpointResult(endpoint)) {
    return {
      view: "error",
      reason: "the api boundary returned an unexpected token list answer",
      source: "fixture-fallback",
      fallbackReason: "the api boundary returned an unexpected token list answer",
      observedAtIso,
    };
  }

  if (endpoint.status === 404 || endpoint.status === 501) {
    return {
      view: "unavailable",
      source: endpoint.source,
      fallbackReason:
        endpoint.fallbackReason ?? `api boundary returned ${endpoint.status} for /v1/tokens`,
      observedAtIso,
    };
  }
  if (endpoint.source === "fixture-fallback") {
    if (endpoint.fallbackReason === NOT_CONFIGURED_REASON) {
      return {
        view: "not-configured",
        source: endpoint.source,
        fallbackReason: endpoint.fallbackReason,
        observedAtIso,
      };
    }
    const reason =
      endpoint.fallbackReason ?? "the api boundary did not return a token list";
    return {
      view: "error",
      reason,
      source: endpoint.source,
      fallbackReason: endpoint.fallbackReason,
      observedAtIso,
    };
  }

  const parsed = parseTokenListEnvelope(endpoint.data);
  if (parsed.outcome !== "ok") {
    return {
      view: "error",
      reason: parsed.reason,
      source: endpoint.source,
      fallbackReason: endpoint.fallbackReason,
      observedAtIso,
    };
  }
  return {
    view: "listed",
    tokens: parsed.tokens,
    source: endpoint.source,
    fallbackReason: endpoint.fallbackReason,
    observedAtIso,
  };
}

export function queryRefusedData(now: () => Date = () => new Date()): QueryRefusedTokensData {
  return {
    view: "query-refused",
    source: "local",
    fallbackReason: "the token list query was refused",
    observedAtIso: observedAt(now),
  };
}
