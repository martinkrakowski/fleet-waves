"use client";

import { createElement, useState } from "react";
import type { ChangeEvent, ComponentProps } from "react";
import { AlertBox, Banner, Button, Card, Select, TextInput } from "@fleet/ui";

import { isRecord } from "../setup-client";
import { readHostEntries } from "./host-helpers";
import {
  AGY_SECURITY_TEXT,
  AGY_SECURITY_TEXT_VERSION,
  allowsFullMode,
  buildAcknowledgement,
  isAgyRunner,
  setAgyRunnerMode,
} from "./seat-helpers";
import type { AgyMode, Candidate } from "./seat-helpers";
import type { SetupStepProps } from "./step-props";

type Pending = { readonly mode: AgyMode; readonly typed: string };

type AgyHostCardProps = {
  readonly hostName: string;
  readonly runner: Candidate;
  readonly onMode: (mode: AgyMode, typed: string) => void;
};

/** The `full` option is disabled without the declared floor; confirmation is typed, never a checkbox. */
function AgyHostCard({ hostName, runner, onMode }: AgyHostCardProps) {
  const [choice, setChoice] = useState<AgyMode>(runner.agyMode === "full" ? "full" : "edit-only");
  const [typed, setTyped] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const floorOk = allowsFullMode(runner);
  const canEnable = choice === "full" && floorOk && buildAcknowledgement(typed, "") !== null;
  const enable = choice === "full";
  const draftMode = runner.agyMode === "edit-only" || runner.agyMode === "full" ? runner.agyMode : "not set";
  const choose = (next: AgyMode) => {
    setChoice(next);
    if (next === "edit-only") {
      setTyped("");
    }
  };

  return createElement(
    Card,
    { padded: true, title: `Agy runner on ${hostName}` } as ComponentProps<typeof Card>,
    createElement("p", null, `Mode in the draft: ${draftMode}`),
    createElement(
      Select,
      {
        label: "Agy mode",
        value: choice,
        onChange: (event: ChangeEvent<HTMLSelectElement>) => choose(event.target.value === "full" ? "full" : "edit-only"),
      },
      createElement("option", { value: "edit-only" }, "edit-only"),
      createElement("option", { value: "full", disabled: !floorOk }, "full"),
    ),
    !floorOk &&
      createElement(
        "p",
        { role: "alert" },
        "Full mode requires a scoped worktree, restricted network egress and process-tree termination declared on this host.",
      ),
    enable &&
      floorOk &&
      createElement(TextInput, {
        label: "Type full to confirm",
        value: typed,
        onChange: (event: ChangeEvent<HTMLInputElement>) => setTyped(event.target.value),
      }),
    createElement(Button, {
      disabled: enable && !canEnable,
      onClick: () => setPending({ mode: choice, typed }),
      children: enable ? "Enable full mode" : "Use edit-only",
    }),
    createElement(
      AlertBox,
      {
        open: pending !== null,
        title: enable ? `Enable full mode on ${hostName}` : `Use edit-only on ${hostName}`,
        confirmLabel: enable ? "Enable full mode in draft" : "Use edit-only in draft",
        onConfirm: () => {
          if (pending !== null) {
            onMode(pending.mode, pending.typed);
            setPending(null);
            setTyped("");
          }
        },
        onCancel: () => setPending(null),
      } as ComponentProps<typeof AlertBox>,
      createElement(
        "p",
        null,
        enable
          ? `This sets agyMode to full and a fresh acknowledgement of security text version ${AGY_SECURITY_TEXT_VERSION} in the unsaved draft of this browser tab.`
          : "This sets agyMode to edit-only and removes any acknowledgement from the unsaved draft of this browser tab.",
      ),
      createElement(
        "p",
        null,
        "It writes no installation file, creates no credential, starts no lane or host process, and contacts no host. No live route runs from this control.",
      ),
    ),
  );
}

/** Shown only when the draft declares an `agy` runner. */
export function StepAgySecurity({ draft, onChange }: SetupStepProps) {
  const hosts = draft.candidate.hosts;
  if (!Object.hasOwn(draft.candidate, "hosts")) {
    return null;
  }
  const read = readHostEntries(JSON.stringify(draft.candidate));
  if (!read.ok || !isRecord(hosts)) {
    return createElement(Banner, { tone: "danger", title: "This step cannot show the agy runners of the draft." });
  }
  const agyHosts = read.hosts
    .map((host): { readonly name: string; readonly runner: Candidate } => {
      const record = hosts[host.name];
      const runner = isRecord(record) && isRecord(record.runner) ? record.runner : {};
      return { name: host.name, runner };
    })
    .filter((entry) => isAgyRunner(entry.runner));
  if (agyHosts.length === 0) {
    return null;
  }
  const apply = (hostName: string, mode: AgyMode, typed: string) => {
    const nowIso = new Date().toISOString();
    onChange({
      ...draft,
      candidate: setAgyRunnerMode(draft.candidate, hostName, mode, typed, nowIso),
      updatedAtIso: nowIso,
    });
  };

  return createElement(
    "section",
    null,
    createElement("h2", null, "Security and agy mode"),
    createElement("p", null, "Changes here stay in this browser tab. Nothing is saved on this step."),
    createElement("pre", null, AGY_SECURITY_TEXT),
    agyHosts.map((entry) =>
      createElement(AgyHostCard, {
        key: entry.name,
        hostName: entry.name,
        runner: entry.runner,
        onMode: (mode, typed) => apply(entry.name, mode, typed),
      }),
    ),
  );
}
