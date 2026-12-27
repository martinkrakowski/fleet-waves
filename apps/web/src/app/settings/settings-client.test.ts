/**
 * Source and behaviour contracts of the `/settings` first-run page.
 *
 * Source assertions pin the boundaries the page keeps: one decoded setup-mode
 * switch, one module-scope session exchange, the two mount reads, the draft
 * store, and the single write behind the review step's confirmation. Rendered
 * trees and real boundary decoders pin what the page and its inputs do.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Banner, Button, Stepper } from "@fleet/ui";

import SettingsPage from "./page";
import { SettingsClient } from "./settings-client";
import { MAX_SETUP_TEXT_BYTES } from "./setup-client";
import type { SetupStorage } from "./setup-client";
import { SETUP_DRAFT_STORAGE_KEY, loadSetupDraft } from "./setup-draft";
import type { SetupDraft } from "./setup-draft";
import { recommendBody, sessionBanner, visibleSteps } from "./settings-shell";
import { failureText } from "./steps/review-helpers";
import { StepProfileHosts } from "./steps/step-profile-hosts";
import { StepReviewWrite } from "./steps/step-review-write";
import { StepSeats } from "./steps/step-seats";
import type { SetupDetection, SetupState, SetupValidation } from "./setup-types";

const hooks = vi.hoisted(() => ({
  slots: [] as unknown[],
  next: 0,
  effects: [] as (() => void | (() => void))[],
}));

const calls = vi.hoisted(() => ({
  callSetupOperation: vi.fn<(operation: string, body?: unknown) => Promise<unknown>>(),
  openSetupSession: vi.fn<() => Promise<unknown>>(),
}));

vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useState: (initial: unknown) => {
    const at = hooks.next++;
    if (at >= hooks.slots.length) {
      hooks.slots[at] = typeof initial === "function" ? (initial as () => unknown)() : initial;
    }
    return [hooks.slots[at], (value: unknown) => {
      hooks.slots[at] = value;
    }];
  },
  useEffect: (effect: () => void | (() => void)) => {
    hooks.effects.push(effect);
  },
}));

vi.mock("./setup-client", async (load) => ({
  ...(await load<typeof import("./setup-client")>()),
  callSetupOperation: calls.callSetupOperation,
  openSetupSession: calls.openSetupSession,
}));

// These two step files carry JSX, which this package's `jsx: preserve` cannot load in vitest.
vi.mock("./steps/step-tools", async () => {
  const { createElement: h } = await import("react");
  return { StepTools: () => h("section", null, "Tools") };
});

vi.mock("./steps/step-isolation", async () => {
  const { createElement: h } = await import("react");
  return { StepIsolation: () => h("section", null, "Isolation") };
});

type Props = Record<string, unknown> & { readonly children?: ReactNode };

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

const html = (node: ReactNode) => renderToStaticMarkup(node as ReactElement);

const NOW = "2026-12-27T10:11:12.000Z";

const DRAFT: SetupDraft = {
  version: 1,
  baseHash: "absent",
  withheld: [],
  updatedAtIso: NOW,
  candidate: { schemaVersion: 2, hosts: {} },
};

const STATE_ABSENT: SetupState = {
  exists: false,
  schemaVersion: null,
  hash: "absent",
  profile: null,
  valid: false,
};

const STATE_EXISTING: SetupState = {
  ...STATE_ABSENT,
  exists: true,
  hash: "file-hash",
  valid: true,
};

const DETECTION: SetupDetection = {
  platform: "linux",
  cwd: "/work",
  platformTools: [],
  enabledTools: [
    {
      id: "opencode",
      installed: true,
      detectOutput: "",
      signIn: "signed-in",
      models: [{ id: "model-a" }],
    },
    {
      id: "claude-code",
      installed: false,
      detectOutput: "",
      signIn: "signed-out",
      models: "unknown",
    },
    { id: "grok", installed: false, detectOutput: "", signIn: "unknown", models: "unknown" },
    { id: "agy", installed: true, detectOutput: "", signIn: "unknown", models: "unknown" },
  ],
};

const VALIDATION_OK: SetupValidation = {
  ok: true,
  errors: [],
  diff: { removed: [], added: [] },
  currentHash: "absent",
};

function installStorage(initial: string | null = null, writable = true) {
  const map = new Map<string, string>();
  if (initial !== null) {
    map.set(SETUP_DRAFT_STORAGE_KEY, initial);
  }
  const storage: SetupStorage = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      if (!writable) {
        throw new Error("storage unavailable");
      }
      map.set(key, value);
    },
  };
  vi.stubGlobal("sessionStorage", storage);
  return { storage, map };
}

function readOnlyStorage(text: string): SetupStorage {
  return { getItem: () => text, setItem: () => {} };
}

const settle = async () => {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

async function mountClient(answers: Partial<Record<string, unknown>> = {}) {
  calls.callSetupOperation.mockReset();
  calls.callSetupOperation.mockImplementation(async (operation: string) => {
    if (Object.hasOwn(answers, operation)) {
      return answers[operation];
    }
    if (operation === "state") {
      return { ok: true, value: STATE_ABSENT };
    }
    if (operation === "detect") {
      return { ok: true, value: DETECTION };
    }
    if (operation === "validate") {
      return { ok: true, value: VALIDATION_OK };
    }
    return { ok: false, reason: "refused" };
  });
  hooks.slots = [];
  hooks.next = 0;
  hooks.effects = [];
  const tree = () => {
    hooks.next = 0;
    return SettingsClient() as ReactElement<Props>;
  };
  const runEffects = () => {
    for (const effect of hooks.effects.splice(0)) {
      effect();
    }
  };
  tree();
  runEffects();
  await settle();
  return {
    tree,
    runEffects,
    openStep: async (count: number) => {
      for (let at = 0; at < count; at += 1) {
        call(find(tree(), Button).find((button) => button.props.children === "Next"), "onClick");
        tree();
        runEffects();
        await settle();
      }
    },
  };
}

let realClient: typeof import("./setup-client") | null = null;

async function loadRealClient(): Promise<typeof import("./setup-client")> {
  realClient ??= await vi.importActual<typeof import("./setup-client")>("./setup-client");
  return realClient;
}

function textResponse(text: string): Response {
  const bytes = new TextEncoder().encode(text);
  return {
    status: 200,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  } as Response;
}

async function decodeAnswer(operation: string, text: string): Promise<unknown> {
  const actual = await loadRealClient();
  vi.stubGlobal("fetch", async () => textResponse(text));
  return actual.callSetupOperation(operation as "state", {}, {
    storage: { getItem: () => "session-12345", setItem: () => {} },
  });
}

function renderPage(): string {
  hooks.slots = [];
  hooks.next = 0;
  hooks.effects = [];
  return html(createElement(SettingsPage));
}

describe("settings page sources", () => {
  const dir = join(import.meta.dirname);
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  const page = read("page.tsx");
  const client = read("settings-client.tsx");
  const css = read("settings.module.css");
  const globals = readFileSync(join(dir, "..", "globals.css"), "utf8");

  it("decodes the setup mode switch once at the dynamic page boundary", () => {
    expect(page).toContain('export const dynamic = "force-dynamic"');
    expect(page).toContain("createCodec(");
    expect(page).toContain('"web.settings.switch"');
    expect(page).toContain("exact: true");
    expect(page).toContain("decoded.ok && decoded.value.FLEET_SETUP_MODE === \"1\"");
    expect(page.match(/envCodec\.decode\(/g)).toHaveLength(1);
    expect(page).toContain("fleet-v2 setup --ui");
  });

  it("exchanges the session at module scope and reads state, four tools and the stored draft on mount", () => {
    expect(client).toContain('"use client"');
    expect(client).toContain('typeof window === "undefined" ? null : openSetupSession()');
    expect(client).toContain('callSetupOperation("state")');
    expect(client).toContain('callSetupOperation("detect", { enabledTools: TOOL_IDS })');
    expect(client).toContain('"claude-code", "opencode", "grok", "agy"');
    expect(client).toContain("firstRunDraft(loadSetupDraft()");
    expect(client).toContain("withDetectedTools(");
    expect(client).toContain("saveSetupDraft(");
    expect(client).toContain("Stepper");
    expect(client).toContain('children: "Back"');
    expect(client).toContain('children: "Next"');
    expect(client).toContain("sessionBanner(");
  });

  it("keeps every write behind the review step component", () => {
    expect(client).not.toContain('"write"');
    expect(client).not.toContain('callSetupOperation("write"');
    expect(client).toContain('createElement(StepReviewWrite, { draft, state: loaded.state })');
    expect(client).toContain("recommendBody(");
    expect(client).toContain('callSetupOperation("validate"');
  });

  it("uses only existing custom properties and no literal colours in its stylesheet", () => {
    const defined = new Set([...globals.matchAll(/^\s*(--[a-z0-9-]+):/gm)].map((match) => match[1]));
    const used = [...css.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((match) => match[1]);
    expect(used.length).toBeGreaterThan(5);
    for (const name of used) {
      expect(defined.has(name), name).toBe(true);
    }
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(/);
  });

  it("decodes every setup answer and draft through exact codec shapes", () => {
    const setupClient = read("setup-client.ts");
    const setupDraft = read("setup-draft.ts");
    expect(setupClient).toContain('createCodec(id, { kind: "object", exact: true, fields }');
    expect(setupClient).toContain("MAX_SETUP_TEXT_BYTES");
    expect(setupDraft).toContain('shape("web.setup.draft"');
    expect(setupDraft).toContain("MAX_SETUP_TEXT_BYTES");
  });
});

describe("the settings page switch", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("shows the note outside setup mode", () => {
    for (const value of [undefined, "", "0", "true", " 1", "1 ", "x".repeat(17)]) {
      vi.unstubAllEnvs();
      if (value === undefined) {
        delete process.env.FLEET_SETUP_MODE;
      } else {
        vi.stubEnv("FLEET_SETUP_MODE", value);
      }
      const markup = renderPage();
      expect(markup, String(value)).toContain("fleet-v2 setup --ui");
      expect(markup, String(value)).not.toContain("Reading the setup state");
      expect(markup, String(value)).not.toContain("<ol");
    }
  });

  it("renders the client when the switch is exactly 1", () => {
    vi.stubEnv("FLEET_SETUP_MODE", "1");

    const markup = renderPage();

    expect(markup).toContain("Reading the setup state");
    expect(markup).not.toContain("fleet-v2 setup --ui");
  });
});

describe("the first-run settings client", () => {
  beforeEach(() => {
    installStorage();
    calls.openSetupSession.mockReset();
    calls.openSetupSession.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reads state and detection with the four tool ids", async () => {
    await mountClient();

    expect(calls.callSetupOperation.mock.calls.map(([operation]) => operation)).toEqual(["state", "detect"]);
    expect(calls.callSetupOperation.mock.calls[1]?.[1]).toEqual({
      enabledTools: ["claude-code", "opencode", "grok", "agy"],
    });
  });

  it("shows no editor on an unreadable state", async () => {
    for (const reason of ["malformed", "unreachable", "server-error"] as const) {
      const view = await mountClient({ state: { ok: false, reason } });
      const tree = view.tree();
      expect(find(tree, Banner)[0]?.props.title, reason).toBe("Setup state could not be read");
      expect(find(tree, Banner)[0]?.props.children, reason).toBe(failureText(reason));
      expect(find(tree, Stepper), reason).toHaveLength(0);
      expect(find(tree, StepProfileHosts), reason).toHaveLength(0);
      expect(find(tree, StepReviewWrite), reason).toHaveLength(0);
    }
  });

  it("shows no editor when the detection answer is unreadable", async () => {
    const view = await mountClient({ detect: { ok: false, reason: "malformed" } });

    expect(find(view.tree(), Banner)[0]?.props.title).toBe("Setup state could not be read");
    expect(find(view.tree(), Stepper)).toHaveLength(0);
  });

  it("keeps the draft when the session ends", async () => {
    const stored = JSON.stringify({
      ...DRAFT,
      candidate: { schemaVersion: 2, hosts: { box: {} } },
    });
    const { map } = installStorage(stored);
    const view = await mountClient({ state: { ok: false, reason: "session-expired" } });
    const tree = view.tree();

    expect(html(tree)).toContain(sessionBanner("session-expired"));
    expect(find(tree, Stepper)).toHaveLength(0);
    expect(map.get(SETUP_DRAFT_STORAGE_KEY)).toBe(stored);
    expect(loadSetupDraft(readOnlyStorage(map.get(SETUP_DRAFT_STORAGE_KEY) ?? ""))?.candidate).toEqual({
      schemaVersion: 2,
      hosts: { box: {} },
    });
  });

  it("exchanges the fragment token once at module scope in the browser", async () => {
    calls.openSetupSession.mockResolvedValue({ ok: true, value: null });
    vi.stubGlobal("window", {});
    vi.resetModules();
    calls.callSetupOperation.mockClear();
    await import("./settings-client");

    expect(calls.openSetupSession).toHaveBeenCalledTimes(1);
    expect(calls.callSetupOperation).not.toHaveBeenCalled();
  });

  it("offers no editor over an existing file", async () => {
    const view = await mountClient({ state: { ok: true, value: STATE_EXISTING } });
    const tree = view.tree();

    expect(find(tree, Banner)[0]?.props.title).toBe("This page handles first-run setup only");
    expect(find(tree, Stepper)).toHaveLength(0);
    expect(find(tree, StepProfileHosts)).toHaveLength(0);
    expect(find(tree, StepReviewWrite)).toHaveLength(0);
  });

  it("applies detected tools to the stored first-run draft", async () => {
    const stored = JSON.stringify({
      ...DRAFT,
      candidate: { schemaVersion: 2, hosts: {}, tools: ["opencode"] },
    });
    const { map } = installStorage(stored);
    const view = await mountClient();
    const saved = loadSetupDraft(readOnlyStorage(map.get(SETUP_DRAFT_STORAGE_KEY) ?? ""));

    const shown = find(view.tree(), StepProfileHosts)[0]?.props.draft as SetupDraft | undefined;
    expect(saved?.baseHash).toBe("absent");
    expect(saved?.candidate.tools).toEqual(["opencode", "agy"]);
    expect(shown?.candidate.tools).toEqual(["opencode", "agy"]);
  });

  it("says the change is not kept in this tab when the draft cannot be stored", async () => {
    const { map } = installStorage();
    const view = await mountClient();
    installStorage(map.get(SETUP_DRAFT_STORAGE_KEY) ?? null, false);

    call(find(view.tree(), StepProfileHosts)[0], "onChange", { ...DRAFT, updatedAtIso: NOW });

    expect(find(view.tree(), Banner).some((banner) => banner.props.title === "This change is not kept in this tab")).toBe(true);
    expect(html(view.tree())).toContain("not kept in this tab");
  });

  it("sends the recommendation body and shows violations from validate on the seats step", async () => {
    const violations = ["seat policy needs a reviewer"];
    const view = await mountClient({
      validate: { ok: true, value: { ...VALIDATION_OK, errors: violations } },
      recommend: { ok: true, value: { version: "1", outcome: "no-valid-catalogue", reasons: [], skipped: [] } },
    });

    await view.openStep(visibleSteps(DRAFT.candidate).indexOf("seats"));

    const seats = find(view.tree(), StepSeats)[0];
    expect(seats?.props.violations).toEqual(violations);
    expect(calls.callSetupOperation.mock.calls.some(([operation]) => operation === "validate")).toBe(true);

    call(seats, "onRecommend");
    await settle();

    const recommend = calls.callSetupOperation.mock.calls.find(([operation]) => operation === "recommend");
    expect(recommend?.[1]).toEqual(
      recommendBody(DETECTION, { schemaVersion: 2, hosts: {}, tools: ["opencode", "agy"] }),
    );
  });

  it("has no write call outside the review step", async () => {
    const view = await mountClient();
    const steps = visibleSteps(DRAFT.candidate);

    call(find(view.tree(), StepProfileHosts)[0], "onChange", {
      ...DRAFT,
      candidate: { schemaVersion: 2, hosts: { box: {} } },
    });
    await view.openStep(steps.indexOf("review"));

    const review = find(view.tree(), StepReviewWrite)[0];
    const draft = review?.props.draft as SetupDraft | undefined;
    expect(draft?.candidate.tools).toEqual(["opencode", "agy"]);
    expect(review?.props.state).toEqual(STATE_ABSENT);
    expect(calls.callSetupOperation.mock.calls.map(([operation]) => operation)).not.toContain("write");
  });
});

describe("hostile input at the page boundary", () => {
  beforeEach(() => {
    installStorage();
    calls.openSetupSession.mockReset();
    calls.openSetupSession.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("refuses oversized input before parsing with a typed result and shows the error banner", async () => {
    const text = JSON.stringify({
      ...STATE_ABSENT,
      pad: "x".repeat(MAX_SETUP_TEXT_BYTES),
    });
    expect(new TextEncoder().encode(text).byteLength).toBeGreaterThan(MAX_SETUP_TEXT_BYTES);
    await loadRealClient();
    const parse = vi.spyOn(JSON, "parse");
    let answer: unknown;
    let draft: SetupDraft | null;
    try {
      answer = await decodeAnswer("state", text);
      draft = loadSetupDraft(readOnlyStorage(text));
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }

    expect(answer).toEqual({ ok: false, reason: "malformed" });
    expect(draft).toBeNull();
    const view = await mountClient({ state: answer });
    expect(find(view.tree(), Banner)[0]?.props.title).toBe("Setup state could not be read");
    expect(find(view.tree(), Stepper)).toHaveLength(0);
  });

  it("refuses unparseable text, missing fields, null and wrong types with a typed result and no steps", async () => {
    const texts = [
      "{",
      JSON.stringify({ exists: false }),
      "null",
      JSON.stringify({ exists: "no", hash: "absent", valid: false }),
    ];
    for (const text of texts) {
      expect(await decodeAnswer("state", text), text).toEqual({ ok: false, reason: "malformed" });
      expect(loadSetupDraft(readOnlyStorage(text)), text).toBeNull();
    }
    const view = await mountClient({ state: { ok: false, reason: "malformed" } });
    expect(find(view.tree(), Banner)[0]?.props.title).toBe("Setup state could not be read");
    expect(find(view.tree(), Stepper)).toHaveLength(0);
  });

  it("refuses an unknown key as malformed in answers and as null in the stored draft", async () => {
    expect(await decodeAnswer("state", JSON.stringify({ ...STATE_ABSENT, surprise: 1 }))).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(loadSetupDraft(readOnlyStorage(JSON.stringify({ ...DRAFT, surprise: 1 })))).toBeNull();
  });

  it("refuses reserved keys as malformed in answers and as null in the stored draft", async () => {
    expect(await decodeAnswer("state", JSON.stringify(STATE_ABSENT))).toEqual({
      ok: true,
      value: STATE_ABSENT,
    });
    expect(loadSetupDraft(readOnlyStorage(JSON.stringify(DRAFT)))).toEqual(DRAFT);
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const answer = `{"exists":false,"schemaVersion":null,"profile":null,"hash":"absent","valid":false,"${key}":{}}`;
      const stored = `{"version":1,"baseHash":"absent","withheld":[],"updatedAtIso":"${NOW}","candidate":{"schemaVersion":2,"hosts":{"box":{"${key}":{}}}}}`;
      expect(await decodeAnswer("state", answer), key).toEqual({ ok: false, reason: "malformed" });
      expect(loadSetupDraft(readOnlyStorage(stored)), key).toBeNull();
    }
  });

  it("refuses an array-like object where an array is declared as malformed in answers and as null in the stored draft", async () => {
    const answer = JSON.stringify({
      ...DETECTION,
      enabledTools: { 0: DETECTION.enabledTools[0], length: 1 },
    });
    const stored = JSON.stringify({ ...DRAFT, withheld: { 0: "policy.telemetry.salt", length: 1 } });

    expect(await decodeAnswer("detect", answer)).toEqual({ ok: false, reason: "malformed" });
    expect(loadSetupDraft(readOnlyStorage(stored))).toBeNull();
  });
});
