"use client";

// Built with createElement: the tsconfig keeps JSX for Next.js, so tests can only import it in this form.

import { createElement, useState } from "react";
import type { ChangeEvent, ComponentProps } from "react";
import { AlertBox, Banner, Button, Card, Select, Switch, TextInput } from "@fleet/ui";

import {
  HOST_ROLES,
  SSH_ALIAS_RULE,
  addHost,
  checkPort,
  checkRoles,
  checkSshAlias,
  readHostEntries,
  removeHost,
  updateHost,
} from "./host-helpers";
import type { Candidate, HostEntry, HostPatch } from "./host-helpers";
import type { SetupStepProps } from "./step-props";

type Pending = { readonly kind: "add" | "remove"; readonly name: string; readonly candidate: Candidate };

/** Keeps what was typed, and passes on only a valid port. */
function PortField({ port, onPort }: { readonly port?: number; readonly onPort: (port: number) => void }) {
  const [typed, setTyped] = useState<string | null>(null);
  const text = typed ?? String(port ?? "");
  const check = checkPort(text);
  return createElement(
    "div",
    null,
    createElement(TextInput, {
      label: "Runner port",
      inputMode: "numeric",
      value: text,
      "aria-invalid": !check.ok,
      onChange: (event: ChangeEvent<HTMLInputElement>) => {
        setTyped(event.target.value);
        const next = checkPort(event.target.value);
        if (next.ok) {
          onPort(next.port);
        }
      },
    }),
    !check.ok && createElement("p", { role: "alert" }, check.reason),
  );
}

type HostCardProps = {
  readonly host: HostEntry;
  readonly onPatch: (patch: HostPatch) => void;
  readonly onRemove: () => void;
};

function sshFields(host: HostEntry, onPatch: HostCardProps["onPatch"]) {
  const alias = checkSshAlias(host.sshAlias ?? "");
  return createElement(
    "div",
    null,
    createElement(TextInput, {
      label: "SSH alias",
      value: host.sshAlias ?? "",
      "aria-invalid": !alias.ok,
      onChange: (event: ChangeEvent<HTMLInputElement>) => onPatch({ sshAlias: event.target.value }),
    }),
    createElement("p", { role: alias.ok ? undefined : "alert" }, SSH_ALIAS_RULE),
  );
}

function HostCard({ host, onPatch, onRemove }: HostCardProps) {
  return createElement(
    Card,
    { padded: true, title: host.name } as ComponentProps<typeof Card>,
    createElement(
      Select,
      {
        label: "Transport",
        value: host.transport,
        onChange: (event: ChangeEvent<HTMLSelectElement>) =>
          onPatch({ transport: event.target.value === "ssh" ? "ssh" : "local" }),
      },
      createElement("option", { value: "local" }, "local"),
      createElement("option", { value: "ssh" }, "ssh"),
    ),
    host.transport === "ssh" && sshFields(host, onPatch),
    createElement(TextInput, {
      label: "Worktree root",
      value: host.worktreeRoot,
      onChange: (event: ChangeEvent<HTMLInputElement>) => onPatch({ worktreeRoot: event.target.value }),
    }),
    ...HOST_ROLES.map((role) =>
      createElement(Switch, {
        key: role,
        label: role,
        checked: host.roles.includes(role),
        onChange: (checked: boolean) =>
          onPatch({ roles: HOST_ROLES.filter((other) => (other === role ? checked : host.roles.includes(other))) }),
      }),
    ),
    host.runner !== undefined &&
      createElement(PortField, { port: host.runner.port, onPort: (port: number) => onPatch({ port }) }),
    createElement(Button, { onClick: onRemove, children: "Remove host" }),
  );
}

export function StepProfileHosts({ draft, onChange }: SetupStepProps) {
  const [name, setName] = useState("");
  const [refusal, setRefusal] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const read = readHostEntries(JSON.stringify(draft.candidate));
  if (!read.ok) {
    return createElement(Banner, { tone: "danger", title: "This step cannot show the host list of the draft." });
  }
  const roles = checkRoles(read.hosts);
  const apply = (candidate: Candidate) => onChange({ ...draft, candidate, updatedAtIso: new Date().toISOString() });

  const askToAdd = () => {
    const added = addHost(draft.candidate, name);
    setRefusal(added.ok ? null : added.reason);
    if (added.ok) {
      setPending({ kind: "add", name, candidate: added.candidate });
    }
  };
  const askToRemove = (host: string) =>
    setPending({ kind: "remove", name: host, candidate: removeHost(draft.candidate, host) });
  const confirm = () => {
    if (pending !== null) {
      apply(pending.candidate);
      setPending(null);
      setName("");
    }
  };

  return createElement(
    "section",
    null,
    createElement("h2", null, "Profile and hosts"),
    createElement("p", null, "Changes here stay in this browser tab. Nothing is saved on this step."),
    createElement("p", null, `Profile: ${read.hosts.length > 1 ? "multi" : "single"}. It follows the number of hosts.`),
    !roles.ok && createElement("p", { role: "alert" }, roles.reason),
    // One array child: the controls after the list keep their place when a host is added.
    read.hosts.map((host) =>
      createElement(HostCard, {
        key: host.name,
        host,
        onPatch: (patch: HostPatch) => apply(updateHost(draft.candidate, host.name, patch)),
        onRemove: () => askToRemove(host.name),
      }),
    ),
    createElement(TextInput, {
      label: "New host name",
      value: name,
      onChange: (event: ChangeEvent<HTMLInputElement>) => setName(event.target.value),
    }),
    refusal !== null && createElement("p", { role: "alert" }, refusal),
    createElement(Button, { onClick: askToAdd, children: "Add host" }),
    createElement(
      AlertBox,
      {
        open: pending !== null,
        title: pending?.kind === "remove" ? `Remove host ${pending.name}` : `Add host ${pending?.name ?? ""}`,
        confirmLabel: pending?.kind === "remove" ? "Remove from draft" : "Add to draft",
        onConfirm: confirm,
        onCancel: () => setPending(null),
      } as ComponentProps<typeof AlertBox>,
      createElement("p", null, "This changes the host list of the unsaved draft in this browser tab."),
      createElement("p", null, "It writes no file, contacts no host and starts nothing. No live route runs from this control."),
    ),
  );
}
