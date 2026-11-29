"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertBox,
  Banner,
  Button,
  Card,
  CardBody,
  CardHeader,
  type SemanticTone,
} from "@fleet/ui";
import type { CliHint } from "../live-view";
import type { AttemptPageData } from "../live";
import {
  ATTEMPT_ACTION_OPS,
  ACTION_SPECS,
  actionDisabledReason,
  buildActionRequest,
  parseActionResponse,
  type AttemptWriteOp,
} from "../attempt-actions";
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
  postWriteOperation(input);

interface ActionBannerState {
  readonly tone: SemanticTone;
  readonly title: string;
  readonly detail: string;
  readonly runId?: string;
}

export function LiveOperationsCard({
  data,
  hints,
  isOffline,
  onCopied,
  onActionComplete,
  executeWrite = defaultExecuteWrite,
}: {
  data: AttemptPageData;
  hints: readonly CliHint[];
  isOffline: boolean;
  onCopied: (message: string) => void;
  onActionComplete: (announcement: string) => void;
  executeWrite?: AttemptWriteExecutor;
}) {
  const router = useRouter();
  const [pendingOp, setPendingOp] = useState<AttemptWriteOp | null>(null);
  const [inFlightOp, setInFlightOp] = useState<AttemptWriteOp | null>(null);
  const [banner, setBanner] = useState<ActionBannerState | null>(null);
  const attempt = data.view === "found" ? data.attempt : null;

  async function copy(hint: CliHint): Promise<void> {
    try {
      await navigator.clipboard.writeText(hint.command);
      onCopied(`Copied: ${hint.command}`);
    } catch {
      onCopied("Copy failed; select the command text instead");
    }
  }

  function finish(
    outcome: string,
    bannerState: ActionBannerState,
    refresh: boolean,
  ): void {
    setBanner(bannerState);
    setPendingOp(null);
    setInFlightOp(null);
    onActionComplete(outcome);
    if (refresh) {
      // Completed and unknown outcomes may have changed the record.
      void router.refresh();
    }
  }

  async function confirmAction(op: AttemptWriteOp): Promise<void> {
    if (attempt === null || inFlightOp !== null) {
      setPendingOp(null);
      return;
    }
    const spec = ACTION_SPECS[op];
    const request = buildActionRequest(op, attempt);
    if (!request.ok) {
      finish(
        `${spec.label} refused: ${request.reason}`,
        {
          tone: "warn",
          title: `${spec.label} refused`,
          detail: request.reason,
        },
        false,
      );
      return;
    }
    setInFlightOp(op);
    const result = await executeWrite({
      operationId: op,
      params: { attemptId: attempt.id },
      payload: request.body,
    });
    const outcome = result.ok
      ? parseActionResponse(op, result.status, result.body)
      : parseActionResponse(op, result.status, result.body ?? { error: result.error });
    switch (outcome.status) {
      case "completed":
        finish(
          `${outcome.summary} ${outcome.outcome}`,
          {
            tone: "ok",
            title: outcome.summary,
            detail: outcome.outcome,
          },
          true,
        );
        return;
      case "refused":
        finish(
          `${spec.label} refused: ${outcome.reason}`,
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
          `${spec.label} outcome unknown: ${outcome.reason}`,
          {
            tone: "warn",
            title: `${spec.label} outcome unknown`,
            detail: outcome.reason,
          },
          true,
        );
        return;
      default:
        finish(
          `${spec.label} failed: ${outcome.reason}`,
          {
            tone: "danger",
            title: `${spec.label} failed`,
            detail: outcome.reason,
          },
          false,
        );
    }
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
          const disabled = disabledReason !== null || inFlightOp !== null;
          return (
            <div key={op} className={styles.actionRow}>
              <Button
                variant="outline"
                tone={spec.tone}
                disabled={disabled}
                aria-disabled={disabled ? "true" : undefined}
                onClick={() => setPendingOp(op)}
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
                confirmDisabled={inFlightOp !== null}
                onConfirm={() => void confirmAction(op)}
                onCancel={() => setPendingOp(null)}
              >
                <p>{spec.does}</p>
                <p>{spec.doesNot}</p>
                <p>{spec.routeNote}</p>
              </AlertBox>
            </div>
          );
        })}
        {banner !== null ? (
          <Banner tone={banner.tone} title={banner.title} className={styles.actionBanner}>
            <p>{banner.detail}</p>
            {banner.runId !== undefined ? (
              <p>
                Run <code>{banner.runId}</code> owns this attempt.{" "}
                <Link href="/conductor">Open the run in Conductor</Link>.
              </p>
            ) : null}
          </Banner>
        ) : null}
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
