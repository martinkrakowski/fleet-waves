"use client";

import { useState } from "react";
import { Banner, Card, Select, Switch } from "@fleet/ui";

import {
  buildCustomIsolation,
  buildIsolation,
  isolationChoiceOf,
  readHostEntries,
  setCapabilities,
} from "./host-helpers";
import type { Capabilities, HostEntry, IsolationChoice } from "./host-helpers";
import type { SetupStepProps } from "./step-props";

const LIMITS = [
  ["networkEgressRestricted", "Network egress is restricted"],
  ["cpuAndMemoryLimited", "CPU and memory are limited"],
  ["processTreeTermination", "The whole process tree is terminated"],
] as const;

function CustomFields({
  declared,
  onDeclare,
}: {
  readonly declared: Capabilities;
  readonly onDeclare: (capabilities: Capabilities) => void;
}) {
  const change = (patch: Partial<Capabilities>) => onDeclare(buildCustomIsolation({ ...declared, ...patch }));
  return (
    <>
      {LIMITS.map(([key, label]) => (
        <Switch key={key} label={label} checked={declared[key]} onChange={(checked) => change({ [key]: checked })} />
      ))}
      <Select
        label="Filesystem scope"
        value={declared.filesystemScope}
        onChange={(event) =>
          change({
            filesystemScope: event.target.value === "scoped-worktree" ? "scoped-worktree" : "inherited-directory",
          })
        }
      >
        <option value="inherited-directory">inherited directory</option>
        <option value="scoped-worktree">scoped worktree</option>
      </Select>
    </>
  );
}

function RunnerIsolation({
  host,
  onDeclare,
}: {
  readonly host: HostEntry;
  readonly onDeclare: (capabilities: Capabilities) => void;
}) {
  const [custom, setCustom] = useState(false);
  const declared = host.runner?.capabilities;
  const choice: IsolationChoice | undefined = custom ? "custom" : isolationChoiceOf(declared);
  const choose = (next: string) => {
    setCustom(next === "custom");
    if (next === "none" || next === "container") {
      onDeclare(buildIsolation(next));
    } else if (next === "custom") {
      onDeclare(buildCustomIsolation(declared ?? buildIsolation("none")));
    }
  };
  return (
    <Card padded title={`Runner on ${host.name}`}>
      <Select label="Isolation" value={choice ?? ""} onChange={(event) => choose(event.target.value)}>
        <option value="" disabled>
          not declared
        </option>
        <option value="none">none</option>
        <option value="container">container</option>
        <option value="custom">custom</option>
      </Select>
      {choice === "none" && (
        <Banner tone="warn" title="Dispatch will refuse this runner">
          Dispatch will refuse until the declaration changes.
        </Banner>
      )}
      {choice === "custom" && declared !== undefined && <CustomFields declared={declared} onDeclare={onDeclare} />}
    </Card>
  );
}

export function StepIsolation({ draft, onChange }: SetupStepProps) {
  const read = readHostEntries(JSON.stringify(draft.candidate));
  if (!read.ok) {
    return <Banner tone="danger" title="This step cannot show the runners of the draft." />;
  }
  return (
    <section>
      <h2>Isolation</h2>
      <p>
        On a single machine, a lane can reach the same files, network and processes as you, unless something limits it.
        Declare what limits each runner. The declaration is your own statement; this page does not check it.
      </p>
      <p>Changes here stay in this browser tab. Nothing is saved on this step.</p>
      {read.hosts
        .filter((host) => host.runner !== undefined)
        .map((host) => (
          <RunnerIsolation
            key={host.name}
            host={host}
            onDeclare={(capabilities) =>
              onChange({
                ...draft,
                candidate: setCapabilities(draft.candidate, host.name, capabilities),
                updatedAtIso: new Date().toISOString(),
              })
            }
          />
        ))}
    </section>
  );
}
