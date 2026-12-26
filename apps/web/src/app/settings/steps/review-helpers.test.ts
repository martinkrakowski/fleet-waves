import { readFileSync } from "node:fs";

import { AlertBox, Banner, Button } from "@fleet/ui";
import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SetupDraft } from "../setup-draft";
import type {
  SetupDoctorLine,
  SetupFailureReason,
  SetupResult,
  SetupState,
  SetupValidation,
  SetupWrite,
} from "../setup-types";
import {
  agyFullState,
  canWrite,
  draftFingerprint,
  reduceDoctor,
  reduceValidation,
  reduceWrite,
  writeBlocker,
  writeConfirmation,
} from "./review-helpers";
import { StepReviewWrite } from "./step-review-write";

// The components are called as functions; state lives in the slots of the current call.
const hooks = vi.hoisted(() => ({ slots: [] as unknown[], next: 0 }));

// The step talks to the setup routes through the client; the answers are given here.
const client = vi.hoisted(() => ({
  callSetupOperation: vi.fn<(operation: string, body?: unknown) => Promise<unknown>>(),
  streamSetupDoctor: vi.fn<(body?: unknown) => Promise<unknown>>(),
}));

vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useState: (initial: unknown) => {
    const { slots } = hooks;
    const at = hooks.next++;
    if (at >= slots.length) {
      slots[at] = initial;
    }
    return [slots[at], (value: unknown) => void (slots[at] = value)];
  },
}));

vi.mock("../setup-client", async (load) => ({
  ...(await load<typeof import("../setup-client")>()),
  callSetupOperation: client.callSetupOperation,
  streamSetupDoctor: client.streamSetupDoctor,
}));

type Props = Record<string, unknown> & { readonly children?: ReactNode };

function render<P>(component: (props: P) => ReactNode, props: P, slots: unknown[]): ReactNode {
  hooks.slots = slots;
  hooks.next = 0;
  return component(props);
}

/** Every element of a type in a rendered tree, without rendering the elements themselves. */
function find(node: ReactNode, type: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) {
    return node.flatMap((child: ReactNode) => find(child, type));
  }
  if (typeof node !== "object" || node === null || !("props" in node)) {
    return [];
  }
  const element = node as ReactElement<Props>;
  return [...(element.type === type ? [element] : []), ...find(element.props.children, type)];
}

const call = (element: ReactElement<Props> | undefined, name: string, ...args: unknown[]) =>
  (element?.props[name] as (...values: unknown[]) => unknown)(...args);

/** Every element of a rendered tree that carries a prop of this name. */
function findWithProp(node: ReactNode, name: string): ReactElement<Props>[] {
  if (Array.isArray(node)) {
    return node.flatMap((child: ReactNode) => findWithProp(child, name));
  }
  if (typeof node !== "object" || node === null || !("props" in node)) {
    return [];
  }
  const element = node as ReactElement<Props>;
  return [
    ...(element.props[name] !== undefined ? [element] : []),
    ...findWithProp(element.props.children, name),
  ];
}

const STATE_ABSENT: SetupState = {
  exists: false,
  schemaVersion: null,
  hash: "absent",
  profile: null,
  valid: false,
};

const STATE_EXISTING: SetupState = {
  exists: true,
  schemaVersion: 2,
  hash: "0f1e2d3c4b5a6978",
  profile: "single",
  valid: true,
};

const CANDIDATE = {
  hosts: {
    box: {
      transport: "local",
      worktreeRoot: "/work",
      roles: ["orchestrator", "lane-runner"],
      runner: { kind: "opencode", port: 46000 },
    },
  },
};

const DRAFT: SetupDraft = {
  version: 1,
  baseHash: "absent",
  withheld: [],
  updatedAtIso: "2026-01-02T03:04:05.006Z",
  candidate: CANDIDATE,
};

const VALIDATION_OK: SetupValidation = {
  ok: true,
  errors: [],
  diff: { removed: [], added: ['  "schemaVersion": 2'] },
  currentHash: "absent",
};

