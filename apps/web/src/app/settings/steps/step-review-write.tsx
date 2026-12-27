"use client";

// Built with createElement: the tsconfig keeps JSX for Next.js, so tests can only import it in this form.

import { createElement, useRef, useState } from "react";
import type { ReactNode } from "react";
import { AlertBox, Banner, Button, Card } from "@fleet/ui";

import { callSetupOperation, streamSetupDoctor } from "../setup-client";
import type { SetupDraft } from "../setup-draft";
import type {
  SetupDoctorLine,
  SetupResult,
  SetupState,
  SetupValidation,
  SetupWrite,
} from "../setup-types";
import {
  canWrite,
  draftFingerprint,
  reduceDoctor,
  reduceValidation,
  reduceWrite,
  writeBlocker,
  writeConfirmation,
} from "./review-helpers";
import type { CheckedDraft } from "./review-helpers";

export type StepReviewWriteProps = {
  /** The draft of this tab, which a write would put on disk. */
  readonly draft: SetupDraft;
  /** Whether an installation file exists already. */
  readonly state: SetupState;
  /** Called with the file the setup route wrote. */
  readonly onWritten?: (write: SetupWrite) => void;
};

/** The lines of one side of the difference, as the step shows them. */
function DiffSide({ title, lines }: { readonly title: string; readonly lines: readonly string[] }) {
  return createElement(
    "div",
    null,
    createElement("p", null, title),
    lines.length === 0
      ? createElement("p", null, "none")
      : createElement("pre", null, lines.join("\n")),
  );
}

/** The difference between the file on disk and the candidate. */
function DiffCard({ diff }: { readonly diff: SetupValidation["diff"] }) {
  return createElement(Card, {
    padded: true,
    title: "Difference with the file on disk",
    children: [
      createElement(DiffSide, {
        key: "removed",
        title: "Lines only in the file on disk:",
        lines: diff.removed,
      }),
      createElement(DiffSide, {
        key: "added",
        title: "Lines only in the candidate:",
        lines: diff.added,
      }),
    ],
  });
}

/** The report of the checks, one line per check. */
function DoctorCard({ lines }: { readonly lines: readonly SetupDoctorLine[] }) {
  return createElement(Card, {
    padded: true,
    title: "Checks",
    children: createElement(
      "ul",
      null,
      lines.map((line) =>
        createElement(
          "li",
          { key: `${line.scope}:${line.subject}:${line.check}` },
          `${line.scope} ${line.subject} — ${line.check}: ${line.status}`,
          line.detail === "" ? null : createElement("span", null, ` ${line.detail}`),
        ),
      ),
    ),
  });
}

/** What the validation answer says, as the step shows it. */
function validationNodes(checked: CheckedDraft | null): readonly ReactNode[] {
  if (checked === null) {
    return [createElement("p", { key: "unchecked" }, "This draft has not been checked yet.")];
  }
  const view = reduceValidation(checked.result);
  if (view.kind === "invalid") {
    return [
      createElement(
        Banner,
        { key: "invalid", tone: "danger", title: view.reason },
        ...view.errors.map((error) => createElement("p", { key: error }, error)),
      ),
    ];
  }
  return [createElement(DiffCard, { key: "diff", diff: view.diff })];
}

/** What the write answer says, as the step shows it. */
function writeNodes(result: SetupResult<SetupWrite> | null): readonly ReactNode[] {
  if (result === null) {
    return [];
  }
  const view = reduceWrite(result);
  if (view.kind === "written") {
    return [
      createElement(
        Banner,
        { key: "written", tone: "ok", title: "The installation file was written." },
      ),
    ];
  }
  return [
    createElement(
      Banner,
      { key: "refused", tone: "danger", title: `The write was refused: ${view.reason}` },
      ...view.errors.map((error) => createElement("p", { key: error }, error)),
    ),
  ];
}

/** What the doctor answer says, as the step shows it. */
function doctorNodes(
  result: SetupResult<readonly SetupDoctorLine[]> | null,
  running: boolean,
): readonly ReactNode[] {
  if (running) {
    return [createElement("p", { key: "running" }, "The checks are running.")];
  }
  if (result === null) {
    return [];
  }
  const view = reduceDoctor(result);
  if (view.kind === "done") {
    return [createElement(DoctorCard, { key: "doctor", lines: view.lines })];
  }
  return [
    createElement(
      Banner,
      { key: "unknown", tone: "warn", title: `The checks are unknown: ${view.reason}` },
    ),
  ];
}

