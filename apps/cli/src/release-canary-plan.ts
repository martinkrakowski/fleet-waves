/**
 * The plan of one small fixed test order that a new build must carry before it goes live: what is run, where it may
 * keep its state, and what counts as a pass. Pure functions only; the caller supplies the text, the stamp, the
 * resolved paths and the facts. A refusal names a field and a fixed code, never the value.
 */

import { types } from 'node:util';

import type { PolicySection } from '@fleet/installation';
import { resolveConductorPolicy } from '@fleet/installation';
import type { RegisterProjectProfileRequest } from '@fleet/operator-coordination';
import { createCodec, type RootCodecSchema } from '@fleet/shared';
import {
  LANE_RUN_STATES,
  resolveInstallationForgeMode,
  validateStaticBriefRequest,
  type PrepareBriefPackageRequest,
  type RegisterWorkOrderRequest,
  type SeatPlanSeat,
} from '@fleet/work-execution';

export const MAX_CANARY_CONFIG_BYTES = 16 * 1024;
/** The one check of the test order; its receipt carries this name. */
export const CANARY_CHECK = 'release canary test';

export interface CanaryConfig {
  readonly version: 1;
  readonly project: {
    readonly projectId: string;
    readonly displayName: string;
    readonly repository: string;
    readonly designatedDispatcherHost: string;
    readonly policyRevision: string;
    readonly defaultBranch: string;
    /** Paths on `designatedDispatcherHost`. */
    readonly clone: { readonly path: string; readonly worktreeRoot: string };
  };
  readonly baseCommit: string;
  readonly seats: {
    readonly firstPass: {
      readonly id: string;
      readonly tool: 'opencode';
      readonly model: string;
      readonly variant?: string;
      readonly agent?: string;
    };
    readonly review: { readonly id: string; readonly model: string };
  };
  readonly timeLimitSeconds: number;
  readonly forbiddenStateDirs: readonly string[];
}

export type CanaryConfigResult =
  | { readonly ok: true; readonly value: CanaryConfig }
  | { readonly ok: false; readonly code: 'config-too-large' }
  | { readonly ok: false; readonly code: 'config-invalid'; readonly field: string };

/** One line of text that does not start with a space. */
const TEXT = { kind: 'string', maxLength: 1024, pattern: '[^\\s].*' } as const;
const PATH = { kind: 'string', maxLength: 4096 } as const;

const CONFIG_SCHEMA = {
  kind: 'object',
  exact: true,
  fields: {
    version: { kind: 'literal', value: 1 },
    project: {
      kind: 'object',
      exact: true,
      fields: {
        projectId: TEXT,
        displayName: TEXT,
        repository: TEXT,
        designatedDispatcherHost: TEXT,
        policyRevision: TEXT,
        defaultBranch: TEXT,
        clone: { kind: 'object', exact: true, fields: { path: PATH, worktreeRoot: PATH } },
      },
    },
    baseCommit: { kind: 'string', maxLength: 40, pattern: '[0-9a-f]{40}' },
    seats: {
      kind: 'object',
      exact: true,
      fields: {
        firstPass: {
          kind: 'object',
          exact: true,
          fields: {
            id: TEXT,
            tool: { kind: 'literal', value: 'opencode' },
            model: TEXT,
            variant: { optional: TEXT },
            agent: { optional: { kind: 'string', maxLength: 64, pattern: '[A-Za-z0-9][A-Za-z0-9._-]*' } },
          },
        },
        review: { kind: 'object', exact: true, fields: { id: TEXT, model: TEXT } },
      },
    },
    timeLimitSeconds: { kind: 'integer', min: 60, max: 1800 },
    forbiddenStateDirs: { kind: 'array', maxItems: 8, items: PATH },
  },
} as const satisfies RootCodecSchema;

const CONFIG_CODEC = createCodec('fleet.release-canary.config', CONFIG_SCHEMA, { isProxy: types.isProxy });

/** An absolute path without a `.` or `..` segment. */
function isResolvedPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith('/') &&
    !value.includes('\0') &&
    value.split('/').every((segment) => segment !== '.' && segment !== '..')
  );
}