const VALIDATION_REFUSED: SetupValidation = {
  ok: false,
  errors: ["hosts.box.roles: exactly one host must be the orchestrator"],
  diff: { removed: [], added: [] },
  currentHash: "absent",
};

const WRITE_OK: SetupWrite = {
  status: "written",
  file: "installation/fleet.json",
  hash: "aabbccdd",
};

const DOCTOR_LINES: readonly SetupDoctorLine[] = [
  { scope: "installation", subject: "fleet.json", check: "loads", status: "PASS", detail: "" },
];

describe("reduceValidation", () => {
  it("keeps a valid draft valid and hands on its difference", () => {
    const view = reduceValidation({ ok: true, value: VALIDATION_OK });
    expect(view).toEqual({ kind: "valid", diff: VALIDATION_OK.diff });
  });

  it("reports a draft the loader refused as invalid and keeps the loader's errors", () => {
    const view = reduceValidation({ ok: true, value: VALIDATION_REFUSED });
    expect(view).toEqual({
      kind: "invalid",
      reason: expect.any(String),
      errors: VALIDATION_REFUSED.errors,
    });
  });

  it("reports a refused answer as invalid and names the refusal", () => {
    const view = reduceValidation({ ok: false, reason: "unreachable" });
    expect(view.kind).toBe("invalid");
    expect(view.kind === "invalid" && view.reason).toBe("The setup route could not be reached.");
    expect(view.kind === "invalid" && view.errors).toEqual([]);
    const other = reduceValidation({ ok: false, reason: "conflict" });
    expect(other.kind === "invalid" && other.reason).toBe(
      "The installation file changed on disk since it was read.",
    );
  });
});

describe("reduceWrite", () => {
  it("reports the answer that names the file as written", () => {
    expect(reduceWrite({ ok: true, value: WRITE_OK })).toEqual({
      kind: "written",
      file: WRITE_OK.file,
      hash: WRITE_OK.hash,
    });
  });

  it("reports a refused answer as refused and never as written", () => {
    const texts = {
      conflict: "The installation file changed on disk since it was read.",
      invalid: "The setup route refused the answer as invalid.",
      malformed: "The answer of the setup route could not be read.",
      unreachable: "The setup route could not be reached.",
    };
    for (const [reason, text] of Object.entries(texts)) {
      const view = reduceWrite({ ok: false, reason: reason as SetupFailureReason });
      expect(view.kind, reason).toBe("refused");
      expect(view.kind === "refused" && view.reason, reason).toBe(text);
      expect(view.kind === "refused" && view.errors, reason).toEqual([]);
    }
  });

  it("keeps the errors a refused write answered with", () => {
    const view = reduceWrite({
      ok: false,
      reason: "conflict",
      detail: { reason: "changed", currentHash: "0f1e2d3c", errors: ["installation: changed on disk"] },
    });
    expect(view).toEqual({
      kind: "refused",
      reason: expect.any(String),
      errors: ["installation: changed on disk"],
    });
  });
});

describe("reduceDoctor", () => {
  it("keeps the lines of a report", () => {
    expect(reduceDoctor({ ok: true, value: DOCTOR_LINES })).toEqual({ kind: "done", lines: DOCTOR_LINES });
  });

  it("reports a refused or broken stream as unknown and never as good", () => {
    const texts = {
      unreachable: "The setup route could not be reached.",
      malformed: "The answer of the setup route could not be read.",
      "server-error": "The setup route failed.",
    };
    for (const [reason, text] of Object.entries(texts)) {
      expect(reduceDoctor({ ok: false, reason: reason as SetupFailureReason }), reason).toEqual({
        kind: "unknown",
        reason: text,
      });
    }
  });
});

