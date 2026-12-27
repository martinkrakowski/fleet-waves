/**
 * PF3: the conductor pass phase recorder. One recorder per pass accumulates,
 * per phase, the time spent, the remote executor calls made and the GitHub
 * commands started. The active phase travels in an AsyncLocalStorage context,
 * so concurrent runs in one pass attribute their own calls; code outside a
 * pass records nothing.
 *
 * `instrumentPort` wraps the named methods of a port so each call runs in a
 * phase. The recorder never throws and never alters a result or an error.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { types } from 'node:util';

import {
  CONDUCTOR_GATE_POLL_SOURCES,
  CONDUCTOR_STATE_READ_FILES,
  conductorPassTimingOf,
  type ConductorPassPhase,
  type ConductorPassTiming,
  type ConductorGatePollSource,
  type ConductorGatePollSourceTiming,
  type ConductorStateReadFile,
  type ConductorStateReadTiming,
  medianOf,
} from '../../domain/conductor-pass-timing.js';

/** Remote-call duration samples kept per phase; the summary needs only the median. */
const MAX_REMOTE_CALL_SAMPLES_PER_PHASE = 256;

interface PhaseAccumulator {
  ms: number;
  remoteCalls: number;
  verbCalls: number;
  verbFallbacks: number;
  shadowMismatches: number;
  forgeCalls: number;
  callDurationSumMs: number;
  callDurationMaxMs: number;
  callDurationSamples: number[];
  stateReadMs: number;
  stateWriteMs: number;
  lockWaitMs: number;
}

/** What a state-file adapter measures: a whole-file read, a write, or the wait for the store's lock. */
type StateCost = 'read' | 'write' | 'lock-wait';

const STATE_COST_PHASE_FIELD = {
  read: 'stateReadMs',
  write: 'stateWriteMs',
  'lock-wait': 'lockWaitMs',
} as const satisfies Record<StateCost, keyof PhaseAccumulator>;

const EMPTY_ACCUMULATOR: () => PhaseAccumulator = () => ({
  ms: 0,
  remoteCalls: 0,
  verbCalls: 0,
  verbFallbacks: 0,
  shadowMismatches: 0,
  forgeCalls: 0,
  callDurationSumMs: 0,
  callDurationMaxMs: 0,
  callDurationSamples: [],
  stateReadMs: 0,
  stateWriteMs: 0,
  lockWaitMs: 0,
});

interface PassStore {
  readonly recorder: PassPhaseRecorder;
  readonly phase: ConductorPassPhase;
  /** Wall time of phases nested inside this one, taken out of this phase's own time. */
  readonly nested: { ms: number };
  /** The gate-poll source active in this phase; undefined when outside gate-poll. */
  readonly gatePollSource?: ConductorGatePollSource;
}

const context = new AsyncLocalStorage<PassStore>();

/**
 * Called by a remote executor when it starts carrying a command; a no-op
 * outside a pass. The returned callback finishes the call's duration once
 * (idempotent); callers that ignore it keep the old count-only behaviour.
 */
export function noteRemoteCall(): () => void {
  try {
    const store = context.getStore();
    if (store === undefined) {
      return () => {};
    }
    if (store.gatePollSource !== undefined) {
      store.recorder.addGatePollSourceCall(store.gatePollSource);
    }
    const startedAtMs = store.recorder.nowMs();
    store.recorder.addCall(store.phase);
    return durationFinisher(store, startedAtMs);
  } catch {
    return () => {};
  }
}

function durationFinisher(store: PassStore, startedAtMs: number): () => void {
  let finished = false;
  return () => {
    if (finished) {
      return;
    }
    finished = true;
    try {
      store.recorder.addCallDuration(store.phase, Math.max(0, store.recorder.nowMs() - startedAtMs));
    } catch {
      // Telemetry never affects the command.
    }
  };
}

function noteInActivePhase(count: (recorder: PassPhaseRecorder, phase: ConductorPassPhase) => void): void {
  try {
    const store = context.getStore();
    if (store !== undefined) {
      count(store.recorder, store.phase);
    }
  } catch {
    // Telemetry never affects the caller.
  }
}

/**
 * Called by the host agent executor when it starts a verb call; a no-op outside a pass.
 * Counts the call in `verbCalls` and returns a finisher that adds the call's duration to
 * `remoteCallMs` once (idempotent). `remoteCalls` is never changed. Never throws.
 */
export function noteVerbCall(): () => void {
  try {
    const store = context.getStore();
    if (store === undefined) {
      return () => {};
    }
    if (store.gatePollSource !== undefined) {
      store.recorder.addGatePollSourceCall(store.gatePollSource);
    }
    store.recorder.addVerbCall(store.phase);
    let startedAtMs: number;
    try {
      startedAtMs = store.recorder.nowMs();
    } catch {
      return () => {};
    }
    return durationFinisher(store, startedAtMs);
  } catch {
    return () => {};
  }
}