/** The first field whose value has the right type and cannot be used, or null. */
function unusableField(config: CanaryConfig): string | null {
  const { clone } = config.project;
  if (!isResolvedPath(clone.path)) return 'project.clone.path';
  if (!isResolvedPath(clone.worktreeRoot)) return 'project.clone.worktreeRoot';
  if (config.forbiddenStateDirs.length === 0) return 'forbiddenStateDirs';
  const badDir = config.forbiddenStateDirs.findIndex((dir) => !isResolvedPath(dir));
  if (badDir !== -1) return `forbiddenStateDirs[${String(badDir)}]`;
  // The real request check holds the rule that a reviewer is of another model family than the implementer.
  const { briefRequest } = buildCanaryRequests({ config, stamp: '20000101t000000', briefPath: '/brief.md' });
  const checked = validateStaticBriefRequest(briefRequest);
  if (checked.ok) return null;
  return /^(Independent reviewer|Seat plan refused)/.test(checked.reason) ? 'seats.review.model' : 'seats';
}

/** Decodes the operator's file, handed over as text. */
export function readCanaryConfig(text: string): CanaryConfigResult {
  if (Buffer.byteLength(text, 'utf8') > MAX_CANARY_CONFIG_BYTES) return { ok: false, code: 'config-too-large' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, code: 'config-invalid', field: 'config' };
  }
  const decoded = CONFIG_CODEC.decode(parsed);
  if (!decoded.ok) return { ok: false, code: 'config-invalid', field: decoded.path ?? 'config' };
  const field = unusableField(decoded.value);
  return field === null ? { ok: true, value: decoded.value } : { ok: false, code: 'config-invalid', field };
}

export type CanaryStateDirResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'state-dir-refused'; readonly field: 'candidate' | 'forbidden' };

/** The path with one slash after every segment, so that a prefix is always a whole folder. */
function folderPrefix(path: string): string {
  return ['', ...path.split('/').filter((segment) => segment !== ''), ''].join('/');
}

/**
 * Whether the test may keep its state in `candidate`. All paths are real paths the caller has resolved; `forbidden`
 * holds the live state directory too, so an empty list means that the live one is unknown.
 */
export function checkCanaryStateDir(input: {
  readonly candidate: string;
  readonly forbidden: readonly string[];
}): CanaryStateDirResult {
  // The copy turns a hole in the list into `undefined`, which `every` would otherwise skip.
  const forbidden = [...input.forbidden];
  if (forbidden.length === 0 || !forbidden.every(isResolvedPath)) {
    return { ok: false, code: 'state-dir-refused', field: 'forbidden' };
  }
  const refused: CanaryStateDirResult = { ok: false, code: 'state-dir-refused', field: 'candidate' };
  if (!isResolvedPath(input.candidate)) return refused;
  const candidate = folderPrefix(input.candidate);
  const overlaps = forbidden.map(folderPrefix).some((dir) => candidate.startsWith(dir) || dir.startsWith(candidate));
  return overlaps ? refused : { ok: true };
}

export interface CanaryInstallation {
  readonly forge?: { readonly mode?: unknown; readonly owner?: string; readonly repo?: string };
  readonly policy?: PolicySection;
}

export interface CanaryInstallationProblem {
  readonly code: 'config-invalid';
  readonly field: 'installation' | 'forge' | 'policy.autoMerge' | 'policy.conductor.enabled';
}

/** Why the test must not run with this installation, or null: without a forge it can never push or open a pull request. */
export function canaryInstallationProblem(
  installation: CanaryInstallation | null | undefined,
): CanaryInstallationProblem | null {
  if (installation === null || installation === undefined) return { code: 'config-invalid', field: 'installation' };
  if (resolveInstallationForgeMode(installation) !== 'none') return { code: 'config-invalid', field: 'forge' };
  const { policy } = installation;
  // Read as written: the resolver reads a malformed block as "off", and here only a clear "off" will do.
  if (policy?.autoMerge !== undefined && policy.autoMerge?.enabled !== false) {
    return { code: 'config-invalid', field: 'policy.autoMerge' };
  }
  return resolveConductorPolicy(policy).enabled ? null : { code: 'config-invalid', field: 'policy.conductor.enabled' };
}