describe("canWrite", () => {
  const checked = (result: SetupResult<SetupValidation>, fingerprint = draftFingerprint(DRAFT)) => ({
    fingerprint,
    result,
  });

  it("offers a write for a checked draft that did not change", () => {
    expect(
      canWrite({
        state: STATE_ABSENT,
        draft: DRAFT,
        checked: checked({ ok: true, value: VALIDATION_OK }),
        busy: false,
      }),
    ).toBe(true);
  });

  it("offers no write while the step is busy", () => {
    expect(
      canWrite({
        state: STATE_ABSENT,
        draft: DRAFT,
        checked: checked({ ok: true, value: VALIDATION_OK }),
        busy: true,
      }),
    ).toBe(false);
  });

  it("offers no write for a draft that was never checked", () => {
    expect(
      canWrite({ state: STATE_ABSENT, draft: DRAFT, checked: null, busy: false }),
    ).toBe(false);
  });

  it("offers no write for a draft the loader refused", () => {
    expect(
      canWrite({
        state: STATE_ABSENT,
        draft: DRAFT,
        checked: checked({ ok: true, value: VALIDATION_REFUSED }),
        busy: false,
      }),
    ).toBe(false);
  });

  it("offers no write for a refused answer", () => {
    expect(
      canWrite({
        state: STATE_ABSENT,
        draft: DRAFT,
        checked: checked({ ok: false, reason: "unreachable" }),
        busy: false,
      }),
    ).toBe(false);
  });

  it("offers no write over an existing file", () => {
    expect(
      canWrite({
        state: STATE_EXISTING,
        draft: DRAFT,
        checked: checked({ ok: true, value: VALIDATION_OK }),
        busy: false,
      }),
    ).toBe(false);
  });
});

describe("writeBlocker", () => {
  it("names the reason a write is not offered", () => {
    expect(
      writeBlocker({ state: STATE_EXISTING, draft: DRAFT, checked: null, busy: false }),
    ).toContain("installation file exists already");
    expect(
      writeBlocker({ state: STATE_ABSENT, draft: DRAFT, checked: null, busy: false }),
    ).toContain("not been checked");
    expect(
      writeBlocker({
        state: STATE_ABSENT,
        draft: DRAFT,
        checked: { fingerprint: "other", result: { ok: true, value: VALIDATION_OK } },
        busy: false,
      }),
    ).toContain("changed since it was checked");
    expect(
      writeBlocker({
        state: STATE_ABSENT,
        draft: DRAFT,
        checked: { fingerprint: draftFingerprint(DRAFT), result: { ok: false, reason: "unreachable" } },
        busy: false,
      }),
    ).toBe("The setup route could not be reached.");
    expect(
      writeBlocker({
        state: STATE_ABSENT,
        draft: DRAFT,
        checked: { fingerprint: draftFingerprint(DRAFT), result: { ok: true, value: VALIDATION_OK } },
        busy: false,
      }),
    ).toBeNull();
  });
});

describe("draftFingerprint", () => {
  it("changes when the candidate changes and stays for the same draft", () => {
    expect(draftFingerprint(DRAFT)).toBe(draftFingerprint({ ...DRAFT }));
    expect(draftFingerprint({ ...DRAFT, candidate: { ...CANDIDATE, extra: 1 } })).not.toBe(
      draftFingerprint(DRAFT),
    );
    expect(draftFingerprint({ ...DRAFT, withheld: ["policy.telemetry.salt"] })).not.toBe(
      draftFingerprint(DRAFT),
    );
  });
});

