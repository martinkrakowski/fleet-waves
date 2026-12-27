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
import type { ReactElement, ReactNode } from "react";
import { Banner, Button, Stepper } from "@fleet/ui";
import type { StepItem } from "@fleet/ui";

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
type Unready = Exclude<LoadState, Loaded>;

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

function withLoadedDraft(next: LoadState, draft: SetupDraft): SetupDraft {
  if (next.phase !== "ready") {
    return draft;
  }
  return {
    ...draft,
    candidate: withDetectedTools(draft.candidate, next.detection),
  };
}

type LoadSetters = {
  readonly setLoad: (next: LoadState) => void;
  readonly setDraft: (next: SetupDraft) => void;
  readonly setDraftNotKept: (value: boolean) => void;
};

function commitLoaded(next: LoadState, updated: SetupDraft, setters: LoadSetters): void {
  setters.setLoad(next);
  if (next.phase !== "ready") {
    return;
  }
  setters.setDraft(updated);
  setters.setDraftNotKept(!saveSetupDraft(updated));
}

/** Start the mount reads and stop applying their answer after unmount. */
function startSetupLoad(
  draft: SetupDraft,
  apply: (next: LoadState, updated: SetupDraft) => void,
): () => void {
  let live = true;
  void readSetup().then((next) => {
    if (live) {
      apply(next, withLoadedDraft(next, draft));
    }
  });
  return () => {
    live = false;
  };
}

type SetupLoad = {
  readonly draft: SetupDraft;
  readonly changeDraft: (next: SetupDraft) => void;
  readonly load: LoadState;
  readonly draftNotKept: boolean;
};

function useSetupLoad(): SetupLoad {
  const [draft, setDraft] = useState(() =>
    firstRunDraft(loadSetupDraft(), new Date().toISOString()),
  );
  const [load, setLoad] = useState<LoadState>({ phase: "loading" });
  const [draftNotKept, setDraftNotKept] = useState(false);

  useEffect(
    () =>
      startSetupLoad(draft, (next, updated) =>
        commitLoaded(next, updated, { setLoad, setDraft, setDraftNotKept }),
      ),
    [],
  );

  const changeDraft = (next: SetupDraft) => {
    setDraft(next);
    setDraftNotKept(!saveSetupDraft(next));
  };

  return { draft, changeDraft, load, draftNotKept };
}

type SeatControls = {
  readonly recommendation: SetupRecommendation | null;
  readonly recommendError: string | null;
  readonly onRecommend: () => void;
  readonly recommending: boolean;
  readonly violations: readonly string[];
};

type RecommendSetters = {
  readonly setRecommendation: (value: SetupRecommendation | null) => void;
  readonly setRecommendError: (value: string | null) => void;
  readonly setRecommending: (value: boolean) => void;
};

function requestSeats(
  load: LoadState,
  draft: SetupDraft,
  recommending: boolean,
  setters: RecommendSetters,
): void {
  if (load.phase !== "ready" || recommending) {
    return;
  }
  setters.setRecommending(true);
  setters.setRecommendError(null);
  void requestRecommendation(load.detection, draft.candidate).then((answer) => {
    setters.setRecommendation(answer.recommendation);
    setters.setRecommendError(answer.error);
    setters.setRecommending(false);
  });
}

/** Read the validation violations when the seats step opens. */
function watchViolations(
  current: SettingsStepId,
  load: LoadState,
  draft: SetupDraft,
  apply: (found: readonly string[]) => void,
): (() => void) | undefined {
  if (current !== "seats" || load.phase !== "ready") {
    return undefined;
  }
  let live = true;
  void readViolations(draft).then((found) => {
    if (live) {
      apply(found);
    }
  });
  return () => {
    live = false;
  };
}

function useSeats(draft: SetupDraft, load: LoadState, current: SettingsStepId): SeatControls {
  const [recommendation, setRecommendation] = useState<SetupRecommendation | null>(null);
  const [recommendError, setRecommendError] = useState<string | null>(null);
  const [recommending, setRecommending] = useState(false);
  const [violations, setViolations] = useState<readonly string[]>([]);

  useEffect(
    () => watchViolations(current, load, draft, setViolations),
    [current, load.phase],
  );

  const onRecommend = () => {
    requestSeats(load, draft, recommending, {
      setRecommendation,
      setRecommendError,
      setRecommending,
    });
  };

  return { recommendation, recommendError, onRecommend, recommending, violations };
}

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

