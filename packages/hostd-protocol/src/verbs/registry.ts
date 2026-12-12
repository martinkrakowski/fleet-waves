import type { DecodeResult } from '../errors.js';
import { decodeGateListArgs, decodeGateListResult, decodeGatePollArgs, decodeGatePollResult } from './gate-read.js';
import { decodeGateStartArgs, decodeGateStartResult } from './gate-start.js';
import { decodeHostProbeArgs, decodeHostProbeResult } from './host-probe.js';
import { decodeWorktreeInspectArgs, decodeWorktreeInspectResult } from './worktree-inspect.js';

export type VerbClass = 'read' | 'write';

export const VERB_NAMES = ['host.probe', 'worktree.inspect', 'gate.poll', 'gate.list', 'gate.start'] as const;
export type VerbName = (typeof VERB_NAMES)[number];

export interface VerbDefinition {
  readonly name: VerbName;
  readonly verbClass: VerbClass;
  readonly decodeArgs: (input: unknown) => DecodeResult<unknown>;
  readonly decodeResult: (input: unknown) => DecodeResult<unknown>;
}

const DEFINITIONS: readonly VerbDefinition[] = [
  { name: 'host.probe', verbClass: 'read', decodeArgs: decodeHostProbeArgs, decodeResult: decodeHostProbeResult },
  {
    name: 'worktree.inspect',
    verbClass: 'read',
    decodeArgs: decodeWorktreeInspectArgs,
    decodeResult: decodeWorktreeInspectResult,
  },
  // `gate.poll` kills the overdue job's process group and writes the
  // `timed-out` marker, so it is classed write and never runs as a leased job.
  { name: 'gate.poll', verbClass: 'write', decodeArgs: decodeGatePollArgs, decodeResult: decodeGatePollResult },
  { name: 'gate.list', verbClass: 'read', decodeArgs: decodeGateListArgs, decodeResult: decodeGateListResult },
  { name: 'gate.start', verbClass: 'write', decodeArgs: decodeGateStartArgs, decodeResult: decodeGateStartResult },
];

export const VERB_REGISTRY: ReadonlyMap<string, VerbDefinition> = new Map(
  DEFINITIONS.map((definition) => [definition.name, definition]),
);

export function lookupVerb(name: unknown): VerbDefinition | undefined {
  return typeof name === 'string' ? VERB_REGISTRY.get(name) : undefined;
}
