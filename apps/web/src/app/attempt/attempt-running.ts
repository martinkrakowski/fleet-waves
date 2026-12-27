/**
 * What the page says and does while a write runs: the elapsed time, its ticking
 * and the second click of a double click. No React.
 */

/** A write with a longer limit than this says so once it has run this long. */
export const SLOW_AFTER_MS = 10_000;

/** The part of the running line that does not change; it describes the dimmed buttons. */
export function waitingReason(write: string): string {
  const others = write === "stop" ? "Other actions on this attempt" : "Other actions on this attempt, except Stop,";
  return `${others} wait until the answer arrives.`;
}

/** What the confirmation of a stop adds while another action has no answer yet. */
export function stopBesideText(label: string): string {
  return `${label} is still waiting for its answer: this stop does not cancel it, and the API may refuse the stop while it runs.`;
}

export function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

export function isSlow(startedAtMs: number, nowMs: number, limitMs: number): boolean {
  return limitMs > SLOW_AFTER_MS && nowMs - startedAtMs >= SLOW_AFTER_MS;
}

export function runningLine(label: string, startedAtMs: number, nowMs: number, limitMs: number): string {
  const started = `${label} started from this tab ${elapsedText(nowMs - startedAtMs)} ago`;
  if (!isSlow(startedAtMs, nowMs, limitMs)) return `${started}. Waiting for the answer.`;
  return `${started}, no answer yet. This page waits up to ${limitMs / 1000} seconds. You can open other pages of this app; the answer is shown here when you return. A reload or a closed tab loses the answer, not the action.`;
}

/** Calls `onTick` at once and each second while the page is visible; returns the stop. */
export function startTicking(onTick: () => void, page: Document): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const sync = () => {
    clearInterval(timer);
    if (page.visibilityState !== "visible") return;
    onTick();
    timer = setInterval(onTick, 1000);
  };
  page.addEventListener("visibilitychange", sync);
  sync();
  return () => {
    page.removeEventListener("visibilitychange", sync);
    clearInterval(timer);
  };
}

/** How long repeated clicks are kept from the page. */
const DOUBLE_CLICK_MS = 1000;

/**
 * Keeps the further clicks of a double or triple click on a confirm button, whose
 * dialog is gone by then, from the page under it, so the focus stays where the
 * dialog put it. A new single click, or the time, ends this.
 */
export function ignoreSecondClick(target: EventTarget): void {
  const capture = { capture: true };
  const stop = () => {
    clearTimeout(timer);
    for (const type of ["mousedown", "click"]) target.removeEventListener(type, handle, capture);
  };
  const handle = (event: Event) => {
    if ((event as MouseEvent).detail > 1) {
      event.preventDefault();
      event.stopPropagation();
    } else if (event.type === "mousedown") {
      stop();
    }
  };
  const timer = setTimeout(stop, DOUBLE_CLICK_MS);
  for (const type of ["mousedown", "click"]) target.addEventListener(type, handle, capture);
}
