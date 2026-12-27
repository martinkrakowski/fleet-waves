/**
 * The rules of the review-and-write step: whether a write may be offered, the
 * text its confirmation carries, and the state the three answers of the step
 * are shown in.
 *
 * Pure and browser-safe: no `node:*` import, no fetch and no clock. The
 * answers arrive as the typed `SetupResult` values of `setup-client.ts`, which
 * decoded them once at the boundary; nothing here reads raw HTTP text.
 */

import { isRecord } from "../setup-client";
import type { SetupDraft } from "../setup-draft";
import type {
  SetupDoctorLine,
  SetupFailureReason,
  SetupResult,
  SetupState,
  SetupValidation,
  SetupWrite,
} from "../setup-types";

/** What every refused answer says, in words a page may show. */
const FAILURE_TEXT: Readonly<Record<SetupFailureReason, string>> = {
  "already-open": "Setup is already open in another browser tab.",
  conflict: "The installation file changed on disk since it was read.",
  "fragment-kept": "The setup link stayed in the address bar, so nothing was sent.",
  invalid: "The setup route refused the answer as invalid.",
  malformed: "The answer of the setup route could not be read.",
  "missing-session": "This browser tab holds no setup session.",
  "no-installation-file": "There is no installation file.",
  "not-setup-mode": "This installation is not in setup mode.",
  refused: "The setup route refused the request.",
  "server-error": "The setup route failed.",
  "session-expired": "The setup session has expired.",
  "storage-unavailable": "This browser refused to keep the setup session.",
  unauthorized: "The setup request was not allowed.",
  unreachable: "The setup route could not be reached.",
};

/** The text of one refused answer. Never a value of the answer itself. */
export function failureText(reason: SetupFailureReason): string {
  return FAILURE_TEXT[reason];
}

/** The state of the validation answer, as the step shows it. */
export type ValidationView =
  | { readonly kind: "valid"; readonly diff: SetupValidation["diff"] }
  | { readonly kind: "invalid"; readonly reason: string; readonly errors: readonly string[] };

/**
 * The validation answer as the step shows it. A refused answer and a draft
 * the validator refused are both invalid: the confirm stays disabled in both.
 */
export function reduceValidation(result: SetupResult<SetupValidation>): ValidationView {
  if (!result.ok) {
    return { kind: "invalid", reason: failureText(result.reason), errors: [] };
  }
  if (!result.value.ok) {
    return { kind: "invalid", reason: "The loader refused this draft.", errors: result.value.errors };
  }
  return { kind: "valid", diff: result.value.diff };
}

/** The state of the write answer, as the step shows it. */
export type WriteView =
  | { readonly kind: "written"; readonly file: string; readonly hash: string }
  | { readonly kind: "refused"; readonly reason: string; readonly errors: readonly string[] };

/**
 * The write answer as the step shows it. Only the answer that names the new
 * file is a write; a refused answer is never reported as one.
 */
export function reduceWrite(result: SetupResult<SetupWrite>): WriteView {
  if (!result.ok) {
    return { kind: "refused", reason: failureText(result.reason), errors: result.detail?.errors ?? [] };
  }
  return { kind: "written", file: result.value.file, hash: result.value.hash };
}

/** The state of the doctor answer, as the step shows it. */
export type DoctorView =
  | { readonly kind: "done"; readonly lines: readonly SetupDoctorLine[] }
  | { readonly kind: "unknown"; readonly reason: string };

/**
 * The doctor answer as the step shows it. A refused or broken stream leaves
 * the checks unknown; it never reports them as good.
 */
export function reduceDoctor(result: SetupResult<readonly SetupDoctorLine[]>): DoctorView {
  if (!result.ok) {
    return { kind: "unknown", reason: failureText(result.reason) };
  }
  return { kind: "done", lines: result.value };
}

/** What a draft holds, so a validation is matched with the draft it was made from. */
export function draftFingerprint(draft: SetupDraft): string {
  return JSON.stringify({ candidate: draft.candidate, withheld: draft.withheld });
}

/** A validation of one draft, with the draft it was made from. */
export type CheckedDraft = {
  readonly fingerprint: string;
  readonly result: SetupResult<SetupValidation>;
};