describe("the confirmation of the write", () => {
  it("states what the write does, what it does not do, and that the setup route writes", () => {
    const confirmation = writeConfirmation(CANDIDATE);
    const lines = confirmation.lines.join(" ");
    expect(lines).toContain("installation/fleet.json");
    expect(lines).toContain("no lane");
    expect(lines).toContain("no credential");
    expect(lines).toContain("live setup route");
    expect(lines).toContain("no live route of the fleet runs");
    expect(confirmation.title).not.toBe("");
    expect(lines.toLowerCase()).not.toContain("are you sure");
  });

  it("names the security text version when the draft turns the full mode on", () => {
    const candidate = {
      hosts: {
        box: {
          transport: "ssh",
          sshAlias: "box",
          worktreeRoot: "/work",
          roles: ["lane-runner"],
          runner: {
            kind: "agy",
            port: 46010,
            agyMode: "full",
            agyAcknowledgement: { textVersion: "agy-2026-11", acceptedAt: "2026-11-02T03:04:05.006Z" },
          },
        },
      },
    };
    expect(agyFullState(candidate)).toEqual({
      turnsFullOn: true,
      textVersions: ["agy-2026-11"],
      unacknowledged: false,
    });
    expect(writeConfirmation(candidate).lines.join(" ")).toContain("agy-2026-11");
  });

  it("names no security text version when no runner is in the full mode", () => {
    expect(agyFullState(CANDIDATE)).toEqual({
      turnsFullOn: false,
      textVersions: [],
      unacknowledged: false,
    });
    expect(writeConfirmation(CANDIDATE).lines.join(" ")).not.toContain("security text version");
  });

  it("says that a full runner without an acknowledgement is refused", () => {
    const candidate = {
      hosts: {
        box: {
          transport: "ssh",
          sshAlias: "box",
          worktreeRoot: "/work",
          roles: ["lane-runner"],
          runner: { kind: "agy", port: 46010, agyMode: "full" },
        },
      },
    };
    expect(agyFullState(candidate)).toEqual({
      turnsFullOn: true,
      textVersions: [],
      unacknowledged: true,
    });
    expect(writeConfirmation(candidate).lines.join(" ")).toContain("refused by the write");
  });
});