/** Called when a verb call falls back to the older command path; a no-op outside a pass. Never throws. */
export function noteVerbFallback(): void {
  noteInActivePhase((recorder, phase) => {
    recorder.addVerbFallback(phase);
  });
}

/** Called when a verb answer differs from the older command path's; a no-op outside a pass. Never throws. */
export function noteShadowMismatch(): void {
  noteInActivePhase((recorder, phase) => {
    recorder.addShadowMismatch(phase);
  });
}

/**
 * Called when a GitHub command starts; a no-op outside a pass. The command
 * counts in the phase that was active, once per started command. It reads no
 * clock, changes no result and never throws.
 */
export function noteForgeCall(): void {
  noteInActivePhase((recorder, phase) => {
    recorder.addForgeCall(phase);
  });
}

/**
 * Called by a state-file adapter when it starts a whole-file read; a no-op
 * outside a pass. The returned callback finishes the read once (idempotent) and
 * adds its wall time to that file's count and total. Never throws.
 */
export function noteStateRead(file: ConductorStateReadFile): () => void {
  return noteStateCost('read', file);
}

/** The same for one write of a state file (the atomic write or the append alone, never the read before it). */
export function noteStateWrite(file: ConductorStateReadFile): () => void {
  return noteStateCost('write', file);
}

/** The same for one acquisition of a store lock: finish it when the lock is held, or when the wait failed. */
export function noteLockWait(file: ConductorStateReadFile): () => void {
  return noteStateCost('lock-wait', file);
}

/** Runs one state write and records its wall time, also when it fails; the result or the error is `write`'s own. */
export async function timeStateWrite<T>(file: ConductorStateReadFile, write: () => Promise<T>): Promise<T> {
  const finish = noteStateWrite(file);
  try {
    return await write();
  } finally {
    finish();
  }
}

/**
 * Runs `locked`, which takes the store's lock and calls `acquired` first thing while holding it, and records
 * the wait up to that call. A lock that was never taken counts the whole failed wait.
 */
export async function timeLockWait<T>(
  file: ConductorStateReadFile,
  locked: (acquired: () => void) => Promise<T>,
): Promise<T> {
  const finish = noteLockWait(file);
  try {
    return await locked(finish);
  } finally {
    finish();
  }
}

function noteStateCost(cost: StateCost, file: ConductorStateReadFile): () => void {
  try {
    const store = context.getStore();
    if (store === undefined) {
      return () => {};
    }
    const startedAtMs = store.recorder.nowMs();
    let finished = false;
    return () => {
      if (finished) {
        return;
      }
      finished = true;
      try {
        store.recorder.addStateCost(cost, file, store.phase, Math.max(0, store.recorder.nowMs() - startedAtMs));
      } catch {
        // Telemetry never affects the state access.
      }
    };
  } catch {
    return () => {};
  }
}

export class PassPhaseRecorder {
  private readonly phases = new Map<ConductorPassPhase, PhaseAccumulator>();
  private readonly stateCosts: Readonly<Record<StateCost, Map<ConductorStateReadFile, { count: number; totalMs: number }>>> = {
    read: new Map(),
    write: new Map(),
    'lock-wait': new Map(),
  };
  private startedAtMs = 0;

  constructor(private readonly clockMs: () => number = () => performance.now()) {}

  /** Runs one pass inside this recorder's context and returns its result with the pass timing. */
  async measure<T>(pass: () => Promise<T>): Promise<{ readonly result: T; readonly timing: ConductorPassTiming | null }> {
    this.phases.clear();
    for (const byFile of Object.values(this.stateCosts)) {
      byFile.clear();
    }
    // A reused recorder must not carry a previous pass's gate-poll source
    // calls or timings into this pass's record.
    this.gatePollSourcesAccumulation.clear();
    this.startedAtMs = this.clockMs();
    const result = await context.run({ recorder: this, phase: 'decide', nested: { ms: 0 } }, pass);
    return { result, timing: this.timing() };
  }

  /** Runs `fn` in `phase`: its wall time is added to that phase; remote calls inside count there. */
  async inPhase<T>(phase: ConductorPassPhase, fn: () => Promise<T>): Promise<T> {
    const store = context.getStore();
    if (store === undefined || store.recorder !== this) {
      return await fn();
    }
    const started = this.clockMs();
    const nested = { ms: 0 };
    // A phase nested inside a gate-poll source keeps that source, so calls
    // inside it (a diff-check inside diff-predicate, for instance) stay
    // attributed to it.
    const gatePollSource = store.gatePollSource;
    try {
      return await context.run(
        { recorder: this, phase, nested, ...(gatePollSource === undefined ? {} : { gatePollSource }) },
        fn,
      );
    } finally {
      const elapsed = this.clockMs() - started;
      this.add(phase, Math.max(0, elapsed - nested.ms), 0);
      store.nested.ms += elapsed;
    }
  }

