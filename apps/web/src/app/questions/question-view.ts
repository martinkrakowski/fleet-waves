/**
 * Pure view helpers for the Questions page: filters, counts, ordering,
 * tones, CLI copy commands and the live-region summary. No React, no import
 * from a "use client" module.
 */

import type { QuestionBlock, QuestionState, QuestionView } from "./map-question";
import { shellQuote } from "../attempt/live-view";

export type StateFilter = "open" | "answered" | "rejected" | "expired" | "all";

export const STATE_FILTERS: readonly StateFilter[] = [
  "open",
  "answered",
  "rejected",
  "expired",
  "all",
];

export function parseStateFilter(value: string | null): StateFilter {
  switch (value) {
    case "open":
    case "answered":
    case "rejected":
    case "expired":
    case "all":
      return value;
    default:
      return "open";
  }
}

export function matchesState(q: QuestionView, filter: StateFilter): boolean {
  if (filter === "all") {
    return true;
  }
  if (filter === "answered") {
    return q.state === "answered" || q.state === "acknowledged";
  }
  return q.state === filter;
}

export function filterQuestions(
  qs: readonly QuestionView[],
  f: { state: StateFilter; blockingOnly: boolean; oneWayOnly: boolean },
): readonly QuestionView[] {
  return qs.filter(
    (q) =>
      matchesState(q, f.state) &&
      (!f.blockingOnly || q.blocks.length > 0) &&
      (!f.oneWayOnly || q.doorKind === "one-way"),
  );
}

export function stateCounts(
  qs: readonly QuestionView[],
): Readonly<Record<StateFilter, number>> {
  let open = 0;
  let answered = 0;
  let rejected = 0;
  let expired = 0;
  for (const q of qs) {
    switch (q.state) {
      case "open":
        open += 1;
        break;
      case "answered":
      case "acknowledged":
        answered += 1;
        break;
      case "rejected":
        rejected += 1;
        break;
      case "expired":
        expired += 1;
        break;
    }
  }
  return { open, answered, rejected, expired, all: qs.length };
}

/**
 * The count beside each filter option. The open questions are always all
 * loaded; any other count is known only when everything is.
 */
export function filterCounts(
  qs: readonly QuestionView[],
  allLoaded: boolean,
): Readonly<Record<StateFilter, number | null>> {
  const counts = stateCounts(qs);
  if (allLoaded) {
    return counts;
  }
  return { open: counts.open, answered: null, rejected: null, expired: null, all: null };
}

export function filterOptionText(filter: StateFilter, count: number | null): string {
  return count === null ? filter : `${filter} (${count})`;
}

export function readText(count: number, allLoaded: boolean): string {
  return `${count} ${allLoaded ? "recorded" : "loaded"}`;
}

/** What the page says when no question is shown. */
export function emptyText(total: number, allLoaded: boolean): string {
  if (!allLoaded) {
    return "Nothing in the loaded questions matches this filter.";
  }
  if (total === 0) {
    return "No owner questions recorded on this station.";
  }
  return `Nothing matches this filter: ${total} questions are recorded; the filter hides them.`;
}

/**
 * The cursor the older-questions link uses, or null for no link. The open
 * filter has none: every open question is already shown.
 */
export function olderCursor(state: StateFilter, nextBefore: string | null): string | null {
  return state === "open" ? null : nextBefore;
}

/** The page address for the questions older than `before`; null is the newest page. */
export function questionsHref(state: StateFilter, before: string | null): string {
  const params = new URLSearchParams();
  if (before !== null) {
    params.set("before", before);
  }
  params.set("state", state);
  return `/questions?${params.toString()}`;
}

export function newestFirst(
  qs: readonly QuestionView[],
): readonly QuestionView[] {
  return [...qs].sort(
    (a, b) =>
      b.askedAt.localeCompare(a.askedAt) ||
      a.questionId.localeCompare(b.questionId),
  );
}

export function stateTone(
  state: QuestionState,
): "queued" | "accepted" | "failed" | "ended" {
  switch (state) {
    case "open":
      return "queued";
    case "answered":
    case "acknowledged":
      return "accepted";
    case "rejected":
      return "failed";
    case "expired":
      return "ended";
  }
}

export function blocksText(blocks: readonly QuestionBlock[]): string {
  if (blocks.length === 0) {
    return "blocks nothing recorded";
  }
  return blocks.map((b) => `${b.kind} ${b.ref}`).join(", ");
}

/**
 * The CLI takes the question id as a positional token and has no `--` terminator, so an id that
 * starts with `-` would be read as a flag even when quoted. No command is offered for such an id.
 */
export function questionIdIsCliSafe(q: QuestionView): boolean {
  return !q.questionId.startsWith("-");
}

export function answerCommands(q: QuestionView): readonly string[] {
  if (q.state !== "open" || q.doorKind !== "two-way" || !questionIdIsCliSafe(q)) {
    return [];
  }
  const id = shellQuote(q.questionId);
  const rev = String(q.revision);
  return [
    `fleet-v2 questions answer ${id} --revision ${rev} --accept`,
    `fleet-v2 questions answer ${id} --revision ${rev} --reject`,
    `fleet-v2 questions answer ${id} --revision ${rev} --option=${shellQuote(q.recommendation.optionId)}`,
  ];
}

export function isPastExpiry(q: QuestionView, observedAtIso: string): boolean {
  if (q.state !== "open" || q.expiresAt === null) {
    return false;
  }
  const expires = Date.parse(q.expiresAt);
  const observed = Date.parse(observedAtIso);
  if (!Number.isFinite(expires) || !Number.isFinite(observed)) {
    return false;
  }
  return expires < observed;
}

export function summaryText(qs: readonly QuestionView[]): string {
  let open = 0;
  let oneWay = 0;
  for (const q of qs) {
    if (q.state === "open") {
      open += 1;
      if (q.doorKind === "one-way") {
        oneWay += 1;
      }
    }
  }
  if (open === 0) {
    return "no open questions";
  }
  return `${open} open question${open === 1 ? "" : "s"} · ${oneWay} one-way`;
}

/** Relative text for a time on either side of now: "in 25 min" or "3 h ago"; empty when unreadable. */
export function relativeTimeEitherWay(iso: string, nowIso: string): string {
  const then = Date.parse(iso);
  const now = Date.parse(nowIso);
  if (!Number.isFinite(then) || !Number.isFinite(now)) {
    return "";
  }
  const past = now >= then;
  const seconds = Math.floor(Math.abs(now - then) / 1000);
  let amount: string;
  if (seconds < 60) {
    amount = String(seconds) + " s";
  } else if (seconds < 3600) {
    amount = String(Math.floor(seconds / 60)) + " min";
  } else if (seconds < 86400) {
    amount = String(Math.floor(seconds / 3600)) + " h";
  } else {
    amount = String(Math.floor(seconds / 86400)) + " d";
  }
  return past ? amount + " ago" : "in " + amount;
}
