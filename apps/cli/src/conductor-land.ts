/**
 * `fleet-v2 conductor land adopt --pr <n> --tier <0|1|2> --adopter <id>
 * (--dry-run | --shadow) [--owner-ok <flag,reference,iso>...]`: evaluates
 * whether one reviewed, non-conducted pull request may be taken into the
 * landing path and, with `--shadow`, records the observation. It never
 * enqueues, labels, comments or merges and holds no forge write client.
 * `--shadow` is refused unless the repository's merge policy says
 * `landAdoption` is `shadow` or `live`, read on every call. Prints one JSON
 * line of codes and numbers (never receipt text, paths or approval text).
 * Exit 0 only for a clean dry-run verdict or a saved shadow record; 1 any
 * refusal, unknown or already-adopted answer; 2 usage.
 */

import { types } from 'node:util';

import type { IsProxy } from '@fleet/shared';
import {
  AdoptLandingUseCase,
  LAND_OWNER_OK_FLAGS,
  LandAdoptionFileRepositoryAdapter,
  type AdoptLandingDeps,
  type AdoptLandingMode,
  type AdoptLandingResult,
  type LandOwnerOk,
  type LandOwnerOkFlag,
  type LandTier,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import { forgeRepositoryOf } from './conductor-premerge-carry.js';
import { landCompareCommand, type LandCompareDeps } from './conductor-land-compare.js';
import {
  landRepositoryDigest,
  unavailableLandCarry,
  unavailableLandMeta,
  unavailableLandReceipt,
  unboundRestrictedPaths,
} from './conductor-land-ports.js';
import type { CliIo } from './index.js';

const LAND_USAGE = `Usage: fleet-v2 conductor land adopt --pr <n> --tier <0|1|2> --adopter <id> (--dry-run | --shadow) [--owner-ok <flag,reference,iso>...]
  Evaluates one pull request for the landing path. --dry-run writes nothing. --shadow records one
  adoption observation, only while the repository's merge policy sets landAdoption to shadow or live.
  Neither enqueues, labels, comments or merges. Prints a JSON line; exit 0 ok or saved, 1 refused
  or unknown, 2 usage.`;

const MAX_OWNER_OK = 8;
const REFERENCE = /^[A-Za-z0-9._:-]{1,64}$/;
const ADOPTER = /^[A-Za-z0-9._:-]{1,64}$/;
const DEADLINE_MS = 60_000;
const VALUE_FLAGS = ['--pr', '--tier', '--adopter', '--owner-ok'] as const;

export { landRepositoryDigest };

export interface LandAdoptFlags {
  readonly pr: number;
  readonly tier: LandTier;
  readonly adopter: string;
  readonly mode: AdoptLandingMode;
  readonly ownerOk: readonly LandOwnerOk[];
}

/** Test seams; production binds the unavailable fact ports and the real stores. */
export interface LandCommandDeps {
  readonly meta?: AdoptLandingDeps['meta'];
  readonly receipt?: AdoptLandingDeps['receipt'];
  readonly carry?: AdoptLandingDeps['carry'];
  readonly repository?: AdoptLandingDeps['repository'];
  readonly readRestrictedPaths?: AdoptLandingDeps['readRestrictedPaths'];
  readonly isProxy?: IsProxy;
  /** Seams of `land compare`. */
  readonly compare?: LandCompareDeps;
}

function usageError(io: CliIo, message: string): null {
  io.stderr(`${message}\n${LAND_USAGE}\n${CONDUCTOR_HELP}\n`);
  return null;
}

function splitFlag(token: string): { name: string; inline: string | undefined } {
  const eq = token.indexOf('=');
  return eq === -1 ? { name: token, inline: undefined } : { name: token.slice(0, eq), inline: token.slice(eq + 1) };
}

function readOwnerOk(text: string): LandOwnerOk | null {
  const parts = text.split(',');
  if (parts.length !== 3) return null;
  const [flag, reference, dateIso] = parts as [string, string, string];
  if (!(LAND_OWNER_OK_FLAGS as readonly string[]).includes(flag) || !REFERENCE.test(reference) || dateIso.length === 0 || dateIso.length > 40) {
    return null;
  }
  return { flag: flag as LandOwnerOkFlag, reference, dateIso };
}

/** The flag reader; a usage message on stderr and `null` for anything unusual. `--live` is not available. */
export function readLandAdoptFlags(argv: readonly string[], io: CliIo): LandAdoptFlags | null {
  const values: { pr?: string; tier?: string; adopter?: string } = {};
  const ownerOk: LandOwnerOk[] = [];
  let dryRun = false;
  let shadow = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    const { name, inline } = splitFlag(token);
    if (name === '--dry-run' || name === '--shadow') {
      if (inline !== undefined) return usageError(io, `conductor land adopt: ${name} takes no value`);
      if ((name === '--dry-run' && dryRun) || (name === '--shadow' && shadow)) {
        return usageError(io, `conductor land adopt: ${name} given more than once`);
      }
      if (name === '--dry-run') dryRun = true; else shadow = true;
      continue;
    }
    if (name === '--live') return usageError(io, 'conductor land adopt --live is not available');
    if (!(VALUE_FLAGS as readonly string[]).includes(name)) {
      return usageError(
        io,
        token.startsWith('--') ? 'conductor land adopt: unknown or unsupported flag' : 'conductor land adopt takes no positional arguments',
      );
    }
    let value = inline;
    if (value === undefined) {
      index += 1;
      value = argv[index];
      if (value === undefined || value.startsWith('--')) return usageError(io, `conductor land adopt: ${name} requires a value`);
    }
    if (name === '--owner-ok') {
      const entry = readOwnerOk(value);
      if (entry === null || ownerOk.length >= MAX_OWNER_OK) {
        return usageError(io, 'conductor land adopt: --owner-ok takes <flag,reference,iso> (at most 8)');
      }
      ownerOk.push(entry);
      continue;
    }
    const key = name === '--pr' ? 'pr' : name === '--tier' ? 'tier' : 'adopter';
    if (values[key] !== undefined) return usageError(io, `conductor land adopt: ${name} given more than once`);
    values[key] = value;
  }
  if (dryRun === shadow) return usageError(io, 'conductor land adopt takes exactly one of --dry-run or --shadow');
  if (values.pr === undefined || !/^[1-9][0-9]*$/.test(values.pr) || !Number.isSafeInteger(Number(values.pr))) {
    return usageError(io, 'conductor land adopt requires --pr <positive integer>');
  }
  if (values.tier !== '0' && values.tier !== '1' && values.tier !== '2') {
    return usageError(io, 'conductor land adopt requires --tier 0, 1 or 2');
  }
  if (values.adopter === undefined || !ADOPTER.test(values.adopter)) {
    return usageError(io, 'conductor land adopt requires --adopter <1-64 characters of A-Za-z0-9._:->');
  }
  return {
    pr: Number(values.pr),
    tier: Number(values.tier) as LandTier,
    adopter: values.adopter,
    mode: shadow ? 'shadow' : 'dry-run',
    ownerOk,
  };
}

