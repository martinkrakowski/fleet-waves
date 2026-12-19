/**
 * The read-only optimizer panel of the Lanes view.
 *
 * The panel shows what the optimizer suggests and applies nothing: it has no
 * button, no form and no state of its own, and it says so on screen. A plan
 * that is absent or malformed is reported as `no plan available`, never as an
 * empty-looking healthy panel.
 *
 * The panel reads the repository's optimizer plan through `mapOptimizerPlan`,
 * so it shows the waves, the conflicts, the proposed unlocks, the stale
 * findings and the capacity the plan assumed, as the domain computed them.
 *
 * The panel is written with `createElement` rather than JSX because this
 * package's tsconfig keeps `jsx: preserve` for Next.js, and vitest therefore
 * cannot transform JSX here (the same limit `lanes-client.test.tsx` records
 * for this workspace). The panel's rendered HTML is asserted in
 * `optimizer.test.ts`, which imports this module.
 */
import { createElement, type ReactNode } from "react";
import { Card, CardBody, CardHeader } from "@fleet/ui";
import { mapOptimizerPlan, type OptimizerPlanView } from "../map-optimizer";
import styles from "../lanes.module.css";

const h = createElement;

/** The entries of a list, or the word that says the list is empty. */
function listText(values: readonly string[]): string {
  return values.length > 0 ? values.join(", ") : "none";
}

/** An amendment's old or new value: one value, or the list of paths. */
function valueText(value: readonly string[] | string): string {
  return typeof value === "string" ? value : value.join(", ");
}

/**
 * One bound of a capacity notice: the eligibility of a host for the drained
 * and undrained codes, the lane budget for the other codes, and nothing at
 * all for the side a host is absent from.
 */
function boundText(value: boolean | number | null): string {
  if (value === null) return "none";
  if (typeof value === "boolean") return value ? "eligible" : "not eligible";
  return String(value);
}

/** The line that says a section holds nothing. */
function none() {
  return h("p", { className: styles.qNone }, "none");
}

/** A labelled part of the panel. */
function section(label: string, children: ReactNode) {
  return h("div", null, h("span", { className: styles.qLbl }, label), children);
}

/** A read-only display of optimizer suggestions. It mutates no run or plan. */
export function OptimizerView({ plan }: { plan?: OptimizerPlanView | null }) {
  const view = mapOptimizerPlan(plan);

  if (view.kind === "unavailable") {
    return h(
      Card,
      null,
      h(CardHeader, { title: "Optimizer" }),
      h(
        CardBody,
        null,
        h("p", { className: styles.qNone }, "no plan available"),
        h(
          "p",
          { className: styles.capnote },
          "Suggestions only. This panel applies nothing.",
        ),
      ),
    );
  }

  const waves = view.waves.map((wave, index) =>
    h(
      "div",
      { key: `wave-${wave.index}-${index}`, className: styles.qchip },
      h("b", null, `wave ${wave.index}`),
      h("span", null, `units: ${listText(wave.unitIds)}`),
      h("span", null, `prerequisites: ${listText(wave.prerequisites)}`),
    ),
  );
  const held = view.held.map((unitId, index) =>
    h("p", { key: `${unitId}-${index}`, className: styles.kvline }, unitId),
  );
  const blocked = view.blocked.map((item, index) =>
    h(
      "p",
      { key: `${item.unitId}-${index}`, className: styles.kvline },
      item.blockedBy === null
        ? `${item.unitId} · ${item.reason}`
        : `${item.unitId} · ${item.reason} · blocked by ${item.blockedBy}`,
    ),
  );
  const conflicts = view.conflicts.map((conflict, index) =>
    h(
      "p",
      {
        key: `${conflict.unitA}-${conflict.unitB}-${index}`,
        className: styles.kvline,
      },
      `${conflict.unitA} · ${conflict.unitB} · ${conflict.reason}`,
    ),
  );
  const unlocks = view.unlocks.map((amendment, index) =>
    h(
      "p",
      {
        key: `${amendment.unitId}-${amendment.field}-${index}`,
        className: styles.kvline,
      },
      `${amendment.status} · ${amendment.unitId} · ${amendment.field} · ${valueText(amendment.oldValue)} to ${valueText(amendment.newValue)} · ${amendment.reason}`,
    ),
  );
  const stale = view.stale.map((finding, index) =>
    h(
      "p",
      { key: `${finding.unitId}-${index}`, className: styles.kvline },
      finding.severity === null
        ? `${finding.unitId} · ${finding.code}`
        : `${finding.unitId} · ${finding.code} · ${finding.severity}`,
    ),
  );
  const capacityNotices = view.capacityNotices.map((notice, index) =>
    h(
      "p",
      { key: `${notice.host}-${index}`, className: styles.kvline },
      `${notice.host} · ${notice.code} · ${boundText(notice.from)} to ${boundText(notice.to)}`,
    ),
  );

  return h(
    Card,
    null,
    h(CardHeader, { title: "Optimizer" }),
    h(
      CardBody,
      null,
      h(
        "p",
        { className: styles.capnote },
        "Suggestions only. This panel applies nothing.",
      ),
      section("waves", waves.length > 0 ? waves : none()),
      section("held", held.length > 0 ? held : none()),
      section("blocked", blocked.length > 0 ? blocked : none()),
      section("conflicts", conflicts.length > 0 ? conflicts : none()),
      section("unlocks", unlocks.length > 0 ? unlocks : none()),
      section("stale findings", stale.length > 0 ? stale : none()),
      section(
        "capacity notices",
        capacityNotices.length > 0 ? capacityNotices : none(),
      ),
      section(
        "assumed capacity",
        h(
          "p",
          { className: styles.kvline },
          `assumed free slots: ${view.freeSlots} · hosts counted: ${view.hosts}`,
        ),
      ),
      view.generatedAt === null
        ? null
        : h(
            "p",
            { className: styles.kvline },
            `generated at ${view.generatedAt}`,
          ),
    ),
  );
}