describe("the review and write step", () => {
  const writeCalls = () => client.callSetupOperation.mock.calls.filter((entry) => entry[0] === "write");

  function step(overrides: { readonly state?: SetupState; readonly draft?: SetupDraft } = {}) {
    const slots: unknown[] = [];
    const view = {
      draft: overrides.draft ?? DRAFT,
      state: overrides.state ?? STATE_ABSENT,
    };
    const onWritten = vi.fn();
    const tree = () => render(StepReviewWrite, { draft: view.draft, state: view.state, onWritten }, slots);
    const button = (label: string) =>
      find(tree(), Button).find((node) => node.props.children === label);
    const dialog = () => find(tree(), AlertBox)[0];
    const titles = () => find(tree(), Banner).map((node) => String(node.props.title ?? ""));
    return { view, onWritten, tree, button, dialog, titles };
  }

  beforeEach(() => {
    client.callSetupOperation.mockReset();
    client.streamSetupDoctor.mockReset();
    client.callSetupOperation.mockImplementation(async (operation: string) => {
      if (operation === "validate") {
        return { ok: true, value: VALIDATION_OK };
      }
      if (operation === "write") {
        return { ok: true, value: WRITE_OK };
      }
      return { ok: false, reason: "refused" };
    });
    client.streamSetupDoctor.mockImplementation(async () => ({ ok: true, value: DOCTOR_LINES }));
  });

  it("never writes an unvalidated draft", async () => {
    const view = step();
    expect(view.dialog()?.props.confirmDisabled).toBe(true);
    await call(view.dialog(), "onConfirm");
    expect(writeCalls()).toHaveLength(0);
  });

  it("never writes a draft the loader refused", async () => {
    client.callSetupOperation.mockImplementation(async (operation: string) =>
      operation === "validate" ? { ok: true, value: VALIDATION_REFUSED } : { ok: false, reason: "refused" },
    );
    const view = step();
    await call(view.button("Check the draft"), "onClick");
    expect(view.dialog()?.props.confirmDisabled).toBe(true);
    await call(view.dialog(), "onConfirm");
    expect(writeCalls()).toHaveLength(0);
  });

  it("never writes a draft that changed since it was checked", async () => {
    const view = step();
    await call(view.button("Check the draft"), "onClick");
    view.view.draft = { ...DRAFT, candidate: { ...CANDIDATE, changed: true } };
    expect(view.dialog()?.props.confirmDisabled).toBe(true);
    await call(view.dialog(), "onConfirm");
    expect(writeCalls()).toHaveLength(0);
  });

  it("shows the first-run banner and no write button over an existing file", async () => {
    const view = step({ state: STATE_EXISTING });
    expect(view.titles().join(" ")).toContain("first-run setup only");
    expect(view.button("Write the installation file")).toBeUndefined();
    await call(view.dialog(), "onConfirm");
    expect(writeCalls()).toHaveLength(0);
  });

  it("writes the file only after the confirmation", async () => {
    const view = step();
    await call(view.button("Check the draft"), "onClick");
    await call(view.button("Write the installation file"), "onClick");
    expect(view.dialog()?.props.open).toBe(true);
    expect(writeCalls()).toHaveLength(0);
    await call(view.dialog(), "onConfirm");
    expect(writeCalls()).toHaveLength(1);
    expect(writeCalls()[0]?.[1]).toEqual({
      candidate: CANDIDATE,
      keep: [],
      expectedHash: "absent",
    });
    expect(view.onWritten).toHaveBeenCalledWith(WRITE_OK);
  });

  it("reports a refused write as not written", async () => {
    client.callSetupOperation.mockImplementation(async (operation: string) => {
      if (operation === "validate") {
        return { ok: true, value: VALIDATION_OK };
      }
      return {
        ok: false,
        reason: "conflict",
        detail: { reason: "changed", currentHash: "0f1e2d3c", errors: ["installation: changed on disk"] },
      };
    });
    const view = step();
    await call(view.button("Check the draft"), "onClick");
    await call(view.button("Write the installation file"), "onClick");
    await call(view.dialog(), "onConfirm");
    expect(writeCalls()).toHaveLength(1);
    expect(view.titles().join(" ")).toContain("The write was refused:");
    expect(view.titles().join(" ")).not.toContain("was written");
    expect(view.onWritten).not.toHaveBeenCalled();
    expect(client.streamSetupDoctor).not.toHaveBeenCalled();
  });

  it("shows unfinished checks as unknown and keeps the write reported", async () => {
    client.streamSetupDoctor.mockImplementation(async () => ({ ok: false, reason: "unreachable" }));
    const view = step();
    await call(view.button("Check the draft"), "onClick");
    await call(view.button("Write the installation file"), "onClick");
    await call(view.dialog(), "onConfirm");
    expect(view.titles().join(" ")).toContain("The installation file was written:");
    expect(view.titles().join(" ")).toContain("The checks are unknown:");
  });

  it("shows the lines of the checks when the report arrives", async () => {
    const view = step();
    await call(view.button("Check the draft"), "onClick");
    await call(view.button("Write the installation file"), "onClick");
    await call(view.dialog(), "onConfirm");
    const holder = findWithProp(view.tree(), "lines")[0];
    const rendered = (holder?.type as (props: Props) => ReactNode)(holder?.props as Props);
    const items = (find(rendered, "ul")[0]?.props.children as ReactElement<Props>[] | undefined) ?? [];
    const text = JSON.stringify(items.map((item) => item.props.children));
    expect(text).toContain("installation");
    expect(text).toContain("loads");
    expect(text).toContain("PASS");
  });
});

describe("the source of the review and write step", () => {
  const source = readFileSync(new URL("step-review-write.tsx", import.meta.url), "utf8");

  it("asks for the write only in the confirm handler", () => {
    expect(source.match(/callSetupOperation\("write"/g) ?? []).toHaveLength(1);
    const handler = source.slice(
      source.indexOf("const confirmWrite"),
      source.indexOf("const children: ReactNode[]"),
    );
    expect(handler).toContain('callSetupOperation("write"');
    expect(handler).toContain('expectedHash: "absent"');
  });

  it("gives the confirm of the dialog to the handler that writes", () => {
    expect(source).toContain("onConfirm: confirmWrite");
  });
});
