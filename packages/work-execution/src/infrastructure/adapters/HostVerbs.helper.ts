/**
 * The typed-verb capability: an executor that can ask the host agent to run a
 * named verb, beside the argv transport of `CommandExecutorPort`.
 */

import type { HostdErrorCode, JsonObject, VerbName } from '@fleet/hostd-protocol';

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import { HostdExecutor } from './HostdExecutor.adapter.js';

/** The channel to the host agent failed; nothing is known about the verb's outcome. */
export interface HostVerbTransportFailure {
  readonly ok: false;
  readonly kind: 'transport';
  readonly reason: string;
}

/** A decoded result, a typed refusal from the agent, or a transport failure. */
export type HostVerbResult =
  | { readonly ok: true; readonly result: JsonObject }
  | { readonly ok: false; readonly kind: 'refusal'; readonly code: HostdErrorCode }
  | HostVerbTransportFailure;

/** The host agent setting that routes a verb: `shadow` compares it with ssh, `on` answers from it. */
export type HostdVerbMode = 'shadow' | 'on';

export interface HostVerbs {
  readonly mode: HostdVerbMode;
  verb(name: VerbName, args: JsonObject): Promise<HostVerbResult>;
  close(): Promise<void>;
}

/** The executor's typed-verb capability, or `undefined` when it has none. */
export function hostVerbsOf(executor: CommandExecutorPort | unknown): HostVerbs | undefined {
  try {
    return executor instanceof HostdExecutor ? executor : undefined;
  } catch {
    return undefined;
  }
}
