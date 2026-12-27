"use client";

import { useEffect, useId, useState } from "react";
import Link from "next/link";
import {
  AlertBox,
  Banner,
  Button,
  Card,
  CardBody,
  CardHeader,
  TextInput,
} from "@fleet/ui";
import type { CliHint } from "../live-view";
import type { AttemptPageData } from "../live";
import type { AttemptDetail } from "../map-inspect";
import {
  ATTEMPT_ACTION_OPS,
  ACTION_SPECS,
  actionDisabledReason,
  buildActionRequest,
  parseActionResponse,
  requestAttemptAcceptance,
  writeAnswerPayload,
  UNKNOWN_OUTCOME_FOLLOW_UP,
  WRITE_LIMIT_MS,
  noAnswerArrived,
  unknownTitle,
  type AttemptWriteOp,
} from "../attempt-actions";
import {
  attemptWrites,
  mayStart,
  spokenResult,
  useAttemptWrite,
  type AttemptBanner,
  type AttemptWriteName,
} from "../attempt-write-state";
import {
  elapsedText,
  ignoreSecondClick,
  runningLine,
  startTicking,
  stopBesideText,
  waitingReason,
} from "../attempt-running";
import {
  acceptanceConfirmCopy,
  acceptanceEligibility,
  buildAcceptanceRequest,
} from "../acceptance-view";
import {
  postWriteOperation,
  type PostWriteOperationResult,
} from "../../../lib/web-session";
import styles from "../attempt.module.css";

/**
 * The write sender, injectable for tests. The default sends through
 * `postWriteOperation`, which posts to the same-origin `/api/write` route
 * backed by `lib/write-proxy.ts` — the browser never calls `/v1` directly.
 */
export type AttemptWriteExecutor = (input: {
  operationId: AttemptWriteOp;
  params: Readonly<Record<string, string>>;
  payload: unknown;
}) => Promise<PostWriteOperationResult>;

const defaultExecuteWrite: AttemptWriteExecutor = (input) =>
  postWriteOperation({ ...input, timeoutMs: WRITE_LIMIT_MS[input.operationId] });

const writeLabel = (write: AttemptWriteName): string =>
  write === "acceptance" ? "Request acceptance" : ACTION_SPECS[write].label;

