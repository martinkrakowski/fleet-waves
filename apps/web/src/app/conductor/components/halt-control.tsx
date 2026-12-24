"use client";

import { useState } from "react";
import { AlertBox, Button } from "@fleet/ui";
import type { HaltState } from "../map-schedule";
import { submitConductorHalt, type RunControlOutcome } from "../run-controls";
import styles from "../conductor.module.css";

function outcomeText(outcome: RunControlOutcome): string {
  switch (outcome.status) {
    case "ok":
      return `Halt recorded: ${outcome.outcome}`;
    case "already-requested":
    case "not-found":
      return `Run ${outcome.runId} not found`;
    case "busy":
      return `Busy: ${outcome.reason}`;
    case "refused":
    case "unavailable":
      return outcome.reason;
  }
}

const CONFIRM_BODY = (
  <p>
    {
      "Parks every run before its next external action. Does not stop a running lane, merge, push, or delete anything. Live route: POST /v1/runs/halt."
    }
  </p>
);

export function HaltControl({
  halt,
  onCompleted,
}: {
  halt: HaltState;
  onCompleted: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  async function confirmHalt(): Promise<void> {
    setSubmitting(true);
    try {
      const outcome = await submitConductorHalt();
      setResult(outcomeText(outcome));
      setOpen(false);
      if (outcome.status === "ok") {
        onCompleted();
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <span className={styles.controlGroup}>
      <Button
        size="sm"
        tone="warn"
        variant="outline"
        disabled={halt !== "clear" || submitting}
        onClick={() => {
          setResult(null);
          setOpen(true);
        }}
      >
        Halt conductor
      </Button>
      {result !== null ? (
        <span className={styles.controlOutcome} role="status">
          {result}
        </span>
      ) : null}
      <AlertBox
        open={open}
        tone="warn"
        title="Halt the conductor?"
        confirmLabel="Halt conductor"
        busy={submitting}
        confirmDisabled={submitting}
        onConfirm={() => {
          void confirmHalt();
        }}
        onCancel={() => setOpen(false)}
      >
        {CONFIRM_BODY}
      </AlertBox>
    </span>
  );
}
