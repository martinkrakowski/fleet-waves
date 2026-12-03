/**
 * PF3: the conductor pass phase recorder. One recorder per pass accumulates,
 * per phase, the time spent and the remote executor calls made. The active
 * phase travels in an AsyncLocalStorage context, so concurrent runs in one
 * pass attribute their own calls; code outside a pass records nothing.
 *
 * `instrumentPort` wraps the named methods of a port so each call runs in a
 * phase. The recorder never throws and never alters a result or an error.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import {
  conductorPassTimingOf,
  type ConductorPassPhase,
  type ConductorPassTiming,
} from '../../domain/conductor-pass-timing.js';

interface PhaseAccumulator {
  ms: number;
  remoteCalls: number;
}

interface PassStore {
  readonly recorder: PassPhaseRecorder;
  readonly phase: ConductorPassPhase;
  /** Wall time of phases nested inside this one, taken out of this phase's own time. */
  readonly nested: { ms: number };
}

const context = new AsyncLocalStorage<PassStore>();

/** Called by a remote executor for every command it carries; a no-op outside a pass. */
export function noteRemoteCall(): void {
  try {
    const store = context.getStore();
    if (store !== undefined) {
      store.recorder.addCall(store.phase);
    }
  } catch {
    // Telemetry never affects the command.
  }
}

export class PassPhaseRecorder {
  private readonly phases = new Map<ConductorPassPhase, PhaseAccumulator>();
  private startedAtMs = 0;

  constructor(private readonly clockMs: () => number = () => performance.now()) {}

  /** Runs one pass inside this recorder's context and returns its result with the pass timing. */
  async measure<T>(pass: () => Promise<T>): Promise<{ readonly result: T; readonly timing: ConductorPassTiming | null }> {
    this.phases.clear();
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
    try {
      return await context.run({ recorder: this, phase, nested }, fn);
    } finally {
      const elapsed = this.clockMs() - started;
      this.add(phase, Math.max(0, elapsed - nested.ms), 0);
      store.nested.ms += elapsed;
    }
  }

  addCall(phase: ConductorPassPhase): void {
    this.add(phase, 0, 1);
  }

  timing(): ConductorPassTiming | null {
    const readings: Partial<Record<ConductorPassPhase, PhaseAccumulator>> = {};
    for (const [phase, value] of this.phases) {
      readings[phase] = value;
    }
    return conductorPassTimingOf(this.clockMs() - this.startedAtMs, readings);
  }

  private add(phase: ConductorPassPhase, ms: number, calls: number): void {
    const current = this.phases.get(phase) ?? { ms: 0, remoteCalls: 0 };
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
