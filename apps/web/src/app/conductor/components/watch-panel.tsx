"use client";

import { useEffect, useRef, useState } from "react";
import {
  Banner,
  Button,
  Card,
  CardBody,
  CardHeader,
  RouteChip,
} from "@fleet/ui";
import { formatPlainWatchText } from "../map-watch";
import {
  createWatchController,
  initialWatchState,
  type WatchController,
  type WatchPanelState,
} from "../watch-client";
import styles from "../conductor.module.css";

/**
 * The read-only watch panel of one run.
 *
 * The component is pure view: it drives `createWatchController` from a
 * single effect — `start()` on mount, `stop()` on unmount or a change of
 * `runId` — and renders the state the controller publishes. It holds no
 * timer, no `fetch` and no visibility listener; every read, every poll
 * generation and every cursor belongs to the controller.
 *
 * Every answer that is not a readable stream is missing data of its own:
 * `unavailable`, `refused`, `budget-exhausted`, `not-configured` and
 * `not-found` are banners or plain sentences with the sanitized reason,
 * never an empty `ok` stream. `not-found` and an `ok` that has recorded no
 * line yet are information ("no log exists yet"), not errors and not live
 * streams. Lines render strictly as escaped React text inside
 * `<pre><code>`; nothing is parsed, linked or injected.
 */

function statusBanners(state: WatchPanelState) {
  if (state.status === "unavailable") {
    return (
      <Banner tone="warn" title="Watch read unavailable">
        <p>{state.reason}</p>
        <p className={styles.watchMeta}>
          No stream was read: this is missing data, not an empty stream.
        </p>
      </Banner>
    );
  }
  if (state.status === "refused") {
    return (
      <Banner tone="warn" title="Watch read refused">
        <p>{state.reason}</p>
        <p className={styles.watchMeta}>
          No stream was read: this is missing data, not an empty stream.
        </p>
      </Banner>
    );
  }
  if (state.status === "budget-exhausted") {
    return (
      <Banner tone="warn" title="Watch read budget exhausted">
        <p>{state.reason}</p>
        <p className={styles.watchMeta}>
          No stream was read: this is missing data, not an empty stream.
        </p>
      </Banner>
    );
  }
  if (state.status === "not-configured") {
    return (
      <Banner tone="neutral" title="api boundary is not configured">
        <p>
          No watch read was made: the API boundary is not configured, so no
          run log can be read here.
        </p>
      </Banner>
    );
  }
  return null;
}

export function WatchPanel({
  runId,
  configured,
  onClose,
}: {
  runId: string;
  configured: boolean;
  onClose?: () => void;
}) {
  const [current, setState] = useState<WatchPanelState>(() =>
    initialWatchState(runId),
  );
  const controllerRef = useRef<WatchController | null>(null);

  useEffect(() => {
    const controller = createWatchController({
      runId,
      configured,
      onState: (next) => {
        // An answer for another run is never shown under this run's id.
        if (next.runId === runId) {
          setState(next);
        }
      },
    });
    controllerRef.current = controller;
    controller.start();
    return () => {
      controllerRef.current = null;
      controller.stop();
    };
  }, [runId, configured]);

  // The effect that switches the controller runs after render, so a render
  // with a new runId still holds the previous run's state for one pass.
  // Never show those lines under the new run's id: until the new controller
  // publishes, render the empty initial state of this run.
  const state =
    current.runId === runId ? current : initialWatchState(runId);

  const plainText = formatPlainWatchText(state.lines);

  const chip =
    state.paused === true
      ? "paused"
      : state.status === "streaming" || state.status === "eof"
        ? `live · GET /v1/runs/${runId}/watch`
        : "unavailable · not read";

  let output;
  if (state.status === "not-found") {
    output = <p className={styles.watchMeta}>No log exists for this run yet.</p>;
  } else if (state.noOutputYet) {
    output = <p className={styles.watchMeta}>No output recorded yet.</p>;
  } else if (
    (state.status === "streaming" || state.status === "eof") &&
    state.lines.length > 0
  ) {
    output = (
      <pre className={styles.watchOutput} tabIndex={0} role="region" aria-label="Watch output">
        <code>{plainText}</code>
      </pre>
    );
  } else if (state.status === "idle") {
    output = <p className={styles.watchMeta}>waiting for the first read</p>;
  } else {
    output = (
      <p className={styles.watchMeta}>
        nothing to show for this status yet; the reason is on the banner above
      </p>
    );
  }

  return (
    <Card>
      <CardHeader
        title="Watch"
        subtitle="read-only stream · secret spans redacted at ingestion · client view buffer only"
        actions={<RouteChip>{chip}</RouteChip>}
      />
      <CardBody>
        {configured === false ? (
          <Banner tone="neutral" title="api boundary is not configured">
            <p>
              No watch read was made: the API boundary is not configured on
              this station, so no run log can be read here.
            </p>
          </Banner>
        ) : null}
        {statusBanners(state)}
        {state.notice !== null ? (
          <p className={styles.watchNotice}>{state.notice}</p>
        ) : null}
        <div className={styles.watchControls}>
          {state.paused === true ? (
            <Button
              size="sm"
              onClick={() => controllerRef.current?.resume()}
              aria-label="resume polling"
            >
              Resume
            </Button>
          ) : (
            <Button
              size="sm"
              onClick={() => controllerRef.current?.pause()}
              aria-label="pause polling"
            >
              Pause
            </Button>
          )}
          <p className={styles.watchMeta}>
            Pauses or resumes the polls of this browser tab only; the server
            log is untouched, and this view is not a server record.
          </p>
          <Button
            size="sm"
            onClick={() => controllerRef.current?.refresh()}
            aria-label="refresh now"
          >
            Refresh
          </Button>
          <Button
            size="sm"
            onClick={() => controllerRef.current?.clear()}
            aria-label="clear the view buffer"
          >
            Clear view
          </Button>
          <p className={styles.watchMeta}>
            Clears this tab's display buffer only; server logs are untouched,
            and this view is not a server record.
          </p>
          {onClose !== undefined ? (
            <Button size="sm" onClick={onClose} aria-label="close the watch view">
              Close
            </Button>
          ) : null}
        </div>
        {output}
      </CardBody>
    </Card>
  );
}
