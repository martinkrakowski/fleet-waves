/**
 * The unsaved setup values of this tab, kept in `sessionStorage` under one key.
 *
 * A save and a load check the stored text with one decoder, so a save never
 * writes what the next load refuses. What the candidate holds is for the API to
 * check. The session id and the setup token are not part of a draft.
 *
 * Browser-safe: no `node:*` imports.
 */

import { MAX_SETUP_TEXT_BYTES, isRecord, parseJson, shape, textList } from "./setup-client";
import type { SetupStorage } from "./setup-client";

export const SETUP_DRAFT_STORAGE_KEY = "fleet.setup.draft";

export type SetupDraft = {
  readonly version: 1;
  /** The hash of the file the draft was made from, or `absent`. */
  readonly baseHash: string;
  /** The names the API left out of the draft it sent. */
  readonly withheld: readonly string[];
  readonly updatedAtIso: string;
  readonly candidate: Readonly<Record<string, unknown>>;
};

const draftShape = shape("web.setup.draft", {
  version: { kind: "literal", value: 1 },
  baseHash: { kind: "string" },
  updatedAtIso: { kind: "string" },
}, ["withheld", "candidate"]);

/** Whether the text is exactly what `toISOString` gives for its moment. */
function isIsoInstant(text: string): boolean {
  const date = new Date(text);
  return !Number.isNaN(date.getTime()) && date.toISOString() === text;
}

function decodeDraft(text: string): SetupDraft | null {
  if (new TextEncoder().encode(text).byteLength > MAX_SETUP_TEXT_BYTES) {
    return null;
  }
  const value = parseJson(text)?.value;
  const head = draftShape(value);
  if (head === null || !isRecord(value)) {
    return null;
  }
  const withheld = textList(value.withheld);
  const { candidate } = value;
  if (withheld === null || !isRecord(candidate)) {
    return null;
  }
  if (head.baseHash.trim() === "" || !isIsoInstant(head.updatedAtIso)) {
    return null;
  }
  return { ...head, withheld, candidate };
}

/** `false` when the draft breaks a rule or cannot be stored; an earlier one then stays. */
export function saveSetupDraft(draft: SetupDraft, storage?: SetupStorage): boolean {
  try {
    const text = JSON.stringify(draft);
    if (decodeDraft(text) === null) {
      return false;
    }
    (storage ?? globalThis.sessionStorage).setItem(SETUP_DRAFT_STORAGE_KEY, text);
    return true;
  } catch {
    return false;
  }
}

/** The stored draft, or `null` for anything absent or not exactly in the saved form. */
export function loadSetupDraft(storage?: SetupStorage): SetupDraft | null {
  try {
    const stored = (storage ?? globalThis.sessionStorage).getItem(SETUP_DRAFT_STORAGE_KEY);
    return stored === null ? null : decodeDraft(stored);
  } catch {
    return null;
  }
}
