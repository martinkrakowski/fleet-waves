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

import { underlyingModelFamily } from '@fleet/installation';
import type { IsProxy } from '@fleet/shared';
import {
  AdoptLandingUseCase,
  LAND_OWNER_OK_FLAGS,
  GhLandPullRequestMetaReadAdapter,
  LandAdoptionFileRepositoryAdapter,
  isZonedIsoDateTime,
  type AdoptLandingDeps,
  type AdoptLandingMode,
  type AdoptLandingResult,
  type LandOwnerOk,
  type LandOwnerOkFlag,
  type LandTier,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import { runGhSubprocess } from './composition/subprocess.js';
import { forgeRepositoryOf } from './conductor-premerge-carry.js';
import { createLandCarryVerdictPort } from './conductor-land-carry.js';
import { landCompareCommand, type LandCompareDeps } from './conductor-land-compare.js';
import { landRepositoryDigest } from './conductor-land-ports.js';
import { createLandReceiptHeadPort } from './conductor-land-receipt.js';
import { createLandRestrictedPathsReader } from './conductor-land-restricted.js';
import { GH_BINARY_CANDIDATES } from './gh-binary.js';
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
  /** The environment the receipt directory is read from, once; production passes `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Test seam for the read-only `gh` runner the meta binding uses; production runs the reviewed subprocess. */
  readonly runGh?: (args: readonly string[], timeoutMs?: number) => ReturnType<typeof runGhSubprocess>;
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
  if (!(LAND_OWNER_OK_FLAGS as readonly string[]).includes(flag) || !REFERENCE.test(reference) || !isZonedIsoDateTime(dateIso)) {
    return null;
  }
  return { flag: flag as LandOwnerOkFlag, reference, dateIso };
}

interface RawLandFlags {
  pr?: string;
  tier?: string;
  adopter?: string;
  dryRun: boolean;
  shadow: boolean;
  readonly ownerOk: LandOwnerOk[];
}

/** One flag token (and its value) folded into `raw`; a usage message, or `null` when it was accepted. */
function takeLandFlag(raw: RawLandFlags, argv: readonly string[], index: number): { message: string | null; next: number } {
  const token = argv[index] as string;
  const { name, inline } = splitFlag(token);
  if (name === '--dry-run' || name === '--shadow') {
    const seen = name === '--dry-run' ? raw.dryRun : raw.shadow;
    if (inline !== undefined) return { message: `conductor land adopt: ${name} takes no value`, next: index };
    if (seen) return { message: `conductor land adopt: ${name} given more than once`, next: index };
    if (name === '--dry-run') raw.dryRun = true; else raw.shadow = true;
    return { message: null, next: index };
  }
  if (name === '--live') return { message: 'conductor land adopt --live is not available', next: index };
  if (!(VALUE_FLAGS as readonly string[]).includes(name)) {
    return {
      message: token.startsWith('--') ? 'conductor land adopt: unknown or unsupported flag' : 'conductor land adopt takes no positional arguments',
      next: index,
    };
  }
  let value = inline;
  let next = index;
  if (value === undefined) {
    next = index + 1;
    value = argv[next];
    if (value === undefined || value.startsWith('--')) return { message: `conductor land adopt: ${name} requires a value`, next };
  }
  if (name === '--owner-ok') {
    const entry = readOwnerOk(value);
    if (entry === null || raw.ownerOk.length >= MAX_OWNER_OK) {
      return { message: 'conductor land adopt: --owner-ok takes <flag,reference,iso> with a valid date (at most 8)', next };
    }
    raw.ownerOk.push(entry);
    return { message: null, next };
  }
  const key = name === '--pr' ? 'pr' : name === '--tier' ? 'tier' : 'adopter';
  if (raw[key] !== undefined) return { message: `conductor land adopt: ${name} given more than once`, next };
  raw[key] = value;
  return { message: null, next };
}

