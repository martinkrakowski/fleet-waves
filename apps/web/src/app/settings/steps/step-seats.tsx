"use client";

import { createElement, useState } from "react";
import type { ChangeEvent, ComponentProps } from "react";
import { AlertBox, Banner, Button, Card, Select, Switch, TextInput } from "@fleet/ui";

import { isRecord } from "../setup-client";
import type { SetupRecommendation, SetupSeat, SetupSeatRole } from "../setup-types";
import {
  applyRecommendation,
  MAX_CANDIDATE_DEPTH,
  matchSeatViolations,
  readCandidateSeats,
  recommendationView,
  setUseFreeSeats,
  updateSeat,
} from "./seat-helpers";
import type { Candidate, RecommendationView, SeatPatch } from "./seat-helpers";
import type { SetupStepProps } from "./step-props";

export type StepSeatsProps = SetupStepProps & {
  readonly recommendation: SetupRecommendation | null;
  readonly recommendError: string | null;
  readonly onRecommend: () => void;
  readonly recommending: boolean;
  readonly violations: readonly string[];
};

const COST_CLASSES = ["free", "plan-quota", "paid"] as const;
const SEAT_ROLES: readonly SetupSeatRole[] = ["implementer", "reviewer", "high-risk-reviewer"];

type SeatCardProps = {
  readonly index: number;
  readonly seat: SetupSeat;
  readonly reason?: string;
  readonly violations: readonly string[];
  readonly onPatch: (patch: SeatPatch) => void;
};

/** One editable seat, with the recommendation reason and its own policy violations. */
function SeatCard({ index, seat, reason, violations, onPatch }: SeatCardProps) {
  return createElement(
    Card,
    { padded: true, title: `Seat ${index}: ${seat.id}` } as ComponentProps<typeof Card>,
    createElement(TextInput, {
      label: "Seat id",
      value: seat.id,
      onChange: (event: ChangeEvent<HTMLInputElement>) => onPatch({ id: event.target.value }),
    }),
    createElement(TextInput, {
      label: "Tool",
      value: seat.tool,
      onChange: (event: ChangeEvent<HTMLInputElement>) => onPatch({ tool: event.target.value }),
    }),
    createElement(TextInput, {
      label: "Model",
      value: seat.model,
      onChange: (event: ChangeEvent<HTMLInputElement>) => onPatch({ model: event.target.value }),
    }),
    createElement(TextInput, {
      label: "Variant",
      value: seat.variant ?? "",
      onChange: (event: ChangeEvent<HTMLInputElement>) =>
        onPatch({ variant: event.target.value === "" ? undefined : event.target.value }),
    }),
    createElement(
      Select,
      {
        label: "Cost class",
        value: seat.costClass,
        onChange: (event: ChangeEvent<HTMLSelectElement>) =>
          onPatch({ costClass: COST_CLASSES.find((entry) => entry === event.target.value) ?? "paid" }),
      },
      ...COST_CLASSES.map((cost) => createElement("option", { key: cost, value: cost }, cost)),
    ),
    ...SEAT_ROLES.map((role) =>
      createElement(Switch, {
        key: role,
        label: role,
        checked: seat.roles.includes(role),
        onChange: (checked: boolean) =>
          onPatch({
            roles: SEAT_ROLES.filter((other) => (other === role ? checked : seat.roles.includes(other))),
          }),
      }),
    ),
    reason !== undefined && createElement("p", null, `Recommendation: ${reason}`),
    ...violations.map((violation, at) => createElement("p", { key: at, role: "alert" }, violation)),
  );
}

type RecommendationPanelProps = {
  readonly view: RecommendationView;
  readonly recommending: boolean;
  readonly onRecommend: () => void;
  readonly onApply: () => void;
};