type StepView = {
  readonly steps: readonly SettingsStepId[];
  readonly index: number;
  readonly current: SettingsStepId;
  readonly items: StepItem[];
  readonly activeLabel: ReactNode;
};

function resolveStep(candidate: SettingsCandidate, activeId: SettingsStepId | null): StepView {
  const steps = visibleSteps(candidate);
  const requested = activeId === null ? -1 : steps.indexOf(activeId);
  const index = requested < 0 ? 0 : requested;
  const current = steps[index] ?? "profile-hosts";
  const items = stepItems(steps, current);
  const activeLabel = items[index]?.label ?? current;
  return { steps, index, current, items, activeLabel };
}

function renderHead(): ReactElement {
  return createElement(
    "header",
    { className: styles.header },
    createElement("h1", { className: styles.title }, "Settings"),
  );
}

function renderShell(content: ReactNode): ReactElement {
  return createElement("main", { className: styles.page }, renderHead(), content);
}

function renderUnready(load: Unready): ReactElement {
  if (load.phase === "loading") {
    return renderShell(
      createElement("p", { className: styles.muted }, "Reading the setup state…"),
    );
  }
  if (load.phase === "session") {
    return renderShell(
      createElement(Banner, { tone: "warn", title: "Setup session" }, sessionBanner(load.reason)),
    );
  }
  return renderShell(
    createElement(
      Banner,
      { tone: "danger", title: "Setup state could not be read" },
      failureText(load.reason),
    ),
  );
}

function renderExisting(state: SetupState): ReactElement | null {
  if (!state.exists) {
    return null;
  }
  return renderShell(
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

function renderNotKept(show: boolean): ReactNode {
  if (!show) {
    return null;
  }
  return createElement(
    Banner,
    { tone: "danger", title: "This change is not kept in this tab" },
    createElement("p", null, "The browser could not store this draft; the earlier stored value stays."),
  );
}

type EditorProps = {
  readonly load: Loaded;
  readonly draft: SetupDraft;
  readonly draftNotKept: boolean;
  readonly view: StepView;
  readonly seats: SeatControls;
  readonly onChange: (next: SetupDraft) => void;
  readonly onMove: (delta: number) => void;
};

function renderEditor(props: EditorProps): ReactElement {
  const { load, draft, draftNotKept, view, seats, onChange, onMove } = props;
  return createElement(
    "main",
    { className: styles.page },
    renderHead(),
    createElement(
      Banner,
      { tone: "warn", title: "Unsaved values are client state in this browser, not a record" },
      createElement("p", null, "Each change stays in this browser tab until the installation file is written."),
    ),
    renderNotKept(draftNotKept),
    createElement(Stepper, { steps: view.items, className: styles.stepper }),
    createElement(
      "div",
      { className: styles.body },
      stepContent(view.current, view.activeLabel, load, draft, onChange, seats),
    ),
    createElement(
      "div",
      { className: styles.controls },
      createElement(Button, {
        onClick: () => onMove(-1),
        disabled: view.index === 0,
        children: "Back",
      }),
      createElement(Button, {
        onClick: () => onMove(1),
        disabled: view.index === view.steps.length - 1,
        children: "Next",
      }),
      createElement("span", { className: styles.note }, `${view.index + 1} of ${view.steps.length}`),
    ),
  );
}

export function SettingsClient() {
  const { draft, changeDraft, load, draftNotKept } = useSetupLoad();
  const [activeId, setActiveId] = useState<SettingsStepId | null>(null);
  const view = resolveStep(draft.candidate, activeId);
  const seats = useSeats(draft, load, view.current);

  const move = (delta: number) => {
    const target = view.steps[view.index + delta];
    if (target !== undefined) {
      setActiveId(target);
    }
  };

  if (load.phase !== "ready") {
    return renderUnready(load);
  }
  const existing = renderExisting(load.state);
  if (existing !== null) {
    return existing;
  }
  return renderEditor({
    load,
    draft,
    draftNotKept,
    view,
    seats,
    onChange: changeDraft,
    onMove: move,
  });
}
