import {
  FrameDecoder,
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

export interface SessionOptions {
  readonly input: AsyncIterable<Uint8Array>;
  readonly output: { write(chunk: Uint8Array): unknown };
  readonly config: ConfigLoadResult;
  readonly handlers: ReadonlyMap<string, VerbHandler>;
  readonly audit: AuditLog;
  readonly agentVersion: string;
  readonly maxInFlight?: number;
}

type Outcome = 'ok' | HostdErrorCode;

interface Encoded {
  readonly outcome: Outcome;
  readonly bytes: Uint8Array;
}

const DEFAULT_MAX_IN_FLIGHT = 16;
const PROBE_VERB = 'host.probe';

function encodeResponse(id: string, outcome: Outcome, result?: JsonObject): Encoded | undefined {
  try {
    const frame = outcome === 'ok' ? { v: 1, id, ok: true, result } : { v: 1, id, ok: false, error: { code: outcome } };
    return { outcome, bytes: encodeFrame(frame) };
  } catch {
    return outcome === 'internal' ? undefined : encodeResponse(id, 'internal');
  }
}

export async function runSession(options: SessionOptions): Promise<0 | 1> {
  const { input, output, config, handlers, audit, agentVersion } = options;
  const maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
  const decoder = new FrameDecoder();
  const inFlight = new Set<string>();
  const tasks = new Set<Promise<void>>();
  const verbs = [...handlers.keys()].filter((verb) => VERB_REGISTRY.has(verb));
  let ended = false;

  const write = (bytes: Uint8Array | undefined): void => {
    if (!ended && bytes !== undefined) output.write(bytes);
  };

  const refuse = (id: string, code: HostdErrorCode): void => {
    write(encodeResponse(id, code)?.bytes);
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
      write(encoded?.bytes);
    } else {
      refuse(request.id, 'internal');
    }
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
    const decoded = decodeRequest(frame);
    const frameId = frame['id'];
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
    const args = definition.decodeArgs(request.args);
    if (!args.ok) {
      track(() => conclude(request, 'invalid-args'));
      return true;
    }
    inFlight.add(request.id);
    track(() => execute(request, definition, handler, args.value));
    return true;
  };

  output.write(encodeFrame({ hello: 'fleet-hostd', protocol: 1, agent: agentVersion, verbs }));

  try {
    for await (const chunk of input) {
      const result = decoder.push(chunk);
      if (result.error !== undefined) {
        ended = true;
        return 1;
      }
      for (const frame of result.frames) {
        if (!handleFrame(frame)) {
          ended = true;
          return 1;
        }
      }
    }
  } catch {
    ended = true;
    return 1;
  }

  await Promise.all(tasks);
  ended = true;
  return 0;
}
