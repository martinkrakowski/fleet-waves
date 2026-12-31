/**
 * `fleet-v2 conductor seat-health list` prints the seat keys marked as refused by their provider, and
 * `seat-health clear <key>` (or `clear --all`) removes marks, records when, so older refusals never mark the key
 * again, and resolves the key's attention item. A clear always goes on to the items, so one that stopped half-way is
 * finished by running it again. Each prints one JSON document that carries keys and fixed codes only: exit 0 done, 1
 * refused, 2 usage error or no state directory. The store's lock and revision keep a clear safe while the driver runs,
 * so no lease is taken.
 *
 * The same file composes the conductor pass's seat-health step: once per pass, behind
 * `policy.seats.skipUnhealthySeatKeys`, the marks are refreshed and at most one marked key is probed. The step shares
 * this file's store, never this file's commands.
 */

import { resolveSeatsPolicy } from '@fleet/installation';
import {
  budgetRestingSeats,
  isSeatInactive,
  isSeatKey,
  ProbeSeatHealthUseCase,
  RefreshSeatHealthUseCase,
  SeatHealthStoreAdapter,
  SeatProbeAdapter,
  seatHealthAttentionKind,
  sha256HexDigest,
  type ProbeSeatHealthRequest,
  type ProbeSeatHealthResult,
  type RefreshSeatHealthRequest,
  type RefreshSeatHealthResult,
  type SeatCatalogSeat,
  type SeatHealthAttentionBody,
  type SeatHealthNoticeResult,
  type SeatHealthStorePort,
  type SeatProbePort,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

/** Saves of one clear before it gives up on other writers that keep coming first. */
const MAX_SAVES = 3;
const ACTOR = 'cli';
/** The form of `seatHealthAttentionKind`. A kind holds only a digest, so an item without a mark cannot name its key. */
const ITEM_KIND = new RegExp(`^${seatHealthAttentionKind('')}[0-9a-f]{8}$`);

type Parsed =
  | { readonly kind: 'list' }
  /** `key` is null for `--all`. */
  | { readonly kind: 'clear'; readonly key: string | null }
  | { readonly kind: 'usage' };

type Cleared =
  | { readonly outcome: 'cleared' | 'not-marked'; readonly keys: readonly string[] }
  | { readonly outcome: 'refused'; readonly reason: 'store-unreadable' | 'stale' | 'write-failed' };

/** `none`: no open item was left to close. `unreadable`: which items are open is not known. `unresolved`: one stayed open. */
type Items = 'resolved' | 'none' | 'unreadable' | 'unresolved';

function parseArgs(argv: readonly string[]): Parsed {
  const [verb, target, ...rest] = argv;
  if (verb === 'list' && target === undefined) {
    return { kind: 'list' };
  }
  if (verb !== 'clear' || target === undefined || rest.length > 0) {
    return { kind: 'usage' };
  }
  if (target === '--all') {
    return { kind: 'clear', key: null };
  }
  // `isSeatKey` bounds the length before it looks at the form.
  return isSeatKey(target) ? { kind: 'clear', key: target } : { kind: 'usage' };
}

function print(io: CliIo, document: Readonly<Record<string, unknown>>, code: number): number {
  io.stdout(`${JSON.stringify(document)}\n`);
  return code;
}

function usage(io: CliIo, message: string): number {
  io.stderr(`${message}\n${CONDUCTOR_HELP}\n`);
  return 2;
}

async function list(store: SeatHealthStorePort, io: CliIo): Promise<number> {
  const loaded = await store.load();
  if (loaded.outcome !== 'ok') {
    return print(io, { outcome: 'refused', reason: 'store-unreadable' }, 1);
  }
  return print(io, { outcome: 'listed', keys: loaded.state.marks.map((mark) => mark.key) }, 0);
}

/** Each try works on the state it has just loaded, so a stale save never writes over another writer's marks. */
async function clearMarks(store: SeatHealthStorePort, key: string | null, nowIso: () => string): Promise<Cleared> {
  for (let tries = 0; tries < MAX_SAVES; tries += 1) {
    const loaded = await store.load();
    if (loaded.outcome !== 'ok') {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    const { revision, marks, cleared } = loaded.state;
    const keys = marks.map((mark) => mark.key).filter((marked) => key === null || marked === key);
    if (keys.length === 0) {
      return { outcome: 'not-marked', keys };
    }
    const clearedAtIso = nowIso();
    const saved = await store.save(revision, {
      marks: marks.filter((mark) => !keys.includes(mark.key)),
      cleared: [...cleared, ...keys.map((entry) => ({ key: entry, clearedAtIso }))],
    });
    if (saved.outcome === 'saved') {
      return { outcome: 'cleared', keys };
    }
    if (saved.reason !== 'stale') {
      return { outcome: 'refused', reason: saved.reason === 'unreadable' ? 'store-unreadable' : 'write-failed' };
    }
  }
  return { outcome: 'refused', reason: 'stale' };
}

const kindOf = (key: string): string => seatHealthAttentionKind(sha256HexDigest(key));

/**
 * The open items of the key, or of every key for null, that belong to no marked key; null when that cannot be read.
 * The items are read before the marks: an item is raised after its mark, so one of a key marked meanwhile is kept.
 */
async function openItemsOf(store: SeatHealthStorePort, runtime: FleetCliRuntime, key: string | null) {
  try {
    const { items } = await runtime.coordination.listAttentionItems.listAttentionItems({ state: 'open' });
    const loaded = await store.load();
    if (loaded.outcome !== 'ok') {
      return null;
    }
    const markedKinds = new Set(loaded.state.marks.map((mark) => kindOf(mark.key)));
    return items
      .map((entry) => entry.item)
      .filter(({ kind }) => (key === null ? ITEM_KIND.test(kind) : kind === kindOf(key)) && !markedKinds.has(kind));
  } catch {
    return null;
  }
}

/** Closes what `openItemsOf` finds; one item that cannot be closed does not keep the others open. */
async function closeItems(store: SeatHealthStorePort, runtime: FleetCliRuntime, key: string | null): Promise<Items> {
  const items = await openItemsOf(store, runtime, key);
  if (items === null) {
    return 'unreadable';
  }
  let result: Items = items.length === 0 ? 'none' : 'resolved';
  for (const { projectId, kind, subject } of items) {
    const request = { action: 'resolve', projectId, kind, subject, reason: 'resolved' } as const;
    const closed = await runtime.coordination.clearAttentionItem
      .clearAttentionItem(request, 'cli', ACTOR)
      .then(({ outcome }) => outcome !== 'refused')
      .catch(() => false);
    if (!closed) {
      result = 'unresolved';
    }
  }
  return result;
}

/** What a clear did, once the marks and the items were both looked at. */
function report(io: CliIo, key: string | null, cleared: readonly string[], items: Items): number {
  const isDone = items === 'resolved' || items === 'none';
  if (cleared.length > 0) {
    return print(io, { outcome: 'cleared', keys: cleared, items }, isDone ? 0 : 1);
  }
  if (!isDone) {
    return print(io, { outcome: 'refused', reason: `items-${items}` }, 1);
  }
  if (items === 'resolved') {
    return print(io, { outcome: 'items-closed', keys: cleared, items }, 0);
  }
  return key === null
    ? print(io, { outcome: 'nothing-marked', keys: cleared, items }, 0)
    : print(io, { outcome: 'refused', reason: 'not-marked' }, 1);
}

export async function seatHealthCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    io.stdout(`${CONDUCTOR_HELP}\n`);
    return 0;
  }
  const parsed = parseArgs(argv);
  if (parsed.kind === 'usage') {
    return usage(io, 'conductor seat-health takes list, clear <key> or clear --all; a key is <provider>|<tool>@<host>');
  }
  const { stateDir } = options;
  if (stateDir === undefined || stateDir.trim() === '') {
    return usage(io, 'conductor seat-health needs a durable state directory (--state-dir or FLEET_STATE_DIR)');
  }
  const store = new SeatHealthStoreAdapter({ stateDir });
  if (parsed.kind === 'list') {
    return list(store, io);
  }
  const result = await clearMarks(store, parsed.key, () => options.now?.() ?? new Date().toISOString());
  if (result.outcome === 'refused') {
    return print(io, result, 1);
  }
  return report(io, parsed.key, result.keys, await closeItems(store, runtime, parsed.key));
}