  addCall(phase: ConductorPassPhase): void {
    this.add(phase, 0, 1);
  }

  addVerbCall(phase: ConductorPassPhase): void {
    this.bump(phase, 'verbCalls');
  }

  addVerbFallback(phase: ConductorPassPhase): void {
    this.bump(phase, 'verbFallbacks');
  }

  addShadowMismatch(phase: ConductorPassPhase): void {
    this.bump(phase, 'shadowMismatches');
  }

  /** Adds one started GitHub command to the phase it ran in. */
  addForgeCall(phase: ConductorPassPhase): void {
    this.bump(phase, 'forgeCalls');
  }

  nowMs(): number {
    return this.clockMs();
  }

  addCallDuration(phase: ConductorPassPhase, durationMs: number): void {
    const current = this.phases.get(phase) ?? EMPTY_ACCUMULATOR();
    current.callDurationSumMs += durationMs;
    if (durationMs > current.callDurationMaxMs) {
      current.callDurationMaxMs = durationMs;
    }
    if (current.callDurationSamples.length < MAX_REMOTE_CALL_SAMPLES_PER_PHASE) {
      current.callDurationSamples.push(durationMs);
    }
    this.phases.set(phase, current);
  }

  /** Adds one finished read, write or lock wait to its file's totals and to the phase it ran in. */
  addStateCost(cost: StateCost, file: ConductorStateReadFile, phase: ConductorPassPhase, durationMs: number): void {
    const byFile = this.stateCosts[cost];
    const current = byFile.get(file) ?? { count: 0, totalMs: 0 };
    current.count += 1;
    current.totalMs += durationMs;
    byFile.set(file, current);
    const accumulator = this.phases.get(phase) ?? EMPTY_ACCUMULATOR();
    accumulator[STATE_COST_PHASE_FIELD[cost]] += durationMs;
    this.phases.set(phase, accumulator);
  }

  /** One entry per file with at least one such access, in file token order. */
  private stateCostList(cost: StateCost): ConductorStateReadTiming[] {
    const list: ConductorStateReadTiming[] = [];
    for (const file of CONDUCTOR_STATE_READ_FILES) {
      const entry = this.stateCosts[cost].get(file);
      if (entry !== undefined && entry.count > 0) {
        list.push({ file, count: entry.count, totalMs: entry.totalMs });
      }
    }
    return list;
  }

  private gatePollSourcesAccumulation = new Map<ConductorGatePollSource, { remoteCalls: number; ms: number }>();

  addGatePollSourceCall(source: ConductorGatePollSource): void {
    const current = this.gatePollSourcesAccumulation.get(source) ?? { remoteCalls: 0, ms: 0 };
    current.remoteCalls += 1;
    this.gatePollSourcesAccumulation.set(source, current);
  }

  addGatePollSourceMs(source: ConductorGatePollSource, elapsedMs: number): void {
    const current = this.gatePollSourcesAccumulation.get(source) ?? { remoteCalls: 0, ms: 0 };
    current.ms += Math.max(0, elapsedMs);
    this.gatePollSourcesAccumulation.set(source, current);
  }

  timing(): ConductorPassTiming | null {
    const readings: Partial<Record<ConductorPassPhase, PhaseAccumulator>> = {};
    for (const [phase, value] of this.phases) {
      readings[phase] = value;
    }
    // Build gatePollSources in CONDUCTOR_GATE_POLL_SOURCES order for sources with remoteCalls > 0 || ms > 0
    const gatePollSources: ConductorGatePollSourceTiming[] = [];
    for (const source of CONDUCTOR_GATE_POLL_SOURCES) {
      const acc = this.gatePollSourcesAccumulation.get(source);
      if (acc !== undefined && (acc.remoteCalls > 0 || acc.ms > 0)) {
        // The clock reads fractional milliseconds; the timing builder takes
        // exact non-negative integers only, so the rounding happens here,
        // before the build — the builder never coerces or rounds.
        gatePollSources.push({ source, remoteCalls: acc.remoteCalls, ms: Math.max(0, Math.round(acc.ms)) });
      }
    }
    const phaseReadings = {
      ...readings,
      ...Object.fromEntries(
        Object.entries(readings).map(([phase, acc]) => [
          phase,
          acc === undefined
            ? undefined
            : {
                ms: acc.ms,
                remoteCalls: acc.remoteCalls,
                verbCalls: acc.verbCalls,
                verbFallbacks: acc.verbFallbacks,
                shadowMismatches: acc.shadowMismatches,
                // The GitHub command count is left out when the phase started
                // none, so a timing without GitHub commands reads exactly as
                // it did before the counter existed.
                ...(acc.forgeCalls > 0 ? { forgeCalls: acc.forgeCalls } : {}),
                ...(acc.stateReadMs > 0 ? { stateReadMs: acc.stateReadMs } : {}),
                ...(acc.stateWriteMs > 0 ? { stateWriteMs: acc.stateWriteMs } : {}),
                ...(acc.lockWaitMs > 0 ? { lockWaitMs: acc.lockWaitMs } : {}),
                ...(acc.callDurationSamples.length === 0
                  ? {}
                  : {
                      remoteCallMs: {
                        sumMs: Math.round(acc.callDurationSumMs),
                        p50Ms: Math.round(medianOf(acc.callDurationSamples) ?? 0),
                        maxMs: Math.round(acc.callDurationMaxMs),
                      },
                    }),
              },
        ]),
      ),
    };
    return conductorPassTimingOf(
      this.clockMs() - this.startedAtMs,
      phaseReadings,
      this.stateCostList('read'),
      types.isProxy,
      gatePollSources,
      { stateWrites: this.stateCostList('write'), lockWaits: this.stateCostList('lock-wait') },
    );
  }