const OWNED_PATHS = ['scripts/release-canary/sum.mjs', 'scripts/release-canary/sum.test.mjs'] as const;

export const CANARY_BRIEF_TEXT = `# Add two numbers

1. Create \`${OWNED_PATHS[0]}\` with one exported function, \`sum\`, that adds two numbers.
2. Create \`${OWNED_PATHS[1]}\` with two tests of that function. Use \`node:test\` and \`node:assert\`.
3. Touch nothing else.
4. Make one commit. Not done until the commit exists.
`;

export interface CanaryRequests {
  readonly project: RegisterProjectProfileRequest;
  readonly workOrder: RegisterWorkOrderRequest;
  readonly briefRequest: PrepareBriefPackageRequest & { readonly handWrittenBriefPath: string };
  readonly briefText: string;
}

/** The three requests of one test. `stamp` is the start time as `YYYYMMDDtHHMMSS`; it makes the ids unique. */
export function buildCanaryRequests(input: {
  readonly config: CanaryConfig;
  readonly stamp: string;
  readonly briefPath: string;
}): CanaryRequests {
  const { config, stamp, briefPath } = input;
  const { clone, ...project } = config.project;
  const { firstPass, review } = config.seats;
  const agent = firstPass.agent === undefined ? {} : { agent: firstPass.agent };
  const seat: SeatPlanSeat = {
    id: firstPass.id,
    tool: firstPass.tool,
    model: firstPass.model,
    ...(firstPass.variant === undefined ? {} : { variant: firstPass.variant }),
    ...agent,
  };
  const order = {
    workOrderId: `wo-release-canary-${stamp}`,
    projectId: project.projectId,
    taskId: 'task-release-canary',
    laneId: `lane-release-canary-${stamp}`,
    repository: project.repository,
    baseCommit: config.baseCommit,
    policyRevision: project.policyRevision,
  };
  return {
    project: {
      ...project,
      clones: { [project.designatedDispatcherHost]: { path: clone.path, worktreeRoot: clone.worktreeRoot } },
      maxConcurrentLanes: 1,
      runnerCapabilities: {},
      allowFreeSeats: false,
      gateProcedures: [],
      defaultAllowedPathPrefixes: ['scripts'],
    },
    workOrder: { ...order, ownedPaths: [...OWNED_PATHS], prerequisiteWorkOrderIds: [], risk: 'standard' },
    briefRequest: {
      ...order,
      ownedPaths: [...OWNED_PATHS],
      modelAssignment: {
        model: firstPass.model,
        variant: firstPass.variant ?? 'default',
        fallbackModel: firstPass.model,
        seatTool: firstPass.tool,
        ...agent,
      },
      // The plan refuses an empty `fix` list. The caller stops the run before a fix round.
      seatPlan: { version: 1, 'first-pass': [seat], fix: [seat], review: [{ id: review.id, model: review.model }] },
      independentReviewer: review.model,
      allowedPathPrefixes: [...OWNED_PATHS],
      acceptanceSpec: {
        commitRequired: true,
        diffCheck: true,
        commands: [{ argv: ['node', '--test', OWNED_PATHS[1]] }],
      },
      acceptanceChecks: [CANARY_CHECK],
      prNotes: {
        hardToUndo: 'None: this change is never merged.',
        assumptions: 'Every run starts from the same recorded base commit.',
        challengeThis: 'Check that only the two named files changed.',
      },
      stepLimit: 40,
      timeLimitSeconds: config.timeLimitSeconds,
      permissions: [],
      resourceBounds: {},
      expectedArtifacts: [],
      ownerDecisionReferences: [],
      contextDecisions: [],
      handWrittenBriefPath: briefPath,
    },
    briefText: CANARY_BRIEF_TEXT,
  };
}

