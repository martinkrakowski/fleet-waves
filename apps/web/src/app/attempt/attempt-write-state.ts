// Writes per attempt id, outside the card so they outlive it. Memory of this tab only.
import { useSyncExternalStore } from "react";
import type { SemanticTone } from "@fleet/ui";
import { isSlow } from "./attempt-running";
import { NO_ANSWER_REASON, UNKNOWN_OUTCOME_FOLLOW_UP, type AttemptWriteOp } from "./attempt-actions";
export type AttemptWriteName = AttemptWriteOp | "acceptance";

export interface AttemptBanner {
  readonly tone: SemanticTone;
  readonly title: string;
  readonly detail: string;
  readonly followUp?: string;
  readonly runId?: string;
}

export interface AttemptWriteSlot {
  readonly running: AttemptWriteName | null;
  /** When the running or last write was started; null before the first. */
  readonly startedAtMs: number | null;
  readonly banner: AttemptBanner | null;
}

/** A stop has its own slot, so it can run beside another write and each keeps its own result. */
export interface AttemptWriteState {
  readonly action: AttemptWriteSlot;
  readonly stop: AttemptWriteSlot;
  /** The record may have changed and is not loaded again yet. */
  readonly reload: boolean;
}

const IDLE_SLOT = Object.freeze<AttemptWriteSlot>({ running: null, startedAtMs: null, banner: null });

export const IDLE_ATTEMPT_WRITE = Object.freeze<AttemptWriteState>({
  action: IDLE_SLOT,
  stop: IDLE_SLOT,
  reload: false,
});

const slotOf = (write: AttemptWriteName): "action" | "stop" => (write === "stop" ? "stop" : "action");

const isIdle = (state: AttemptWriteState): boolean =>
  state.action.running === null && state.stop.running === null;

/** A stop waits only for another stop; every other write waits for any write. */
export function mayStart(state: AttemptWriteState, write: AttemptWriteName): boolean {
  return write === "stop" ? state.stop.running === null : isIdle(state);
}

export const FINISHED_ATTEMPT_LIMIT = 50;

/** A result as the live region says it: the banner's title and detail. */
export function spokenResult(banner: AttemptBanner): string {
  return `${banner.title.replace(/\.$/, "")}: ${banner.detail}`;
}

export function announcementOn(shownId: string, writtenId: string, text: string): string {
  return shownId === writtenId ? text : `Attempt ${writtenId}: ${text}`;
}

export function createAttemptWriteStore() {
  const states = new Map<string, AttemptWriteState>();
  const listeners = new Set<() => void>();
  const resultListeners = new Set<(attemptId: string, announcement: string) => void>();
  /** Running writes, by slot and attempt, already said to have no answer yet. */
  const saidSlow = new Set<string>();
  const slowKey = (id: string, write: AttemptWriteName): string => `${slotOf(write)}:${id}`;

  const get = (id: string): AttemptWriteState => states.get(id) ?? IDLE_ATTEMPT_WRITE;

  /** Changes one entry; `last` makes it the newest, so the oldest is dropped first. */
  function put(id: string, change: Partial<AttemptWriteState>, last = false): void {
    const next = { ...get(id), ...change };
    if (last) states.delete(id);
    states.set(id, next);
    const finished = [...states].filter(([, entry]) => isIdle(entry));
    for (const [oldId] of finished.slice(0, -FINISHED_ATTEMPT_LIMIT)) states.delete(oldId);
    for (const listener of listeners) listener();
  }

  /** Changes the slot of one write and leaves the other as it is. */
  function putSlot(id: string, write: AttemptWriteName, change: Partial<AttemptWriteSlot>): void {
    const slot = slotOf(write);
    put(id, { [slot]: { ...get(id)[slot], ...change } });
  }

  const setBanner = (id: string, write: AttemptWriteName, banner: AttemptBanner): void =>
    putSlot(id, write, { banner });
  function announce(id: string, text: string): void {
    for (const listener of resultListeners) listener(id, text);
  }
  /** Ends this write alone; a reload that the other write asked for stays asked for. */
  function finish(id: string, write: AttemptWriteName, announcement: string, reload: boolean): void {
    const state = get(id);
    const slot = slotOf(write);
    put(id, { [slot]: { ...state[slot], running: null }, reload: state.reload || reload }, true);
    announce(id, announcement);
  }

  /** Waits for the write; one that returns or throws with no result is unknown. */
  async function settle(
    id: string,
    write: AttemptWriteName,
    label: string,
    perform: () => Promise<void>,
  ): Promise<void> {
    try {
      await perform();
    } catch {
      // Ended below, like a write that returned without a result.
    }
    if (get(id)[slotOf(write)].running === null) return;
    const banner: AttemptBanner = {
      tone: "warn",
      title: `${label}: no answer`,
      detail: NO_ANSWER_REASON,
      followUp: UNKNOWN_OUTCOME_FOLLOW_UP,
    };
    setBanner(id, write, banner);
    finish(id, write, spokenResult(banner), true);
  }

  return {
    get,
    setBanner,
    finish,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Hears the start, a long wait and the result of every write. */
    onResult(listener: (attemptId: string, announcement: string) => void): () => void {
      resultListeners.add(listener);
      return () => void resultListeners.delete(listener);
    },
    /**
     * Starts one write of an attempt; `perform` ends it with `finish`. The check
     * and the start are one synchronous step: null, with nothing run, while
     * `mayStart` says this write has to wait, else the promise of the write's end.
     */
    start(
      id: string,
      write: AttemptWriteName,
      label: string,
      perform: () => Promise<void>,
      nowMs: number,
    ): Promise<void> | null {
      const state = get(id);
      if (!mayStart(state, write)) return null;
      // Earlier results go, but nothing of a write that is still to answer.
      const before = isIdle(state) ? IDLE_ATTEMPT_WRITE : state;
      put(id, { ...before, [slotOf(write)]: { running: write, startedAtMs: nowMs, banner: null } }, true);
      saidSlow.delete(slowKey(id, write));
      // "Started": nothing has been sent yet, and without a session nothing is.
      announce(id, `${label} started for attempt ${id}`);
      return settle(id, write, label, perform);
    },
    /** Says once per write that no answer has arrived, for a limit long enough. */
    noteSlow(id: string, write: AttemptWriteName, label: string, limitMs: number, nowMs: number): void {
      const { running, startedAtMs } = get(id)[slotOf(write)];
      const key = slowKey(id, write);
      if (running === null || startedAtMs === null || saidSlow.has(key)) return;
      if (!isSlow(startedAtMs, nowMs, limitMs)) return;
      saidSlow.add(key);
      announce(id, `${label}: no answer after 10 seconds, still waiting`);
    },
    /** True once for a result that asks for a reload. */
    takeReload(id: string): boolean {
      if (!get(id).reload) return false;
      put(id, { reload: false });
      return true;
    },
  };
}

export const attemptWrites = createAttemptWriteStore();

export function useAttemptWrite(id: string): AttemptWriteState {
  const read = () => attemptWrites.get(id);
  return useSyncExternalStore(attemptWrites.subscribe, read, () => IDLE_ATTEMPT_WRITE);
}
