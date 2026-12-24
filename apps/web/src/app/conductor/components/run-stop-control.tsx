"use client";

import { useState } from "react";
import { AlertBox, Button } from "@fleet/ui";
import type { ScheduleRowView, StopMode } from "../map-schedule";
import {
  canRequestForceStop,
  canRequestGracefulStop,
  stopStatusText,
} from "../schedule-view";
import { submitRunStop, type RunControlOutcome } from "../run-controls";
import styles from "../conductor.module.css";

function outcomeText(outcome: RunControlOutcome): string {
  switch (outcome.status) {
    case "ok":
      return `Stop recorded: ${outcome.outcome}`;
    case "already-requested":
      return `Stop already requested for run ${outcome.runId}`;
    case "not-found":
      return `Run ${outcome.runId} not found`;
    case "busy":
      return `Busy: ${outcome.reason}`;
    case "refused":
    case "unavailable":
      return outcome.reason;
  }
}

function confirmBody(row: ScheduleRowView, mode: StopMode): string {
  const route = `Live route: POST /v1/runs/:id/stop (mode: ${mode}, expectedRevision: ${row.revision}).`;
  if (mode === "graceful") {
    return (
      `Records a graceful stop for run ${row.runId}; the running attempt may ` +
      "finish; its work is collected, gated and kept on the branch; then the " +
      `run ends as stopped. Does not merge, push, revert or delete anything; ` +
      `a stopped run cannot be resumed. ${route}`
    );
  }
  return (
    `Records a forced stop for run ${row.runId}; the conductor stops its ` +
    "running attempt and ends the run as stopped once the runner confirms; " +
    "if the runner does not confirm, the run parks as stop-unconfirmed. " +
    "Uncommitted work in the attempt's worktree is abandoned. Does not " +
    "merge, push, revert or delete anything; a stopped run cannot be " +
    `resumed. ${route}`
  );
}

function StopButton({
  row,
  mode,
  label,
  disabled,
  onCompleted,
}: {
  row: ScheduleRowView;
  mode: StopMode;
  label: string;
  disabled: boolean;
  onCompleted: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  async function confirmStop(): Promise<void> {
    setSubmitting(true);
    try {
      const outcome = await submitRunStop(row.runId, mode, row.revision);
      setResult(outcomeText(outcome));
      setOpen(false);
      if (outcome.status === "ok" || outcome.status === "already-requested") {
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
        tone={mode === "force" ? "danger" : "neutral"}
        variant="outline"
        disabled={disabled || submitting}
        onClick={() => {
          setResult(null);
          setOpen(true);
        }}
      >
        {label}
      </Button>
      {result !== null ? (
        <span className={styles.controlOutcome} role="status">
          {result}
        </span>
      ) : null}
      <AlertBox
        open={open}
        tone="danger"
        title={mode === "force" ? "Stop the run now?" : "Stop the run?"}
        confirmLabel={label}
        busy={submitting}
        confirmDisabled={submitting}
        onConfirm={() => {
          void confirmStop();
        }}
        onCancel={() => setOpen(false)}
      >
        <p>{confirmBody(row, mode)}</p>
      </AlertBox>
    </span>
  );
}

export function RunStopControl({
  row,
  onCompleted,
}: {
  row: ScheduleRowView;
  onCompleted: () => void;
}) {
  const status = stopStatusText(row);
  const graceful = canRequestGracefulStop(row);
  const force = canRequestForceStop(row);
  if (!graceful && !force && status === null) {
    return null;
  }
  return (
    <span className={styles.controlGroup}>
      {status !== null ? (
        <span className={styles.controlStatus}>{status}</span>
      ) : null}
      {graceful ? (
        <StopButton
          row={row}
          mode="graceful"
          label="Stop"
          disabled={false}
          onCompleted={onCompleted}
        />
      ) : null}
      {force ? (
        <StopButton
          row={row}
          mode="force"
          label="Stop now"
          disabled={false}
          onCompleted={onCompleted}
        />
      ) : null}
    </span>
  );
}
