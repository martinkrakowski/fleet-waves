import {
  VERB_REGISTRY,
  decodeRequest,
  encodeFrame,
  lookupVerb,
  type HostdErrorCode,
  type HostdRequest,
  type JsonObject,
  type VerbDefinition,
} from '@fleet/hostd-protocol';
import { argsDigest, type AuditLog } from './audit-log.js';
import type { ConfigLoadResult } from './config.js';
import { createStdioTransport, type StdioTransportOptions } from './stdio-transport.js';
import type { HostdTransport } from './transport.js';

/**
 * The outcome a verb handler produces: either a decoded-JSON result the
 * session re-validates against the verb's result schema, or a typed refusal
 * carrying one closed-set error code that is answered as-is and audited.
 */
export type VerbHandlerOutcome =
  | { readonly ok: true; readonly result: JsonObject }
  | { readonly ok: false; readonly code: HostdErrorCode };

export interface VerbHandler {
  handle(args: unknown): VerbHandlerOutcome | Promise<VerbHandlerOutcome>;
}

interface SessionCommonOptions {
  readonly config: ConfigLoadResult;
  readonly handlers: ReadonlyMap<string, VerbHandler>;
  readonly audit: AuditLog;
  readonly agentVersion: string;
  readonly maxInFlight?: number;
  readonly hostState?: { highestEpoch: number };
}

/** A session runs over a given transport, or over a byte input and output framed as stdio. */
export type SessionOptions = SessionCommonOptions & (StdioTransportOptions | { readonly transport: HostdTransport });

type Outcome = 'ok' | HostdErrorCode;

interface Encoded {
  readonly outcome: Outcome;
  readonly frame: Record<string, unknown>;
}

const DEFAULT_MAX_IN_FLIGHT = 16;
const PROBE_VERB = 'host.probe';

function encodeResponse(id: string, outcome: Outcome, result?: JsonObject): Encoded | undefined {
  try {
    const frame = outcome === 'ok' ? { v: 1, id, ok: true, result } : { v: 1, id, ok: false, error: { code: outcome } };
    // Encoded here to prove it can be, so the audit records what is answered.
    encodeFrame(frame);
    return { outcome, frame };
  } catch {
    return outcome === 'internal' ? undefined : encodeResponse(id, 'internal');
  }
}

export async function runSession(options: SessionOptions): Promise<0 | 1> {
  const { config, handlers, audit, agentVersion } = options;
  const transport =
    'transport' in options ? options.transport : createStdioTransport({ input: options.input, output: options.output });
  const maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
  const hostState = options.hostState ?? { highestEpoch: -1 };
  const inFlight = new Set<string>();
  const tasks = new Set<Promise<void>>();
  const verbs = [...handlers.keys()].filter((verb) => VERB_REGISTRY.has(verb));
  let ended = false;

  const respond = (id: string, encoded: Encoded | undefined): void => {
    if (ended || encoded === undefined) return;
    transport.send(encoded.frame);
  };

  const refuse = (id: string, code: HostdErrorCode): void => {
    respond(id, encodeResponse(id, code));
  };

  const track = (task: () => Promise<void>): void => {
    const running: Promise<void> = task()
      .catch(() => undefined)
      .finally(() => tasks.delete(running));
    tasks.add(running);
  };

  const conclude = async (request: HostdRequest, outcome: Outcome, result?: JsonObject): Promise<void> => {
    const encoded = encodeResponse(request.id, outcome, result);
    const recorded = await audit.record({
      id: request.id,
      verb: request.verb,
      epoch: request.epoch,
      argsDigest: argsDigest(request.args),
      outcome: encoded?.outcome ?? 'internal',
    });
    if (recorded.ok) {
      respond(request.id, encoded);
    } else {
      refuse(request.id, 'internal');
    }
  };

  // A refused request is still audited, so it occupies an in-flight slot until
  // its audit settles; past the limit the usual `busy` refusal answers instead.
  const auditRefusal = (request: HostdRequest, outcome: Outcome): void => {
    inFlight.add(request.id);
    track(async () => {
      try {
        await conclude(request, outcome);
      } finally {
        inFlight.delete(request.id);
      }
    });
  };

  const execute = async (
    request: HostdRequest,
    definition: VerbDefinition,
    handler: VerbHandler,
    args: unknown,
  ): Promise<void> => {
    try {
      let outcome: Outcome = 'internal';
      let result: JsonObject | undefined;
      try {
        const produced = await handler.handle(args);
        if (!produced.ok) {
          outcome = produced.code;
        } else if (definition.decodeResult(produced.result).ok) {
          outcome = 'ok';
          result = produced.result;
        }
      } catch {
        outcome = 'internal';
      }
      await conclude(request, outcome, result);
    } finally {
      inFlight.delete(request.id);
    }
  };

  const handleFrame = (frame: Record<string, unknown>): boolean => {
    // A transport is not trusted to have yielded a readable object.
    if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) return false;
    let frameId: unknown;
    try {
      frameId = frame['id'];
    } catch {
      return false;
    }
    const decoded = decodeRequest(frame);
    if (!decoded.ok) {
      if (typeof frameId !== 'string') return false;
      refuse(frameId, decoded.code === 'unsupported-version' ? 'unsupported-version' : 'invalid-args');
      return true;
    }
    const request = decoded.value;
    if (inFlight.has(request.id)) {
      refuse(request.id, 'invalid-args');
      return true;
    }
    if (inFlight.size >= maxInFlight) {
      refuse(request.id, 'busy');
      return true;
    }
    if (!config.ok && request.verb !== PROBE_VERB) {
      refuse(request.id, 'not-registered');
      return true;
    }
    const definition = lookupVerb(request.verb);
    const handler = handlers.get(request.verb);
    if (definition === undefined || handler === undefined) {
      refuse(request.id, 'unknown-verb');
      return true;
    }
    const stateValid = Number.isSafeInteger(hostState.highestEpoch) && hostState.highestEpoch >= -1;
    if (definition.verbClass === 'write' && !stateValid) {
      auditRefusal(request, 'internal');
      return true;
    }
    if (definition.verbClass === 'write' && request.epoch < hostState.highestEpoch) {
      auditRefusal(request, 'stale-epoch');
      return true;
    }
    const args = definition.decodeArgs(request.args);
    if (!args.ok) {
      auditRefusal(request, 'invalid-args');
      return true;
    }
    if (stateValid) hostState.highestEpoch = Math.max(hostState.highestEpoch, request.epoch);
    inFlight.add(request.id);
    track(() => execute(request, definition, handler, args.value));
    return true;
  };

  const close = async (): Promise<void> => {
    ended = true;
    try {
      await transport.close();
    } catch {
      // A failing close does not change how the session ended.
    }
  };

  // A failing hello rejects, so the caller reports the start failure.
  transport.send({ hello: 'fleet-hostd', protocol: 1, agent: agentVersion, verbs });
  try {
    for await (const frame of transport.receive()) {
      if (!handleFrame(frame)) {
        // Set before leaving the loop, so nothing is sent while the iterator unwinds.
        ended = true;
        break;
      }
    }
  } catch {
    ended = true;
  }

  // `ended` is already set exactly when the stream did not finish cleanly.
  if (ended) {
    await close();
    return 1;
  }
  await Promise.all(tasks);
  await close();
  return 0;
}