/** What the use case's answer prints: ids, booleans and closed codes only. */
function printable(result: AdoptLandingResult, key: { repositoryDigest: string; pullRequest: number }): Record<string, unknown> {
  switch (result.outcome) {
    case 'verdict':
      return result.verdict.ok
        ? { outcome: 'verdict', ok: true, wrote: false }
        : { outcome: 'verdict', ok: false, reasons: result.verdict.reasons, wrote: false };
    case 'saved':
    case 'exists':
      return { outcome: result.outcome, pullRequest: key.pullRequest, mode: 'shadow', wrote: result.wrote };
    default:
      return { outcome: 'refused', reason: result.reason, wrote: false };
  }
}

/** Exit 0 only for a clean verdict or a saved record: `exists` and an `already-adopted` verdict both exit 1. */
function exitFor(result: AdoptLandingResult, mode: AdoptLandingMode): number {
  if (result.outcome === 'verdict') return result.verdict.ok && mode === 'dry-run' ? 0 : 1;
  return result.outcome === 'saved' ? 0 : 1;
}

/** The repository's `landAdoption` mode, read now: `off` for absent, and `null` for any unreadable policy. */
async function readLandAdoptionMode(
  runtime: FleetCliRuntime,
  repository: { readonly owner: string; readonly repo: string },
): Promise<'off' | 'shadow' | 'live' | null> {
  try {
    const answer = await runtime.daemon.mergePolicy.readMergePolicy();
    if (answer.outcome !== 'known') return null;
    const entry = answer.repositories.find((candidate) => candidate.owner === repository.owner && candidate.repo === repository.repo);
    if (entry === undefined) return null;
    return entry.landAdoption ?? 'off';
  } catch {
    return null;
  }
}

