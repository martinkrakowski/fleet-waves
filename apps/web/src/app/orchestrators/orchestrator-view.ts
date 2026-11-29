/**
 * Pure view helpers for the Orchestrators page and the topbar presence chip.
 * No React, no import from a "use client" module. Never colour alone: the
 * chip and every state badge pair an icon with a word.
 */

import { relativeTime } from "../attempt/live-view";
import type { OrchestratorSessionView } from "./map-orchestrator";

export function formatCliKind(cliKind: string): string {
  switch (cliKind) {
    case "claude-code":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "conductor":
      return "Conductor";
    default:
      return cliKind;
  }
}

export type OrchestratorPresenceState = {
  readonly tone: "ok" | "warn" | "muted" | "error";
  readonly iconKind: "orchestrator";
  readonly label: string;
  readonly title: string;
};

/**
 * One line for the topbar chip. The presence summary already carries only
 * attached, active sessions, so "none attached" means an empty list; every
 * other state describes the most recently polled session.
 */
export function presenceChipState(
  presence:
    | {
        readonly status: "read";
        readonly sessions: readonly OrchestratorSessionView[];
      }
    | { readonly status: "error" | "not-read" },
  nowIso: string,
): OrchestratorPresenceState {
  switch (presence.status) {
    case "not-read":
      return {
        tone: "muted",
        iconKind: "orchestrator",
        label: "Orchestrator: not configured",
        title: "The orchestrator API boundary is not configured on this station.",
      };
    case "error":
      return {
        tone: "error",
        iconKind: "orchestrator",
        label: "Orchestrator: unavailable",
        title: "The orchestrator list could not be read.",
      };
  }

  const attached = presence.sessions;
  if (attached.length === 0) {
    return {
      tone: "muted",
      iconKind: "orchestrator",
      label: "Orchestrator: none attached",
      title: "No orchestrator session is attached to this station.",
    };
  }

  const attentive = attached.filter((s) => s.attentive);
  const picked =
    attentive.length > 0
      ? mostRecentlyPolled(attentive)
      : mostRecentlyPolled(attached);
  if (picked === undefined) {
    return {
      tone: "muted",
      iconKind: "orchestrator",
      label: "Orchestrator: none attached",
      title: "No orchestrator session is attached to this station.",
    };
  }
  const more = attached.length > 1 ? ` (+${attached.length - 1})` : "";
  const kind = formatCliKind(picked.cliKind);
  const model = picked.model === null ? "" : ` · ${picked.model}`;
  if (attentive.length > 0) {
    const attachedRel = relativeTime(picked.lastHeartbeatIso, nowIso);
    const lookedRel = relativeTime(picked.lastPolledRequestsAtIso ?? "", nowIso);
    return {
      tone: "ok",
      iconKind: "orchestrator",
      label:
        `Orchestrator: ${kind}${model} · attached ${attachedRel}` +
        ` · looked ${lookedRel}${more}`,
      title: `${kind} is attached and looking for requests.`,
    };
  }
  const never = picked.lastPolledRequestsAtIso === null;
  const state = never
    ? "attached, never looked"
    : `attached, not looking (${relativeTime(picked.lastPolledRequestsAtIso ?? "", nowIso)})`;
  return {
    tone: "warn",
    iconKind: "orchestrator",
    label: `Orchestrator: ${kind}${model} · ${state}${more}`,
    title: `${kind} is attached but has not polled requests.`,
  };
}

function mostRecentlyPolled(
  sessions: readonly OrchestratorSessionView[],
): OrchestratorSessionView | undefined {
  return [...sessions].sort(
    (a, b) =>
      (Date.parse(b.lastPolledRequestsAtIso ?? b.lastHeartbeatIso) || 0) -
        (Date.parse(a.lastPolledRequestsAtIso ?? a.lastHeartbeatIso) || 0) ||
      a.orchestratorId.localeCompare(b.orchestratorId),
  )[0];
}

export type SessionFilter = "attached" | "active" | "retired" | "all";

export const SESSION_FILTERS: readonly SessionFilter[] = [
  "attached",
  "active",
  "retired",
  "all",
];

export function parseSessionFilter(value: string | null): SessionFilter {
  switch (value) {
    case "attached":
    case "active":
    case "retired":
    case "all":
      return value;
    default:
      return "attached";
  }
}

export function filterSessions(
  sessions: readonly OrchestratorSessionView[],
  filter: SessionFilter,
): readonly OrchestratorSessionView[] {
  return sessions.filter((s) => {
    switch (filter) {
      case "attached":
        return s.attached;
      case "active":
        return s.status === "active";
      case "retired":
        return s.status === "retired";
      case "all":
        return true;
    }
  });
}

export function sessionCounts(
  sessions: readonly OrchestratorSessionView[],
): Readonly<Record<SessionFilter, number>> {
  let attached = 0;
  let active = 0;
  let retired = 0;
  for (const s of sessions) {
    if (s.attached) {
      attached += 1;
    }
    if (s.status === "active") {
      active += 1;
    } else {
      retired += 1;
    }
  }
  return { attached, active, retired, all: sessions.length };
}

/** Most recently heartbeated first, with the id as a stable tiebreak. */
export function sortSessions(
  sessions: readonly OrchestratorSessionView[],
): readonly OrchestratorSessionView[] {
  return [...sessions].sort(
    (a, b) =>
      b.lastHeartbeatIso.localeCompare(a.lastHeartbeatIso) ||
      a.orchestratorId.localeCompare(b.orchestratorId),
  );
}

export const ATTACH_COMMAND = "fleet-v2 orchestrator attach";
