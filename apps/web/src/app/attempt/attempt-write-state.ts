// Writes per attempt id, outside the card so they outlive it. Memory of this tab only.
import { useSyncExternalStore } from "react";
import type { SemanticTone } from "@fleet/ui";
import { NO_ANSWER_REASON, UNKNOWN_OUTCOME_FOLLOW_UP, type AttemptWriteOp } from "./attempt-actions";
export type AttemptWriteName = AttemptWriteOp | "acceptance";

export interface AttemptBanner {
  readonly tone: SemanticTone;
  readonly title: string;
  readonly detail: string;
  readonly followUp?: string;
  readonly runId?: string;
}

export interface AttemptWriteState {
  readonly running: AttemptWriteName | null;
  /** When the running or last write was started; null before the first. */
  readonly startedAtMs: number | null;
  readonly banner: AttemptBanner | null;
  /** The record may have changed and is not loaded again yet. */
  readonly reload: boolean;
}

export const IDLE_ATTEMPT_WRITE = Object.freeze<AttemptWriteState>({
  running: null,
  startedAtMs: null,
  banner: null,
  reload: false,
});

export const FINISHED_ATTEMPT_LIMIT = 50;

export function announcementOn(shownId: string, writtenId: string, text: string): string {
  return shownId === writtenId ? text : `Attempt ${writtenId}: ${text}`;
}

export function createAttemptWriteStore() {
  const states = new Map<string, AttemptWriteState>();
  const listeners = new Set<() => void>();
  const resultListeners = new Set<(attemptId: string, announcement: string) => void>();

  const get = (id: string): AttemptWriteState => states.get(id) ?? IDLE_ATTEMPT_WRITE;

  /** Changes one entry; `last` makes it the newest, so the oldest is dropped first. */
  function put(id: string, change: Partial<AttemptWriteState>, last = false): void {
    const next = { ...get(id), ...change };
    if (last) states.delete(id);
    states.set(id, next);
    const finished = [...states].filter(([, entry]) => entry.running === null);
    for (const [oldId] of finished.slice(0, -FINISHED_ATTEMPT_LIMIT)) states.delete(oldId);
    for (const listener of listeners) listener();
  }

  const setBanner = (id: string, banner: AttemptBanner): void => put(id, { banner });
  function announce(id: string, text: string): void {
    for (const listener of resultListeners) listener(id, text);
  }
  function finish(id: string, announcement: string, reload: boolean): void {
    put(id, { running: null, reload }, true);
    announce(id, announcement);
  }

  /** Waits for the write; one that returns or throws with no result is unknown. */
  async function settle(id: string, label: string, perform: () => Promise<void>): Promise<void> {
    try {
      await perform();
    } catch {
      // Ended below, like a write that returned without a result.
    }
    if (get(id).running === null) return;
    setBanner(id, {
      tone: "warn",
      title: `${label} outcome unknown`,
      detail: NO_ANSWER_REASON,
      followUp: UNKNOWN_OUTCOME_FOLLOW_UP,
    });
    finish(id, `${label} outcome unknown: ${NO_ANSWER_REASON}`, true);
  }

  return {
    get,
    setBanner,
    finish,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Hears the start and the result of every write. */
    onResult(listener: (attemptId: string, announcement: string) => void): () => void {
      resultListeners.add(listener);
      return () => void resultListeners.delete(listener);
    },
    /**
     * Starts one write of an attempt; `perform` ends it with `finish`. The check
     * and the start are one synchronous step: null, with nothing run, while
     * another write of the attempt is running, else the promise of the write's end.
     */
    start(
      id: string,
      write: AttemptWriteName,
      label: string,
      perform: () => Promise<void>,
      nowMs: number,
    ): Promise<void> | null {
      if (get(id).running !== null) return null;
      put(id, { running: write, startedAtMs: nowMs, banner: null, reload: false }, true);
      announce(id, `${label} sent for attempt ${id}`);
      return settle(id, label, perform);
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