/** What the step knows when it decides whether a write may be offered. */
export type WriteReadiness = {
  /** Whether an installation file exists already. */
  readonly state: SetupState;
  /** The draft that would be written. */
  readonly draft: SetupDraft;
  /** The validation of a draft, or `null` when none was made. */
  readonly checked: CheckedDraft | null;
  /** Whether a call of the step is in flight. */
  readonly busy: boolean;
  /** Whether this step holds a successful write result. */
  readonly written: boolean;
};

/**
 * Why a write may not be offered, or `null` when it may. The one place that
 * decides: the step shows the reason, and the confirm follows it.
 */
export function writeBlocker({
  state,
  draft,
  checked,
  busy,
  written,
}: WriteReadiness): string | null {
  if (written) {
    return "The installation file was written by this step.";
  }
  if (state.exists) {
    return "An installation file exists already; this step writes a first-run file only.";
  }
  if (busy) {
    return "The setup route is busy.";
  }
  if (checked === null) {
    return "The draft has not been checked with the loader yet.";
  }
  if (checked.fingerprint !== draftFingerprint(draft)) {
    return "The draft changed since it was checked; check it again.";
  }
  const view = reduceValidation(checked.result);
  return view.kind === "invalid" ? view.reason : null;
}

/**
 * Whether a write may be offered: no installation file exists yet, the draft
 * was checked and did not change since, and nothing of the step is in flight.
 */
export function canWrite(readiness: WriteReadiness): boolean {
  return writeBlocker(readiness) === null;
}

/** What a candidate says about the agy runners in the full mode. */
export type AgyFullState = {
  /** Whether the candidate declares an agy runner in the full mode. */
  readonly turnsFullOn: boolean;
  /** The security text versions the candidate acknowledges. */
  readonly textVersions: readonly string[];
  /** Whether a full runner carries no acknowledgement of the security text. */
  readonly unacknowledged: boolean;
};

/**
 * The agy runners of a candidate, read without judging the rest of it: the
 * loader judges the candidate, this only names what the confirmation says.
 */
export function agyFullState(candidate: Readonly<Record<string, unknown>>): AgyFullState {
  const hosts = isRecord(candidate.hosts) ? Object.values(candidate.hosts) : [];
  const versions = new Set<string>();
  let turnsFullOn = false;
  let unacknowledged = false;
  for (const host of hosts) {
    if (!isRecord(host)) {
      continue;
    }
    const runner = host.runner;
    if (!isRecord(runner) || runner.kind !== "agy" || runner.agyMode !== "full") {
      continue;
    }
    turnsFullOn = true;
    const acknowledgement = runner.agyAcknowledgement;
    if (
      isRecord(acknowledgement) &&
      typeof acknowledgement.textVersion === "string" &&
      acknowledgement.textVersion.trim() !== ""
    ) {
      versions.add(acknowledgement.textVersion);
    } else {
      unacknowledged = true;
    }
  }
  return { turnsFullOn, textVersions: [...versions], unacknowledged };
}

/** The text of the write confirmation: what it does, and what it does not do. */
export type ConfirmationText = {
  readonly title: string;
  readonly lines: readonly string[];
};

/**
 * The confirmation of the write. It names what the write does, what it does
 * not do, and that the live setup route of the installation does the write.
 * When the draft turns an agy runner to the full mode, it names the security
 * text version the draft acknowledges.
 */
export function writeConfirmation(candidate: Readonly<Record<string, unknown>>): ConfirmationText {
  return {
    title: "Write the installation file",
    lines: [
      "This writes a new installation file at the location the setup route uses, with the values of this draft. The difference between the file on disk and the draft is shown on this page.",
      "It runs no lane, no forge action, no publish and no network action, and it creates no credential.",
      "The live setup route of this installation does the write; no live route of the fleet runs from it, and the page writes no file itself.",
      ...fullModeLines(candidate),
    ],
  };
}

/** The lines about the full mode, when the draft turns it on. */
function fullModeLines(candidate: Readonly<Record<string, unknown>>): readonly string[] {
  const full = agyFullState(candidate);
  if (!full.turnsFullOn) {
    return [];
  }
  const version = full.textVersions.length > 0 ? full.textVersions.join(", ") : "none named";
  const lines = [
    `This draft turns an agy runner to the full mode. The security text version it acknowledges: ${version}.`,
  ];
  if (full.unacknowledged) {
    lines.push("A full runner without a fresh acknowledgement of the security text is refused by the write.");
  }
  return lines;
}
