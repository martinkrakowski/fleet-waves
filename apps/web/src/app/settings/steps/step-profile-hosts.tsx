"use client";

import { useState } from "react";
import { AlertBox, Banner, Button, Card, Select, Switch, TextInput } from "@fleet/ui";

import {
  HOST_ROLES,
  SSH_ALIAS_RULE,
  addHost,
  checkRoles,
  checkSshAlias,
  readHostEntries,
  removeHost,
  updateHost,
} from "./host-helpers";
import type { Candidate, HostEntry, HostPatch } from "./host-helpers";
import type { SetupStepProps } from "./step-props";

type Pending = { readonly kind: "add" | "remove"; readonly name: string; readonly candidate: Candidate };

function HostCard({
  host,
  onPatch,
  onRemove,
}: {
  readonly host: HostEntry;
  readonly onPatch: (patch: HostPatch) => void;
  readonly onRemove: () => void;
}) {
  const alias = checkSshAlias(host.sshAlias ?? "");
  return (
    <Card padded title={host.name}>
      <Select
        label="Transport"
        value={host.transport}
        onChange={(event) => onPatch({ transport: event.target.value === "ssh" ? "ssh" : "local" })}
      >
        <option value="local">local</option>
        <option value="ssh">ssh</option>
      </Select>
      {host.transport === "ssh" && (
        <>
          <TextInput
            label="SSH alias"
            value={host.sshAlias ?? ""}
            aria-invalid={!alias.ok}
            onChange={(event) => onPatch({ sshAlias: event.target.value })}
          />
          <p role={alias.ok ? undefined : "alert"}>{SSH_ALIAS_RULE}</p>
        </>
      )}
      <TextInput
        label="Worktree root"
        value={host.worktreeRoot}
        onChange={(event) => onPatch({ worktreeRoot: event.target.value })}
      />
      {HOST_ROLES.map((role) => (
        <Switch
          key={role}
          label={role}
          checked={host.roles.includes(role)}
          onChange={(checked) =>
            onPatch({ roles: HOST_ROLES.filter((other) => (other === role ? checked : host.roles.includes(other))) })
          }
        />
      ))}
      {host.runner !== undefined && (
        <TextInput
          label="Runner port"
          type="number"
          value={host.runner.port ?? ""}
          onChange={(event) => onPatch({ port: Math.trunc(Number(event.target.value)) })}
        />
      )}
      <Button onClick={onRemove}>Remove host</Button>
    </Card>
  );
}

export function StepProfileHosts({ draft, onChange }: SetupStepProps) {
  const [name, setName] = useState("");
  const [refusal, setRefusal] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const read = readHostEntries(JSON.stringify(draft.candidate));
  if (!read.ok) {
    return <Banner tone="danger" title="This step cannot show the host list of the draft." />;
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

  return (
    <section>
      <h2>Profile and hosts</h2>
      <p>Changes here stay in this browser tab. Nothing is saved on this step.</p>
      <p>Profile: {read.hosts.length > 1 ? "multi" : "single"}. It follows the number of hosts.</p>
      {!roles.ok && <p role="alert">{roles.reason}</p>}
      {read.hosts.map((host) => (
        <HostCard
          key={host.name}
          host={host}
          onPatch={(patch) => apply(updateHost(draft.candidate, host.name, patch))}
          onRemove={() => askToRemove(host.name)}
        />
      ))}
      <TextInput label="New host name" value={name} onChange={(event) => setName(event.target.value)} />
      {refusal !== null && <p role="alert">{refusal}</p>}
      <Button onClick={askToAdd}>Add host</Button>
      <AlertBox
        open={pending !== null}
        title={pending?.kind === "remove" ? `Remove host ${pending.name}` : `Add host ${pending?.name ?? ""}`}
        confirmLabel={pending?.kind === "remove" ? "Remove from draft" : "Add to draft"}
        onConfirm={confirm}
        onCancel={() => setPending(null)}
      >
        <p>This changes the host list of the unsaved draft in this browser tab.</p>
        <p>It writes no file, contacts no host and starts nothing. No live route runs from this control.</p>
      </AlertBox>
    </section>
  );
}
