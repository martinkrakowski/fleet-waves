"use client";

/**
 * The first-run setup client of `/settings`.
 *
 * The session exchange runs once at module scope in the browser. On mount the
 * page reads `state` and `detect` through the setup client and starts a draft
 * from `loadSetupDraft` with every detected installed tool added. Each draft
 * change is stored in this tab with `saveSetupDraft`; a refusal is shown on
 * screen. Steps change only the draft in this tab. `StepReviewWrite` is the one
 * component that writes an installation file, and it writes only from its own
 * confirmation.
 */
import { createElement, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Banner, Button, Stepper } from "@fleet/ui";

import {
  callSetupOperation,
  openSetupSession,
} from "./setup-client";
import { loadSetupDraft, saveSetupDraft } from "./setup-draft";
import type { SetupDraft } from "./setup-draft";
import {
  firstRunDraft,
  recommendBody,
  sessionBanner,
  stepItems,
  visibleSteps,
  withDetectedTools,
} from "./settings-shell";
import type { SettingsCandidate, SettingsStepId } from "./settings-shell";
import type {
  SetupDetection,
  SetupFailureReason,
  SetupRecommendation,
  SetupResult,
  SetupState,
} from "./setup-types";
import { failureText } from "./steps/review-helpers";
import { StepAgySecurity } from "./steps/step-agy-security";
import { StepIsolation } from "./steps/step-isolation";
import { StepProfileHosts } from "./steps/step-profile-hosts";
import { StepReviewWrite } from "./steps/step-review-write";
import { StepSeats } from "./steps/step-seats";
import { StepTools } from "./steps/step-tools";
import styles from "./settings.module.css";

const TOOL_IDS = ["claude-code", "opencode", "grok", "agy"] as const;

const SESSION_REASONS: ReadonlySet<SetupFailureReason> = new Set([
  "already-open",
  "missing-session",
  "not-setup-mode",
  "session-expired",
]);

/** Before hydration, exchange the URL fragment token once in the browser. */
const sessionExchange: Promise<SetupResult<null> | null> | null =
  typeof window === "undefined" ? null : openSetupSession().catch(() => null);

type LoadState =
  | { readonly phase: "loading" }
  | { readonly phase: "session"; readonly reason: SetupFailureReason }
  | { readonly phase: "error"; readonly reason: SetupFailureReason }
  | {
      readonly phase: "ready";
      readonly state: SetupState;
      readonly detection: SetupDetection;
    };

type Loaded = Extract<LoadState, { readonly phase: "ready" }>;

function refusalPhase(reason: SetupFailureReason): "session" | "error" {
  return SESSION_REASONS.has(reason) ? "session" : "error";
}

/** Read the session outcome first, then the state and the tool detection. */
async function readSetup(): Promise<LoadState> {
  const session = sessionExchange === null ? null : await sessionExchange;
  if (session !== null && !session.ok) {
    return { phase: "session", reason: session.reason };
  }
  const [state, detect] = await Promise.all([
    callSetupOperation("state"),
    callSetupOperation("detect", { enabledTools: TOOL_IDS }),
  ]);
  if (!state.ok) {
    return { phase: refusalPhase(state.reason), reason: state.reason };
  }
  if (!detect.ok) {
    return { phase: refusalPhase(detect.reason), reason: detect.reason };
  }
  return { phase: "ready", state: state.value, detection: detect.value };
}

async function requestRecommendation(
  detection: SetupDetection,
  candidate: SettingsCandidate,
): Promise<{ readonly recommendation: SetupRecommendation | null; readonly error: string | null }> {
  const result = await callSetupOperation("recommend", recommendBody(detection, candidate));
  return result.ok
    ? { recommendation: result.value, error: null }
    : { recommendation: null, error: failureText(result.reason) };
}

async function readViolations(draft: SetupDraft): Promise<readonly string[]> {
  const result = await callSetupOperation("validate", {
    candidate: draft.candidate,
    keep: draft.withheld,
  });
  return result.ok ? result.value.errors : [failureText(result.reason)];
}

type SeatControls = {
  readonly recommendation: SetupRecommendation | null;
  readonly recommendError: string | null;
  readonly onRecommend: () => void;
  readonly recommending: boolean;
  readonly violations: readonly string[];
};

function stepContent(
  id: SettingsStepId,
  label: ReactNode,
  loaded: Loaded,
  draft: SetupDraft,
  onChange: (next: SetupDraft) => void,
  seats: SeatControls,
): ReactNode {
  switch (id) {
    case "profile-hosts":
      return createElement(StepProfileHosts, { draft, onChange });
    case "tools":
      return createElement(StepTools, { detection: loaded.detection });
    case "isolation":
      return createElement(StepIsolation, { draft, onChange });
    case "agy-security":
      return createElement(StepAgySecurity, { draft, onChange });
    case "seats":
      return createElement(StepSeats, { draft, onChange, ...seats });
    case "review":
      return createElement(StepReviewWrite, { draft, state: loaded.state });
    default:
      return createElement(
        "section",
        null,
        createElement("h2", null, label),
        createElement("p", null, "This step has no controls in this view yet."),
      );
  }
}