  private bump(phase: ConductorPassPhase, field: 'verbCalls' | 'verbFallbacks' | 'shadowMismatches' | 'forgeCalls'): void {
    const current = this.phases.get(phase) ?? EMPTY_ACCUMULATOR();
    current[field] += 1;
    this.phases.set(phase, current);
  }

  private add(phase: ConductorPassPhase, ms: number, calls: number): void {
    const current = this.phases.get(phase) ?? EMPTY_ACCUMULATOR();
    current.ms += ms;
    current.remoteCalls += calls;
    this.phases.set(phase, current);
  }
}

/** Runs `fn` in `phase` of the pass whose context is active; outside a pass it just runs `fn`. */
export async function inCurrentPhase<T>(phase: ConductorPassPhase, fn: () => Promise<T>): Promise<T> {
  const store = context.getStore();
  return store === undefined ? await fn() : await store.recorder.inPhase(phase, fn);
}

/**
 * Runs `fn` in a gate-poll source context. When the active store's phase is
 * `gate-poll`, the source is set and recorded; otherwise `fn` runs unchanged.
 * The recorder's `finally` block records elapsed ms for the source.
 */
export function inGatePollSource<T>(source: ConductorGatePollSource, fn: () => Promise<T>): Promise<T> {
  // When outside a pass or outside gate-poll phase, fn runs unchanged and nothing is recorded.
  const store = context.getStore();
  if (store === undefined || store.phase !== 'gate-poll') {
    return fn();
  }
  // A throwing start clock never stops `fn`: the elapsed time just reads as 0.
  let startedMs: number | undefined;
  try {
    startedMs = store.recorder.nowMs();
  } catch {
    startedMs = undefined;
  }
  const recordElapsed = (): void => {
    try {
      const elapsed = startedMs === undefined ? 0 : Math.max(0, store.recorder.nowMs() - startedMs);
      store.recorder.addGatePollSourceMs(source, elapsed);
    } catch {
      // Telemetry never affects the caller.
    }
  };
  // `context.run` invokes `fn` synchronously, so a synchronous throw from `fn`
  // propagates before any Promise exists and a `.finally` handler would never
  // be installed. That path records the elapsed time here and rethrows through
  // a rejected Promise, so a throwing callback still records its elapsed ms.
  let running: Promise<T>;
  try {
    running = context.run({ ...store, gatePollSource: source }, fn);
  } catch (error) {
    recordElapsed();
    return Promise.reject(error);
  }
  // The recording happens in the promise's own `finally`, so it runs after
  // `fn` settles — a synchronous `finally` here would fire before any awaited
  // work and record a fixed sliver instead of the real elapsed time. It runs
  // for a rejection too, and any recorder or clock error is swallowed, so the
  // telemetry never alters or suppresses `fn`'s result or throw.
  return running.finally(recordElapsed);
}

/**
 * Wraps `methods` of `port` (name -> phase; `*` covers every other method) so each call runs in its phase;
 * every other member passes through unchanged and bound to the port.
 */
export function instrumentPort<T extends object>(
  port: T,
  recorder: PassPhaseRecorder,
  methods: Readonly<Record<string, ConductorPassPhase>>,
): T {
  return new Proxy(port, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== 'function') {
        return value;
      }
      const named = typeof key === 'string' && Object.hasOwn(methods, key) ? methods[key] : undefined;
      const phase = named ?? (Object.hasOwn(methods, '*') ? methods['*'] : undefined);
      if (phase === undefined) {
        return (value as (...args: unknown[]) => unknown).bind(target);
      }
      return (...args: unknown[]): unknown =>
        recorder.inPhase(phase, async () => await (value as (...a: unknown[]) => unknown).apply(target, args));
    },
  });
}