// ---------------------------------------------------------------------------
// The conductor pass's seat-health step. It never changes the pass result: a
// refresh or a probe that throws or hangs ends the step's wait, never the pass.
// ---------------------------------------------------------------------------

/**
 * The step's one limit for the refresh and the probe together; kept below the 30-second preflight hook so a
 * hanging step still leaves room for the runner preflight that follows it.
 */
export const SEAT_HEALTH_STEP_LIMIT_MS = 20_000;

export interface SeatHealthStepDependencies {
  readonly refresh: (request: RefreshSeatHealthRequest) => Promise<RefreshSeatHealthResult>;
  readonly probe: (request: ProbeSeatHealthRequest) => Promise<ProbeSeatHealthResult>;
  /** Records one attention item; the step composes the body and the actor. */
  readonly raise: (body: unknown, actor: string) => Promise<unknown>;
  /** Closes the unreadable-store notice once a refresh has read the store; absent, the notice stays open. */
  readonly resolveUnreadable?: () => Promise<unknown>;
  readonly attentionProjectId: () => Promise<string | null>;
  readonly timeoutMs?: number;
}

/** One call of the step. `track` receives the work itself, which may go on after the returned promise settled. */
export type SeatHealthStep = (nowIso: string, track?: (work: Promise<unknown>) => void) => Promise<void>;