/** A recommendation is only applied after its difference has been shown and confirmed. */
function RecommendationPanel({ view, recommending, onRecommend, onApply }: RecommendationPanelProps) {
  const [pending, setPending] = useState<"recommend" | "apply" | null>(null);
  return createElement(
    "div",
    null,
    createElement(Button, { disabled: recommending, onClick: () => setPending("recommend"), children: "Recommend again" }),
    recommending && createElement("p", null, "Requesting a recommendation…"),
    !recommending &&
      view.kind === "unavailable" &&
      createElement(Banner, { tone: "danger", title: "The recommendation could not be read" }, view.reason),
    !recommending &&
      view.kind === "no-catalogue" &&
      createElement(
        "div",
        null,
        ...view.reasons.map((line, at) => createElement("p", { key: at, role: "alert" }, line)),
        ...view.skipped.map((line, at) => createElement("p", { key: `s${at}` }, line)),
      ),
    !recommending &&
      view.kind === "catalogue" &&
      createElement(
        "div",
        null,
        ...view.seats.map((seat, at) =>
          createElement(
            "p",
            { key: `r${at}` },
            `${seat.id} (${seat.tool} ${seat.model}): ${
              Object.hasOwn(view.reasons, seat.id) ? view.reasons[seat.id] : ""
            }`,
          ),
        ),
        ...view.skipped.map((line, at) => createElement("p", { key: `s${at}` }, line)),
        view.changes.length > 0 &&
          createElement(
            "div",
            null,
            createElement("h3", null, "Difference from the current seats"),
            createElement(
              "ul",
              null,
              ...view.changes.map((line, at) => createElement("li", { key: at }, line)),
            ),
            createElement(Button, { onClick: () => setPending("apply"), children: "Apply recommendation" }),
          ),
      ),
    createElement(
      AlertBox,
      {
        open: pending !== null,
        title: pending === "apply" ? "Apply recommended seats" : "Recommend seats",
        confirmLabel: pending === "apply" ? "Apply to draft" : "Request recommendation",
        onConfirm: () => {
          if (pending === "apply") {
            onApply();
          } else if (pending === "recommend") {
            onRecommend();
          }
          setPending(null);
        },
        onCancel: () => setPending(null),
      } as ComponentProps<typeof AlertBox>,
      createElement(
        "p",
        null,
        pending === "apply"
          ? "This makes the seats of the unsaved draft the recommended seats. A seat the recommendation does not name is removed from the draft, and the chains the recommendation names take its order."
          : "This requests a seat catalogue from the setup API and shows its difference from the current seats in this browser tab.",
      ),
      createElement(
        "p",
        null,
        pending === "apply"
          ? "Settings the draft already holds on seats and chain steps that stay, such as a pause, are kept. It writes no installation file, creates no credential, starts no lane or host process, and contacts no host. No live route runs from this control."
          : "It writes no installation file, creates no credential and starts no lane. A live setup API route serves the recommendation.",
      ),
    ),
  );
}

export function StepSeats({
  draft,
  onChange,
  recommendation,
  recommendError,
  onRecommend,
  recommending,
  violations,
}: StepSeatsProps) {
  const read = readCandidateSeats(draft.candidate);
  if (!read.ok) {
    return createElement(
      Banner,
      { tone: "danger", title: "This step cannot show the seats of the draft." },
      read.reason === "too-deep" ? `The draft is nested deeper than ${MAX_CANDIDATE_DEPTH} levels.` : undefined,
    );
  }
  const { candidate, seats } = read;
  const matched = matchSeatViolations(violations, seats);
  const view = recommendationView(recommendation, recommendError, candidate);
  const reasons = view.kind === "catalogue" ? view.reasons : {};
  const useFreeSeats = !isRecord(candidate.policy) || candidate.policy.useFreeSeats !== false;
  const apply = (next: Candidate) =>
    onChange({ ...draft, candidate: next, updatedAtIso: new Date().toISOString() });

  return createElement(
    "section",
    null,
    createElement("h2", null, "Seats"),
    createElement("p", null, "Changes here stay in this browser tab. Nothing is saved on this step."),
    createElement(Switch, {
      label: "Use free seats",
      checked: useFreeSeats,
      onChange: (checked: boolean) => apply(setUseFreeSeats(candidate, checked)),
    }),
    createElement(RecommendationPanel, {
      view,
      recommending,
      onRecommend,
      onApply: () => {
        if (recommendation !== null) {
          apply(applyRecommendation(candidate, recommendation));
        }
      },
    }),
    seats.map((seat, index) =>
      createElement(SeatCard, {
        key: index,
        index,
        seat,
        reason: Object.hasOwn(reasons, seat.id) ? reasons[seat.id] : undefined,
        violations: matched.byIndex[index] ?? [],
        onPatch: (patch: SeatPatch) => apply(updateSeat(candidate, index, patch)),
      }),
    ),
    matched.unmatched.length > 0 &&
      createElement(
        "div",
        null,
        createElement("h3", null, "Other policy violations"),
        ...matched.unmatched.map((violation, at) => createElement("p", { key: at, role: "alert" }, violation)),
      ),
  );
}
