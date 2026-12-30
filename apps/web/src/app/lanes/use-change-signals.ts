"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import type { ChangeSignal } from "../../lib/live/changes-relay";
import { openLiveStream, type LiveStreamHandle } from "../../lib/live/sse-fetch";
import {
  snapshotPlainArray,
  snapshotPlainRecord,
} from "../../lib/plain-snapshot";
import { readStoredWebSessionId } from "../../lib/web-session";
import { createRetrySchedule } from "./offline-state";

export const CHANGE_SIGNAL_PATH = "/live/changes";
export const CHANGE_SIGNAL_DEBOUNCE_MS = 250;
export const CHANGE_SIGNAL_STABLE_MS = 10_000;

function clearWindowTimer(timer: number | null): null {
  if (timer !== null) {
    window.clearTimeout(timer);
  }
  return null;
}

const SIGNAL_KEYS = ["seq", "kind", "id"] as const;

/** Signal kinds the To-do page refreshes on; a resync always refreshes. */
export const TODO_SIGNAL_KINDS: readonly string[] = [
  "owner-item",
  "question",
  "lane",
  "resync",
];

function readSignal(value: unknown): ChangeSignal | null {
  const snap = snapshotPlainRecord(value, SIGNAL_KEYS);
  if (snap === null) {
    return null;
  }
  const { seq, kind, id } = snap;
  if (typeof seq !== "number" || !Number.isFinite(seq)) {
    return null;
  }
  if (typeof kind !== "string") {
    return null;
  }
  if (id !== undefined && id !== null && typeof id !== "string") {
    return null;
  }
  return { seq, kind, id: typeof id === "string" ? id : null };
}

/** null for an unparseable or hostile payload. */
export function parseSignalData(text: string): ChangeSignal | null {
  if (typeof text !== "string") {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return readSignal(parsed);
}

export interface ResolvedChangeSignalOptions {
  readonly enabled: boolean;
  readonly kinds: readonly string[] | undefined;
}

function readKinds(value: unknown): readonly string[] | null {
  const items = snapshotPlainArray(value);
  if (items === null) {
    return null;
  }
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") {
      return null;
    }
    out.push(item);
  }
  return out;
}

/**
 * undefined options keep the default (subscribe, every kind). Anything
 * unreadable or hostile switches the subscription off.
 */
export function resolveChangeSignalOptions(
  options: unknown,
): ResolvedChangeSignalOptions {
  if (options === undefined) {
    return { enabled: true, kinds: undefined };
  }
  const off: ResolvedChangeSignalOptions = { enabled: false, kinds: [] };
  const snap = snapshotPlainRecord(options, ["kinds", "enabled"]);
  if (snap === null) {
    return off;
  }
  const { enabled, kinds } = snap;
  if (enabled !== undefined && typeof enabled !== "boolean") {
    return off;
  }
  if (enabled === false) {
    return off;
  }
  if (kinds === undefined) {
    return { enabled: true, kinds: undefined };
  }
  const list = readKinds(kinds);
  return list === null ? off : { enabled: true, kinds: list };
}

/** Whether a signal should schedule a refresh; a resync always does. */
export function matchesSignalKind(signal: unknown, kinds?: unknown): boolean {
  const snap = snapshotPlainRecord(signal, SIGNAL_KEYS);
  if (snap === null) {
    return false;
  }
  const { kind, seq } = snap;
  if (typeof kind !== "string" || typeof seq !== "number") {
    return false;
  }
  if (!Number.isFinite(seq)) {
    return false;
  }
  if (kind === "resync") {
    return true;
  }
  if (kinds === undefined) {
    return true;
  }
  const list = readKinds(kinds);
  return list !== null && list.includes(kind);
}

/** 0 for a resync (one full refresh now), the debounce otherwise. */
export function refreshDelayMs(kind: string): number {
  return kind === "resync" ? 0 : CHANGE_SIGNAL_DEBOUNCE_MS;
}

/**
 * Subscribes to the same-origin `/live/changes` SSE relay while the tab is
 * visible; the 30 s poll stays as the fallback. Every parsed signal schedules
 * one debounced `router.refresh()` (a `resync` refreshes immediately); a burst
 * of signals causes one refresh, not one per signal.
 */
export function useChangeSignals(options?: unknown): void {
  const router = useRouter();
  const resolved = resolveChangeSignalOptions(options);
  const enabled = resolved.enabled;
  const kindsKey =
    resolved.kinds === undefined ? null : JSON.stringify(resolved.kinds);
  useEffect(() => {
    if (!enabled) {
      return;
    }
    const kinds =
      kindsKey === null ? undefined : (JSON.parse(kindsKey) as string[]);

    let source: LiveStreamHandle | null = null;
    let refreshTimer: number | null = null;
    let stableTimer: number | null = null;

    const retrySchedule = createRetrySchedule(
      (run, delayMs) => window.setTimeout(run, delayMs),
      (timer) => window.clearTimeout(timer),
    );

    const scheduleRefresh = (delay: number) => {
      refreshTimer = clearWindowTimer(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        router.refresh();
      }, delay);
    };

    const closeSource = () => {
      stableTimer = clearWindowTimer(stableTimer);
      if (source !== null) {
        source.close();
        source = null;
      }
    };

    const subscribe = () => {
      if (source !== null || document.visibilityState !== "visible") {
        return;
      }
      // Re-read the stored id on every subscription, including when the tab is
      // shown again, so a new or ended session takes effect without a reload.
      const sessionId = readStoredWebSessionId();
      if (sessionId === null && typeof EventSource === "undefined") {
        return;
      }
      let inner: LiveStreamHandle | null = null;
      const handle: LiveStreamHandle = { close: () => inner?.close() };
      source = handle;
      inner = openLiveStream({
        url: CHANGE_SIGNAL_PATH,
        sessionId,
        // The relay writes every frame with `event: change`; unnamed frames
        // arrive as `message`. One handler for both, so a frame can never
        // schedule two refreshes.
        events: ["change", "message"],
        onEvent: (event) => {
          const signal = parseSignalData(event.data);
          if (signal !== null && matchesSignalKind(signal, kinds)) {
            // The server sends a resync at every open, so it proves nothing
            // about the stream: only a real change resets the retry wait early.
            if (signal.kind !== "resync") {
              stableTimer = clearWindowTimer(stableTimer);
              retrySchedule.opened();
            }
            scheduleRefresh(refreshDelayMs(signal.kind));
          }
        },
        onOpen: () => {
          stableTimer = clearWindowTimer(stableTimer);
          stableTimer = window.setTimeout(() => {
            stableTimer = null;
            retrySchedule.opened();
          }, CHANGE_SIGNAL_STABLE_MS);
        },
        onFailure: (reason) => {
          closeSource();
          if (reason === "dropped" && document.visibilityState === "visible") {
            retrySchedule.failed(subscribe);
          }
        },
      });
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        subscribe();
      } else {
        closeSource();
        retrySchedule.cancel();
      }
    };

    subscribe();
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      retrySchedule.cancel();
      refreshTimer = clearWindowTimer(refreshTimer);
      closeSource();
    };
  }, [router, enabled, kindsKey]);
}