/**
 * The pass's seat-health step: refresh the marks, then probe at most one key. One limit holds for the whole step, so
 * a refresh or a probe that hangs ends the wait, not the pass. While an earlier refresh or probe is still running,
 * the next call skips that part. A call that skips the refresh skips the probe too: the probe would read marks that
 * the skipped refresh has not written yet. The step raises and closes no item of a marked key: the probe use case
 * does that on every call. It returns nothing, so the pass result never changes. The work goes to `track` before
 * the wait starts, so the pass can hold its leases until work that outran the limit has stopped writing.
 */
export function createSeatHealthStep(deps: SeatHealthStepDependencies): SeatHealthStep {
  const limitMs = deps.timeoutMs ?? SEAT_HEALTH_STEP_LIMIT_MS;
  let refreshInFlight = false;
  let probeInFlight = false;

  /** One `seat-health-unreadable` item for a refresh that could not read the marks; a refusal is not a failure. */
  const raiseUnreadableStore = async (): Promise<void> => {
    try {
      const projectId = await deps.attentionProjectId();
      if (projectId === null) {
        return;
      }
      await deps.raise(
        {
          projectId,
          kind: 'seat-health-unreadable',
          subject: { kind: 'project', ref: projectId },
          workOrderId: null,
          summary: 'The seat-health store could not be read; the marked seat keys are unknown.',
        },
        'fleet-v2-conductor',
      );
    } catch {
      // The unreadable store stands without the notice.
    }
  };

  /** Only `store-unreadable` leaves the marks unread; every other answer came after the store was read. */
  const settleUnreadableNotice = async (result: RefreshSeatHealthResult): Promise<void> => {
    if (result.outcome === 'refused' && result.reason === 'store-unreadable') {
      await raiseUnreadableStore();
      return;
    }
    try {
      await deps.resolveUnreadable?.();
    } catch {
      // The notice stays open; the next refresh that reads the store tries again.
    }
  };

  return async (nowIso, track) => {
    let timer: NodeJS.Timeout | undefined;
    const startedAt = Date.now();
    let timedOut = false;
    const cap = new Promise<'timed-out'>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve('timed-out');
      }, limitMs);
    });
    // Once the limit is spent, detached work never starts the next part with the old time.
    const outOfTime = (): boolean => timedOut || Date.now() - startedAt >= limitMs;
    const work = async (): Promise<void> => {
      // The probe reads the marks of this call's own refresh; a refresh that another call still runs leaves
      // marks this call did not write, so the probe waits for a later pass.
      let refreshed = false;
      if (!refreshInFlight) {
        refreshInFlight = true;
        refreshed = true;
        try {
          await settleUnreadableNotice(await deps.refresh({ nowIso }));
        } catch {
          // The pass stands whatever the refresh said.
        } finally {
          refreshInFlight = false;
        }
      }
      if (refreshed && !probeInFlight && !outOfTime()) {
        probeInFlight = true;
        try {
          await deps.probe({ nowIso });
        } catch {
          // The pass stands whatever the probe said.
        } finally {
          probeInFlight = false;
        }
      }
    };
    try {
      const running = work().catch(() => undefined);
      try {
        track?.(running);
      } catch {
        // Tracking is advisory: the step goes on without it.
      }
      await Promise.race([running, cap]);
    } finally {
      clearTimeout(timer);
    }
  };
}