/** What was seen of one test. `null` means not known; it never counts as good. */
export interface CanaryFacts {
  readonly guard: 'ok' | 'config-invalid' | 'state-dir-refused';
  readonly api: 'ready' | 'build-incomplete' | 'not-ready' | 'error';
  /** The project and the work order. */
  readonly registered: boolean;
  readonly hostReachable: boolean | null;
  readonly start: { readonly outcome: string; readonly reason: string | null } | null;
  readonly run: { readonly state: string; readonly round: number; readonly parkReason: string | null } | null;
  /** The collected head, and how many commits it has on top of the base commit. */
  readonly headSha: string | null;
  readonly commits: number | null;
  /** The gate at that head. It includes the check that only the two files changed. */
  readonly gate: 'pass' | 'fail' | 'unknown' | null;
  readonly reviews: readonly { readonly kind: string; readonly result: string; readonly headSha: string }[];
  readonly timedOut: boolean;
  /** A pass of the build did not end by itself with exit code 0. */
  readonly passBroken: boolean;
  readonly laneSessionActive: boolean | null;
  /** Something that the test started was not seen to end: a run, or the API. */
  readonly leftRunning: boolean;
  /** Where a signal came: during the `steps`, whose facts then count for nothing, or later, at the `end`. */
  readonly interrupted: 'no' | 'steps' | 'end';
}

/** Causes outside the build. The list is closed: every other cause is a failure. */
export type CanaryUnableReason =
  | 'config-invalid'
  | 'state-dir-refused'
  | 'host-unreachable'
  | 'no-free-slot'
  | 'seat-refused'
  | 'lane-output-wrong'
  | 'time-limit-in-lane'
  | 'interrupted';

export type CanaryFailReason =
  | 'build-incomplete'
  | 'api-not-ready'
  | 'api-error'
  | 'registration-refused'
  | 'start-refused'
  | 'pass-failed'
  | 'gate-failed'
  | 'review-failed'
  | 'review-missing'
  | 'stop-unconfirmed'
  | 'time-limit'
  | 'facts-contradict'
  | 'facts-missing';

/** `review` is what the reviewers said about the collected head, whatever the result is. */
export type CanaryVerdict = { readonly review: 'pass' | 'fail' | 'unknown' | 'none' } & (
  | { readonly result: 'pass'; readonly reason: null }
  | { readonly result: 'unable'; readonly reason: CanaryUnableReason }
  | { readonly result: 'fail'; readonly reason: CanaryFailReason }
);

type Finding = CanaryUnableReason | CanaryFailReason | null;

const UNABLE_REASONS: ReadonlySet<string> = new Set<CanaryUnableReason>([
  'config-invalid',
  'state-dir-refused',
  'host-unreachable',
  'no-free-slot',
  'seat-refused',
  'lane-output-wrong',
  'time-limit-in-lane',
  'interrupted',
]);

/** Start refusals that say a seat is turned off, not allowed or without a route. A plan the build cannot read is its own fault. */
const SEAT_REFUSALS: ReadonlySet<string | null> = new Set([
  'no-active-seat',
  'free-seats-not-allowed-for-project',
  'no-review-route',
]);
/** The parks of a first round without a usable seat. The other seat parks follow a failed or a large change. */
const SEAT_PARKS: ReadonlySet<string | null> = new Set(['seat-plan-exhausted', 'review-seat-unavailable']);

const API_FINDINGS: Readonly<Record<CanaryFacts['api'], Finding>> = {
  ready: null,
  'build-incomplete': 'build-incomplete',
  'not-ready': 'api-not-ready',
  error: 'api-error',
};

function isUnable(reason: CanaryUnableReason | CanaryFailReason): reason is CanaryUnableReason {
  return UNABLE_REASONS.has(reason);
}

function headReviews(facts: CanaryFacts): CanaryFacts['reviews'] {
  return facts.headSha === null ? [] : facts.reviews.filter((review) => review.headSha === facts.headSha);
}

function reviewSummary(reviews: CanaryFacts['reviews']): CanaryVerdict['review'] {
  if (reviews.length === 0) return 'none';
  if (reviews.some((review) => review.result === 'fail')) return 'fail';
  return reviews.every((review) => review.result === 'pass') ? 'pass' : 'unknown';
}