/** `fleet-v2 conductor land <subcommand>`: `adopt` and the read-only `compare`. */
export async function landCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
  deps: LandCommandDeps = {},
): Promise<number> {
  const subcommand = argv[0] ?? '';
  if (subcommand === 'compare') {
    return await landCompareCommand(argv.slice(1), io, runtime, options, deps.compare);
  }
  if (subcommand !== 'adopt') {
    io.stderr(`Unknown conductor land subcommand: ${subcommand === '' ? '(none)' : subcommand}\n${LAND_USAGE}\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const flags = readLandAdoptFlags(argv.slice(1), io);
  if (flags === null) return 2;
  if (options.stateDir === undefined) {
    io.stderr(`conductor land adopt needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${LAND_USAGE}\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const emit = (value: Record<string, unknown>, code: number): number => {
    io.stdout(`${JSON.stringify(value)}\n`);
    return code;
  };
  const repository = forgeRepositoryOf(runtime.installation);
  if (repository === undefined) return emit({ outcome: 'refused', reason: 'repository-unknown', wrote: false }, 1);
  if (flags.mode === 'shadow') {
    const policy = await readLandAdoptionMode(runtime, repository);
    if (policy !== 'shadow' && policy !== 'live') {
      return emit({ outcome: 'refused', reason: policy === null ? 'policy-unreadable' : 'land-adoption-off', wrote: false }, 1);
    }
  }
  const isProxy: IsProxy = deps.isProxy ?? ((value) => types.isProxy(value));
  const nowIso = options.now !== undefined ? options.now() : new Date().toISOString();
  const key = { repositoryDigest: landRepositoryDigest(repository), pullRequest: flags.pr };
  // Built here, per call: composing the runtime creates no store directory and reads no policy.
  const store = deps.repository ?? new LandAdoptionFileRepositoryAdapter({
    stateDir: options.stateDir,
    isProxy,
    readOnly: flags.mode === 'dry-run',
  });
  const useCase = new AdoptLandingUseCase({
    meta: deps.meta ?? unavailableLandMeta,
    receipt: deps.receipt ?? unavailableLandReceipt,
    carry: deps.carry ?? unavailableLandCarry,
    halt: runtime.conductor.halt,
    killallTrainPause: runtime.daemon.killallTrainPause,
    repository: store,
    readRestrictedPaths: deps.readRestrictedPaths ?? unboundRestrictedPaths,
    isProxy,
  });
  let result: AdoptLandingResult;
  try {
    result = await useCase.adopt({
      ...key,
      mode: flags.mode,
      tier: flags.tier,
      ownerOk: flags.ownerOk,
      adopter: flags.adopter,
      nowIso,
      deadlineIso: new Date(Date.parse(nowIso) + DEADLINE_MS).toISOString(),
    });
  } catch {
    return emit({ outcome: 'refused', reason: 'unreadable', wrote: false }, 1);
  }
  return emit(printable(result, key), exitFor(result, flags.mode));
}