/** What the wiring hands the composition: the conductor's own attention calls and the state directory. */
export interface SeatHealthStepWiring {
  readonly stateDir?: string;
  readonly recordAttentionItem: (body: unknown, actor: string) => Promise<unknown>;
  readonly attentionProjectId: () => Promise<string | null>;
}

/**
 * The seat-health notice calls of the probe use case, through the existing attention use cases. `raise` names the
 * project as subject; without a project id it answers `refused`. `resolve` closes the open items of exactly that
 * kind and that project, by machine, the way the credit-floor resolves do; none open answers `not-found`, and no
 * project id `refused`.
 */
function noticeCallsOf(
  runtime: FleetCliRuntime,
  wiring: SeatHealthStepWiring,
): {
  readonly raise: (body: SeatHealthAttentionBody) => Promise<SeatHealthNoticeResult>;
  readonly resolve: (kind: string) => Promise<SeatHealthNoticeResult>;
} {
  const raise = async (body: SeatHealthAttentionBody): Promise<SeatHealthNoticeResult> => {
    const projectId = await wiring.attentionProjectId();
    if (projectId === null) {
      return { outcome: 'refused', reason: 'no-project' };
    }
    try {
      const answer = await wiring.recordAttentionItem(
        { ...body, projectId, subject: { kind: 'project', ref: projectId } },
        'fleet-v2-conductor',
      );
      const outcome =
        typeof answer === 'object' && answer !== null ? (answer as { outcome?: unknown }).outcome : undefined;
      if (outcome === 'raised' || outcome === 'refreshed' || outcome === 'reopened') {
        return { outcome: 'raised' };
      }
      return { outcome: 'refused', reason: 'raise-refused' };
    } catch {
      return { outcome: 'refused', reason: 'raise-refused' };
    }
  };
  const resolve = async (kind: string): Promise<SeatHealthNoticeResult> => {
    try {
      const projectId = await wiring.attentionProjectId();
      if (projectId === null) {
        return { outcome: 'refused', reason: 'no-project' };
      }
      const query = { state: 'open', projectId, kind } as const;
      const { items } = await runtime.coordination.listAttentionItems.listAttentionItems(query);
      const open = items.map((entry) => entry.item).filter((item) => item.projectId === projectId && item.kind === kind);
      if (open.length === 0) {
        return { outcome: 'not-found' };
      }
      for (const item of open) {
        const closed = await runtime.coordination.clearAttentionItem.clearAttentionItem(
          { action: 'resolve', projectId: item.projectId, kind: item.kind, subject: item.subject, reason: 'resolved' },
          'machine',
          'fleet-v2-conductor',
        );
        if (closed.outcome === 'refused') {
          return { outcome: 'refused', reason: 'resolve-refused' };
        }
      }
      return { outcome: 'resolved' };
    } catch {
      return { outcome: 'refused', reason: 'resolve-unreadable' };
    }
  };
  return { raise, resolve };
}