/** Up to the ready API of the new build and the registered order. */
function setupFinding(facts: CanaryFacts): Finding {
  // The fallbacks keep a missing value from reading as "nothing found".
  if (facts.guard !== 'ok') return facts.guard ?? 'facts-missing';
  if (facts.interrupted === 'steps') return 'interrupted';
  if (facts.api !== 'ready') return API_FINDINGS[facts.api] ?? 'facts-missing';
  if (facts.hostReachable === false) return 'host-unreachable';
  if (facts.registered !== true) return 'registration-refused';
  return facts.hostReachable === null ? 'facts-missing' : null;
}

function startFinding(start: CanaryFacts['start']): Finding {
  if (start === null) return 'facts-missing';
  // Only a start that did not happen has a reason.
  if (start.outcome === 'started') return start.reason === null ? null : 'facts-contradict';
  if (start.outcome === 'no-capacity') return 'no-free-slot';
  if (start.outcome === 'refused') return SEAT_REFUSALS.has(start.reason) ? 'seat-refused' : 'start-refused';
  return start.outcome === 'incomplete' ? 'start-refused' : 'facts-contradict';
}

/** What ended the run early. A known failure of the change comes first, so that no outside cause can hide it. */
function endFinding(facts: CanaryFacts, review: CanaryVerdict['review']): Finding {
  if (review === 'fail') return 'review-failed';
  if (facts.gate === 'fail') return 'gate-failed';
  if (facts.passBroken !== false) return 'pass-failed';
  if (facts.run?.state === 'parked' && SEAT_PARKS.has(facts.run.parkReason)) return 'seat-refused';
  if (facts.timedOut !== false) return facts.laneSessionActive === true ? 'time-limit-in-lane' : 'time-limit';
  if (facts.commits !== 0) return null;
  // Without a commit there is nothing that a gate or a reviewer can have passed.
  if (review !== 'none' || facts.gate === 'pass') return 'facts-contradict';
  if (facts.laneSessionActive === null) return 'facts-missing';
  return facts.laneSessionActive ? 'facts-contradict' : 'lane-output-wrong';
}

/** Facts that cannot be true together with one unmerged first round whose session has ended. */
function isContradictory(facts: CanaryFacts, run: NonNullable<CanaryFacts['run']>): boolean {
  return (
    !(LANE_RUN_STATES as readonly string[]).includes(run.state) ||
    run.state === 'merged' ||
    run.state === 'fixing' ||
    run.round !== 0 ||
    (run.state === 'parked') !== (run.parkReason !== null) ||
    facts.laneSessionActive === true ||
    (facts.commits !== null && !(Number.isSafeInteger(facts.commits) && facts.commits > 0)) ||
    (facts.headSha !== null && !/^[0-9a-f]{40}$/.test(facts.headSha))
  );
}

/** The last check: every fact is there, and the code review passed at the collected head. */
function passFinding(facts: CanaryFacts, review: CanaryVerdict['review']): Finding {
  const { run, headSha, commits, gate, laneSessionActive } = facts;
  if (run === null) return 'facts-missing';
  if (isContradictory(facts, run)) return 'facts-contradict';
  if ([headSha, commits, laneSessionActive].includes(null) || gate !== 'pass') return 'facts-missing';
  // The order asks for one commit, and a lane that made more did not do what it was asked.
  if (commits !== 1) return 'lane-output-wrong';
  if (!headReviews(facts).some((entry) => entry.kind === 'code-review')) return 'review-missing';
  if (review !== 'pass') return 'facts-missing';
  if (facts.leftRunning !== false) return 'stop-unconfirmed';
  if (facts.interrupted === 'no') return null;
  return facts.interrupted === 'end' ? 'interrupted' : 'facts-missing';
}

export function canaryVerdict(facts: CanaryFacts): CanaryVerdict {
  const review = reviewSummary(headReviews(facts));
  const reason =
    setupFinding(facts) ?? startFinding(facts.start) ?? endFinding(facts, review) ?? passFinding(facts, review);
  if (reason === null) return { result: 'pass', reason, review };
  return isUnable(reason) ? { result: 'unable', reason, review } : { result: 'fail', reason, review };
}