/** The validated values of `raw`, or a usage message. */
function checkLandFlags(raw: RawLandFlags): LandAdoptFlags | string {
  if (raw.dryRun === raw.shadow) return 'conductor land adopt takes exactly one of --dry-run or --shadow';
  if (raw.pr === undefined || !/^[1-9][0-9]*$/.test(raw.pr) || !Number.isSafeInteger(Number(raw.pr))) {
    return 'conductor land adopt requires --pr <positive integer>';
  }
  if (raw.tier !== '0' && raw.tier !== '1' && raw.tier !== '2') return 'conductor land adopt requires --tier 0, 1 or 2';
  if (raw.adopter === undefined || !ADOPTER.test(raw.adopter)) {
    return 'conductor land adopt requires --adopter <1-64 characters of A-Za-z0-9._:->';
  }
  return {
    pr: Number(raw.pr),
    tier: Number(raw.tier) as LandTier,
    adopter: raw.adopter,
    mode: raw.shadow ? 'shadow' : 'dry-run',
    ownerOk: raw.ownerOk,
  };
}

/** The flag reader; a usage message on stderr and `null` for anything unusual. `--live` is not available. */
export function readLandAdoptFlags(argv: readonly string[], io: CliIo): LandAdoptFlags | null {
  const raw: RawLandFlags = { dryRun: false, shadow: false, ownerOk: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const step = takeLandFlag(raw, argv, index);
    if (step.message !== null) return usageError(io, step.message);
    index = step.next;
  }
  const checked = checkLandFlags(raw);
  return typeof checked === 'string' ? usageError(io, checked) : checked;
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

/** Whether the merge policy names exactly one repository; unreadable or several is false. */
async function installationHasOneRepository(runtime: FleetCliRuntime): Promise<boolean> {
  try {
    const answer = await runtime.daemon.mergePolicy.readMergePolicy();
    return answer.outcome === 'known' && answer.repositories.length === 1;
  } catch {
    return false;
  }
}

/** The model families of the installation's seats; empty when there is none to read. */
function knownModelFamilies(runtime: FleetCliRuntime): ReadonlySet<string> {
  const found = new Set<string>();
  try {
    const seats = (runtime.installation as { seats?: unknown } | undefined)?.seats;
    if (Array.isArray(seats)) {
      for (const seat of seats) {
        const model = (seat as { model?: unknown } | null)?.model;
        if (typeof model === 'string') {
          const family = underlyingModelFamily(model);
          if (family !== '') found.add(family);
        }
      }
    }
  } catch {
    return new Set();
  }
  return found;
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
      return emit({ outcome: 'refused', reason: 'land-adoption-off', wrote: false }, 1);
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
  const env = deps.env ?? process.env;
  // Read only when a production binding needs it, so an injected-deps run reads no policy.
  const singleRepository = deps.receipt !== undefined && deps.carry !== undefined && deps.readRestrictedPaths !== undefined ? false : await installationHasOneRepository(runtime);
  const useCase = new AdoptLandingUseCase({
    meta: deps.meta ?? new GhLandPullRequestMetaReadAdapter({
      owner: repository.owner,
      repo: repository.repo,
      isProxy,
      runGh: deps.runGh ?? ((args, ghTimeoutMs) => runGhSubprocess(args, GH_BINARY_CANDIDATES, undefined, ghTimeoutMs)),
    }),
    receipt: deps.receipt ?? createLandReceiptHeadPort({
      dir: env['FLEET_LAND_RECEIPT_DIR'],
      singleRepository,
      knownFamilies: knownModelFamilies(runtime),
    }),
    carry: deps.carry ?? createLandCarryVerdictPort({
      receiptDir: env['FLEET_LAND_RECEIPT_DIR'],
      singleRepository,
      stateDir: options.stateDir,
      repository,
      runtime,
      isProxy,
      nowIso,
    }),
    halt: runtime.conductor.halt,
    killallTrainPause: runtime.daemon.killallTrainPause,
    repository: store,
    readRestrictedPaths: deps.readRestrictedPaths ?? createLandRestrictedPathsReader({
      file: env['FLEET_LAND_RESTRICTED_PATHS_FILE'],
      singleRepository,
    }),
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