/**
 * The catalogue seats a probe may try this call: those of the catalogue that are neither switched off nor resting
 * on their daily request budget, both read through the existing domain rules. The catalogue or the attempts
 * unreadable — a throw included — is `null`, so the probe use case settles the items and probes nothing.
 */
async function probeSeatsOf(
  runtime: FleetCliRuntime,
  nowIso: string,
): Promise<readonly SeatCatalogSeat[] | null> {
  try {
    const read = runtime.execution.seatCatalog.readSeatCatalog();
    if (read.outcome !== 'ok') {
      return null;
    }
    const seats = read.catalog.seats ?? [];
    const attempts = await runtime.execution.attemptRepository.listAllAttempts();
    const resting = budgetRestingSeats({ seats, attempts, nowIso });
    return seats.filter((seat) => !isSeatInactive(seat, nowIso) && !resting.has(seat.id));
  } catch {
    return null;
  }
}

/**
 * The conductor pass's composed seat-health step, or `undefined` when the switch is off or there is no state
 * directory: then nothing is composed and the pass runs without it. Built once per driver; its step runs inside
 * `preflightRunnerPairs`, before the preflight.
 */
export function seatHealthStepOf(
  runtime: FleetCliRuntime,
  wiring: SeatHealthStepWiring,
): SeatHealthStep | undefined {
  const stateDir = wiring.stateDir?.trim() ?? '';
  if (stateDir === '' || !resolveSeatsPolicy(runtime.installation?.policy).skipUnhealthySeatKeys) {
    return undefined;
  }
  const store = new SeatHealthStoreAdapter({ stateDir });
  const refresh = new RefreshSeatHealthUseCase({
    store,
    journal: runtime.execution.executionJournal,
    attempts: runtime.execution.attemptRepository,
  });
  const notices = noticeCallsOf(runtime, wiring);
  const probe = new SeatProbeAdapter({
    runners: runtime.execution.runnerForAttempt,
    executorFor: (host) => {
      const resolved = runtime.execution.executorForHostName(host);
      return resolved.ok ? resolved.executor : null;
    },
    newId: runtime.conductor.newUlid,
  });
  // The composed probe port: an answer that leaves its folder behind raises one item, whatever its
  // outcome and also when the step has stopped waiting for it — the answer is still read here. The
  // summary names the host and the fact only: the folder's path is a host-side detail and stays on
  // that host, so it never reaches an operator through an attention item.
  const probed: SeatProbePort = {
    probe: async (request) => {
      const answer = await probe.probe(request);
      if (answer.directoryLeft !== undefined) {
        await notices
          .raise({
            kind: 'seat-probe-directory-left',
            subject: { kind: 'project' },
            workOrderId: null,
            summary: `The seat probe of ${request.host} left a probe folder behind on that host.`,
          })
          .catch(() => undefined);
      }
      return answer;
    },
  };
  // The seats are read for this one call: the attempts are not synchronous, so the composed probe
  // reads them first, builds the list and hands it to the use case it builds for the call.
  const probePort = {
    probe: async (request: ProbeSeatHealthRequest): Promise<ProbeSeatHealthResult> => {
      const seats = await probeSeatsOf(runtime, request.nowIso);
      const useCase = new ProbeSeatHealthUseCase({
        store,
        probe: probed,
        seats: () => seats,
        computeDigest: sha256HexDigest,
        raise: notices.raise,
        resolve: notices.resolve,
      });
      return useCase.probe(request);
    },
  };
  return createSeatHealthStep({
    refresh: (request) => refresh.refresh(request),
    probe: probePort.probe,
    raise: (body, actor) => wiring.recordAttentionItem(body, actor),
    resolveUnreadable: () => notices.resolve('seat-health-unreadable'),
    attentionProjectId: wiring.attentionProjectId,
  });
}