/** The line under the actions for each running write. It alone ticks, and is not a live region. */
function RunningLine({
  attemptId,
  write,
  startedAtMs,
  reasonId,
}: {
  attemptId: string;
  write: AttemptWriteName;
  startedAtMs: number;
  /** Set on the one line that says what the other actions wait for. */
  reasonId?: string;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(
    () =>
      startTicking(() => {
        const now = Date.now();
        setNowMs(now);
        attemptWrites.noteSlow(attemptId, write, writeLabel(write), WRITE_LIMIT_MS[write], now);
      }, document),
    [attemptId, write, startedAtMs],
  );
  return (
    <p>
      {runningLine(writeLabel(write), startedAtMs, nowMs, WRITE_LIMIT_MS[write])}
      {reasonId !== undefined ? <>{" "}<span id={reasonId}>{waitingReason(write)}</span></> : null}
    </p>
  );
}

function ResultBanner({ banner }: { banner: AttemptBanner }) {
  return (
    <Banner tone={banner.tone} title={banner.title} className={styles.actionBanner}>
      <p>{banner.detail}</p>
      {banner.followUp !== undefined ? <p>{banner.followUp}</p> : null}
      {banner.runId !== undefined ? (
        <p>
          Run <code>{banner.runId}</code> owns this attempt.{" "}
          <Link href="/conductor">Open the run in Conductor</Link>.
        </p>
      ) : null}
    </Banner>
  );
}

export function LiveOperationsCard({
  data,
  attempt,
  hints,
  isOffline,
  onCopied,
  executeWrite = defaultExecuteWrite,
}: {
  data: AttemptPageData;
  /** The live attempt when `data.view === "found"`, else null. */
  attempt: AttemptDetail | null;
  hints: readonly CliHint[];
  isOffline: boolean;
  onCopied: (message: string) => void;
  executeWrite?: AttemptWriteExecutor;
}) {
  const [pendingOp, setPendingOp] = useState<AttemptWriteOp | null>(null);
  const writes = useAttemptWrite(data.attemptId);
  const slots = [writes.action, writes.stop];
  // A running stop holds every action back, so its line gives the reason.
  const holding = writes.stop.running ?? writes.action.running;
  const reasonId = useId();
  const acceptancePending = writes.action.running === "acceptance";
  const [acceptanceOpen, setAcceptanceOpen] = useState(false);
  const [reviewerModel, setReviewerModel] = useState("");
  const eligibility = acceptanceEligibility(data);
  const acceptanceRequest =
    eligibility.eligible && attempt !== null
      ? buildAcceptanceRequest(
          attempt.id,
          eligibility.candidateHeadSha,
          reviewerModel,
        )
      : null;
  const confirmCopy =
    eligibility.eligible && attempt !== null
      ? acceptanceConfirmCopy(
          attempt.id,
          eligibility.candidateHeadSha,
          reviewerModel,
        )
      : null;

  async function copy(hint: CliHint): Promise<void> {
    try {
      await navigator.clipboard.writeText(hint.command);
      onCopied(`Copied: ${hint.command}`);
    } catch {
      onCopied("Copy failed; select the command text instead");
    }
  }

  /** `reload`: completed and unknown outcomes may have changed the record. */
  function finish(write: AttemptWriteName, bannerState: AttemptBanner, reload: boolean): void {
    attemptWrites.setBanner(data.attemptId, write, bannerState);
    attemptWrites.finish(data.attemptId, write, spokenResult(bannerState), reload);
  }

  /** How long a write has taken, from the clock and the start it was given. */
  const elapsed = (startedAtMs: number): string => elapsedText(Date.now() - startedAtMs);

  // A trigger stays focusable while a write runs, so the click is refused here.
  function openWhenFree(write: AttemptWriteName, open: () => void): void {
    if (mayStart(attemptWrites.get(data.attemptId), write)) open();
  }

  function confirmAction(op: AttemptWriteOp): void {
    if (attempt === null) {
      setPendingOp(null);
      return;
    }
    const nowMs = Date.now();
    const send = () => sendAction(op, attempt, nowMs);
    const started = attemptWrites.start(data.attemptId, op, ACTION_SPECS[op].label, send, nowMs);
    if (started === null) return;
    setPendingOp(null);
    ignoreSecondClick(window);
  }

  async function sendAction(op: AttemptWriteOp, attempt: AttemptDetail, startedAtMs: number): Promise<void> {
    const spec = ACTION_SPECS[op];
    const request = buildActionRequest(op, attempt);
    if (!request.ok) {
      finish(
        op,
        {
          tone: "warn",
          title: `${spec.label} refused`,
          detail: request.reason,
        },
        false,
      );
      return;
    }
    const result = await executeWrite({
      operationId: op,
      params: { attemptId: attempt.id },
      payload: request.body,
    });
    const outcome = parseActionResponse(op, result.status, writeAnswerPayload(result));
    switch (outcome.status) {
      case "completed":
        finish(
          op,
          {
            tone: "ok",
            title: `${outcome.summary} after ${elapsed(startedAtMs)}.`,
            detail: "The record is loaded again.",
          },
          true,
        );
        return;
      case "refused":
        finish(
          op,
          {
            tone: "warn",
            title: `${spec.label} refused`,
            detail: outcome.reason,
            runId: outcome.runId,
          },
          false,
        );
        return;
      case "unknown":
        finish(
          op,
          {
            tone: "warn",
            title: unknownTitle(op, noAnswerArrived(result)),
            detail: outcome.reason,
            followUp: UNKNOWN_OUTCOME_FOLLOW_UP,
          },
          true,
        );
        return;
      default:
        finish(
          op,
          {
            tone: "danger",
            title: `${spec.label} failed`,
            detail: outcome.reason,
          },
          false,
        );
    }
  }

  function confirmAcceptance(): void {
    if (
      attempt === null ||
      !eligibility.eligible ||
      acceptanceRequest === null ||
      !acceptanceRequest.ok
    ) {
      setAcceptanceOpen(false);
      return;
    }
    const head = eligibility.candidateHeadSha;
    const nowMs = Date.now();
    const send = () => sendAcceptance(attempt, head, nowMs);
    const started = attemptWrites.start(data.attemptId, "acceptance", "Request acceptance", send, nowMs);
    if (started === null) return;
    setAcceptanceOpen(false);
    ignoreSecondClick(window);
  }

  async function sendAcceptance(
    attempt: AttemptDetail,
    candidateHeadSha: string,
    startedAtMs: number,
  ): Promise<void> {
    const result = await requestAttemptAcceptance({
      attemptId: attempt.id,
      candidateHeadSha,
      reviewerModel: reviewerModel,
    });
    let banner: AttemptBanner;
    if (result.ok && result.outcome === "accepted") {
      banner = {
        tone: "ok",
        title: `Request acceptance: the API answered 'accepted' after ${elapsed(startedAtMs)}.`,
        detail: `Receipt ${result.receiptId} at head ${result.candidateHeadSha}. The record is loaded again.`,
      };
    } else if (result.ok && result.outcome === "rejected") {
      banner = {
        tone: "warn",
        title: "Acceptance rejected.",
        detail: result.reason,
      };
    } else if (!result.ok && (result.kind === "timeout" || result.kind === "unknown")) {
      banner = {
        tone: "warn",
        title: unknownTitle("acceptance", result.noAnswer === true),
        detail: result.reason,
        followUp: UNKNOWN_OUTCOME_FOLLOW_UP,
      };
    } else if (!result.ok && result.kind === "malformed-response") {
      // An acceptance was recorded, for another head than the one confirmed.
      banner = {
        tone: "warn",
        title: "Acceptance answer named a different head.",
        detail: result.reason,
        followUp: UNKNOWN_OUTCOME_FOLLOW_UP,
      };
    } else {
      banner = {
        tone: "danger",
        title: "Request acceptance failed.",
        detail: result.reason,
      };
    }
    // The write has settled; the next read is the truth, never an optimistic one.
    finish("acceptance", banner, true);
  }

  return (
    <Card>
      <CardHeader
        title="Operations"
        subtitle="live · writes go through the same-origin web proxy"
      />
      <CardBody>
        <p>
          Each action opens a confirmation first; nothing is written on click
          alone. Whether an operation is allowed is decided by the API, not by
          this page.
        </p>
        {ATTEMPT_ACTION_OPS.map((op) => {
          const spec = ACTION_SPECS[op];
          const disabledReason = actionDisabledReason(op, data, isOffline);
          const held = !mayStart(writes, op);
          const disabled = disabledReason !== null || held;
          return (
            <div key={op} className={styles.actionRow}>
              <Button
                variant="outline"
                tone={spec.tone}
                disabled={disabledReason !== null}
                aria-disabled={disabled ? "true" : undefined}
                aria-describedby={held ? reasonId : undefined}
                onClick={() => openWhenFree(op, () => setPendingOp(op))}
              >
                {spec.label}
              </Button>
              {disabledReason !== null ? (
                <p className={styles.cliDisabled}>{disabledReason}</p>
              ) : null}
              <AlertBox
                open={pendingOp === op}
                tone={spec.tone === "danger" ? "danger" : "neutral"}
                title={`${spec.label} attempt ${data.attemptId}?`}
                confirmLabel={spec.label}
                confirmDisabled={held}
                onConfirm={() => confirmAction(op)}
                onCancel={() => setPendingOp(null)}
              >
                <p>{spec.does}</p>
                <p>{spec.doesNot}</p>
                <p>{spec.routeNote}</p>
                {op === "stop" && writes.action.running !== null ? (
                  <p>{stopBesideText(writeLabel(writes.action.running))}</p>
                ) : null}
              </AlertBox>
            </div>
          );
        })}
        <div className={styles.actionRow}>
          <Button
            variant="outline"
            tone="neutral"
            disabled={!eligibility.eligible}
            aria-disabled={!eligibility.eligible || holding !== null ? "true" : undefined}
            aria-describedby={holding !== null ? reasonId : undefined}
            onClick={() => openWhenFree("acceptance", () => setAcceptanceOpen(true))}
          >
            Request acceptance
          </Button>
          {!eligibility.eligible ? (
            <p className={styles.cliDisabled}>{eligibility.reason}</p>
          ) : null}
          {eligibility.eligible ? (
            <>
              <TextInput
                label="Reviewer model"
                value={reviewerModel}
                onChange={(event) => setReviewerModel(event.target.value)}
                disabled={acceptancePending}
                placeholder="the reviewer's model, never a default"
              />
              {eligibility.reviewerSeat !== null ? (
                <p className={styles.cliDisabled}>
                  Recorded reviewer seat: {eligibility.reviewerSeat} (a seat
                  role, not a model).
                </p>
              ) : null}
              <AlertBox
                open={acceptanceOpen}
                tone="accent"
                title={`Request acceptance for attempt ${data.attemptId}?`}
                confirmLabel="Request acceptance"
                cancelLabel="Cancel"
                confirmDisabled={
                  acceptancePending ||
                  acceptanceRequest === null ||
                  !acceptanceRequest.ok
                }
                onConfirm={() => confirmAcceptance()}
                onCancel={() => setAcceptanceOpen(false)}
              >
                {acceptanceRequest !== null && acceptanceRequest.ok ? (
                  <>
                    <p>{confirmCopy?.does}</p>
                    <p>{confirmCopy?.doesNot}</p>
                    <p>{confirmCopy?.route}</p>
                  </>
                ) : (
                  <p>Reviewer model is required.</p>
                )}
              </AlertBox>
            </>
          ) : null}
        </div>
        {slots.map(({ running, startedAtMs }) =>
          running !== null && startedAtMs !== null ? (
            <RunningLine
              key={`${running}:${startedAtMs}`}
              attemptId={data.attemptId}
              write={running}
              startedAtMs={startedAtMs}
              reasonId={running === holding ? reasonId : undefined}
            />
          ) : null,
        )}
        {writes.action.banner !== null ? <ResultBanner banner={writes.action.banner} /> : null}
        {writes.stop.banner !== null ? <ResultBanner banner={writes.stop.banner} /> : null}
        <div className={styles.notOfferedWrap}>
          <p className={styles.cliCommand}>
            Copy a command to run the same action with the fleet-v2 CLI (add{" "}
            <code>--state-dir &lt;path&gt;</code> when your installation uses
            one).
          </p>
        </div>
        {hints.map((hint) => (
          <div key={hint.op} className={styles.cliHint}>
            <b>{hint.label}</b>
            <p>{hint.does}</p>
            <p>{hint.doesNot}</p>
            {hint.disabledReason !== null ? (
              <div className={styles.cliCommand} aria-disabled="true">
                <code>{hint.command}</code>
              </div>
            ) : (
              <div className={styles.cliCommand}>
                <code>{hint.command}</code>
              </div>
            )}
            {hint.disabledReason !== null ? (
              <p className={styles.cliDisabled}>{hint.disabledReason}</p>
            ) : null}
            <Button
              variant="outline"
              disabled={hint.disabledReason !== null}
              aria-label={`Copy command: ${hint.command}`}
              onClick={() => void copy(hint)}
            >
              Copy
            </Button>
          </div>
        ))}
      </CardBody>
    </Card>
  );
}