export function SettingsClient() {
  const [draft, setDraft] = useState(() =>
    firstRunDraft(loadSetupDraft(), new Date().toISOString()),
  );
  const [load, setLoad] = useState<LoadState>({ phase: "loading" });
  const [activeId, setActiveId] = useState<SettingsStepId | null>(null);
  const [draftNotKept, setDraftNotKept] = useState(false);
  const [recommendation, setRecommendation] = useState<SetupRecommendation | null>(null);
  const [recommendError, setRecommendError] = useState<string | null>(null);
  const [recommending, setRecommending] = useState(false);
  const [violations, setViolations] = useState<readonly string[]>([]);

  useEffect(() => {
    let live = true;
    void readSetup().then((next) => {
      if (!live) {
        return;
      }
      setLoad(next);
      if (next.phase !== "ready") {
        return;
      }
      const updated: SetupDraft = {
        ...draft,
        candidate: withDetectedTools(draft.candidate, next.detection),
      };
      setDraft(updated);
      if (!saveSetupDraft(updated)) {
        setDraftNotKept(true);
      }
    });
    return () => {
      live = false;
    };
  }, []);

  const steps = visibleSteps(draft.candidate);
  const requested = activeId === null ? -1 : steps.indexOf(activeId);
  const index = requested < 0 ? 0 : requested;
  const current = steps[index] ?? "profile-hosts";
  const items = stepItems(steps, current);
  const activeLabel = items[index]?.label ?? current;

  useEffect(() => {
    if (current !== "seats" || load.phase !== "ready") {
      return;
    }
    let live = true;
    void readViolations(draft).then((found) => {
      if (live) {
        setViolations(found);
      }
    });
    return () => {
      live = false;
    };
  }, [current, load.phase]);

  const changeDraft = (next: SetupDraft) => {
    setDraft(next);
    setDraftNotKept(!saveSetupDraft(next));
  };

  const onRecommend = () => {
    if (load.phase !== "ready" || recommending) {
      return;
    }
    setRecommending(true);
    setRecommendError(null);
    void requestRecommendation(load.detection, draft.candidate).then((answer) => {
      setRecommendation(answer.recommendation);
      setRecommendError(answer.error);
      setRecommending(false);
    });
  };

  const move = (delta: number) => {
    const target = steps[index + delta];
    if (target !== undefined) {
      setActiveId(target);
    }
  };

  const head = createElement(
    "header",
    { className: styles.header },
    createElement("h1", { className: styles.title }, "Settings"),
  );

  if (load.phase === "loading") {
    return createElement(
      "main",
      { className: styles.page },
      head,
      createElement("p", { className: styles.muted }, "Reading the setup state…"),
    );
  }
  if (load.phase === "session") {
    return createElement(
      "main",
      { className: styles.page },
      head,
      createElement(Banner, { tone: "warn", title: "Setup session" }, sessionBanner(load.reason)),
    );
  }
  if (load.phase === "error" || load.phase !== "ready") {
    return createElement(
      "main",
      { className: styles.page },
      head,
      createElement(
        Banner,
        { tone: "danger", title: "Setup state could not be read" },
        failureText(load.reason),
      ),
    );
  }
  if (load.state.exists) {
    return createElement(
      "main",
      { className: styles.page },
      head,
      createElement(
        Banner,
        { tone: "warn", title: "This page handles first-run setup only" },
        createElement(
          "p",
          null,
          "An installation file exists already, so this page offers no editor.",
        ),
      ),
    );
  }

  return createElement(
    "main",
    { className: styles.page },
    head,
    createElement(
      Banner,
      { tone: "warn", title: "Unsaved values are client state in this browser, not a record" },
      createElement("p", null, "Each change stays in this browser tab until the installation file is written."),
    ),
    draftNotKept &&
      createElement(
        Banner,
        { tone: "danger", title: "This change is not kept in this tab" },
        createElement("p", null, "The browser could not store this draft; the earlier stored value stays."),
      ),
    createElement(Stepper, { steps: items, className: styles.stepper }),
    createElement(
      "div",
      { className: styles.body },
      stepContent(current, activeLabel, load, draft, changeDraft, {
        recommendation,
        recommendError,
        onRecommend,
        recommending,
        violations,
      }),
    ),
    createElement(
      "div",
      { className: styles.controls },
      createElement(Button, {
        onClick: () => move(-1),
        disabled: index === 0,
        children: "Back",
      }),
      createElement(Button, {
        onClick: () => move(1),
        disabled: index === steps.length - 1,
        children: "Next",
      }),
      createElement("span", { className: styles.note }, `${index + 1} of ${steps.length}`),
    ),
  );
}