export function StepReviewWrite({ draft, state, onWritten }: StepReviewWriteProps) {
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState<CheckedDraft | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [writing, setWriting] = useState(false);
  const [writeResult, setWriteResult] = useState<SetupResult<SetupWrite> | null>(null);
  const [doctorResult, setDoctorResult] = useState<SetupResult<readonly SetupDoctorLine[]> | null>(null);
  const [doctorRunning, setDoctorRunning] = useState(false);
  const checkGuard = useRef(false);
  const writeGuard = useRef(false);

  const busy = checking || writing || doctorRunning;
  const written = writeResult?.ok === true;
  const readiness = { state, draft, checked, busy, written };
  const blocker = writeBlocker(readiness);
  const confirmation = writeConfirmation(draft.candidate);

  /** The check reads the draft; it writes nothing, so it asks for no confirmation. */
  const check = async () => {
    if (checkGuard.current) {
      return;
    }
    checkGuard.current = true;
    setChecking(true);
    try {
      let result: SetupResult<SetupValidation>;
      try {
        result = await callSetupOperation("validate", { candidate: draft.candidate, keep: [] });
      } catch {
        result = { ok: false, reason: "unreachable" };
      }
      setChecked({ fingerprint: draftFingerprint(draft), result });
    } finally {
      checkGuard.current = false;
      setChecking(false);
    }
  };

  /** The one place a write is asked for, and it runs only after the confirm. */
  const confirmWrite = async () => {
    if (!canWrite(readiness)) {
      return;
    }
    if (writeGuard.current) {
      return;
    }
    writeGuard.current = true;
    setConfirming(false);
    setWriting(true);
    try {
      let result: SetupResult<SetupWrite>;
      try {
        result = await callSetupOperation("write", {
          candidate: draft.candidate,
          keep: [],
          expectedHash: "absent",
        });
      } catch {
        result = { ok: false, reason: "unreachable" };
      }
      setWriteResult(result);
      if (!result.ok) {
        return;
      }
      try {
        onWritten?.(result.value);
      } catch {
        // The file was written; a parent that fails to hear about it does not undo it.
      }
      setDoctorRunning(true);
      let doctor: SetupResult<readonly SetupDoctorLine[]>;
      try {
        doctor = await streamSetupDoctor({});
      } catch {
        doctor = { ok: false, reason: "unreachable" };
      }
      setDoctorResult(doctor);
    } finally {
      writeGuard.current = false;
      setWriting(false);
      setDoctorRunning(false);
    }
  };

  const children: ReactNode[] = [
    createElement("h2", { key: "title" }, "Review and write"),
    createElement(
      "p",
      { key: "intro" },
      "The values of this tab are client state in this browser, not a record. They are checked with the loader of the installation, and the difference with the installation file is shown before anything is written.",
    ),
  ];

  if (state.exists && !written) {
    // The edit of an existing file is a later work unit; this step writes a
    // first-run file only, so it offers no write at all.
    children.push(
      createElement(
        Banner,
        { key: "existing", tone: "warn", title: "This step handles first-run setup only" },
        createElement(
          "p",
          null,
          "An installation file exists already, so this step offers no write. Changing an existing file is not part of this step yet (UI-U4j).",
        ),
      ),
    );
  } else if (!state.exists) {
    children.push(
      createElement(Button, {
        key: "check",
        onClick: check,
        disabled: checking,
        children: checking ? "Checking…" : "Check the draft",
      }),
      createElement("p", { key: "check-note" }, "Checking reads the draft; it writes nothing."),
      ...validationNodes(checked),
      createElement(Button, {
        key: "write",
        onClick: () => setConfirming(true),
        disabled: written,
        children: "Write the installation file",
      }),
      blocker === null
        ? null
        : createElement("p", { key: "blocker", role: "alert" }, blocker),
    );
  }

  children.push(...writeNodes(writeResult), ...doctorNodes(doctorResult, doctorRunning));

  children.push(
    createElement(AlertBox, {
      key: "confirm",
      open: confirming,
      title: confirmation.title,
      confirmLabel: "Write the file",
      cancelLabel: "Do not write",
      confirmDisabled: !canWrite(readiness),
      busy: writing,
      onConfirm: confirmWrite,
      onCancel: () => setConfirming(false),
      children: confirmation.lines.map((line) => createElement("p", { key: line }, line)),
    }),
  );

  return createElement("section", null, ...children);
}
