import { describe, expect, it, vi } from "vitest";

import { MAX_SETUP_TEXT_BYTES } from "./setup-client";
import type { SetupStorage } from "./setup-client";
import { loadSetupDraft } from "./setup-draft";
import type { SetupDraft } from "./setup-draft";
import { failureText } from "./steps/review-helpers";
import {
  firstRunDraft,
  initialDraft,
  recommendBody,
  sessionBanner,
  stepItems,
  visibleSteps,
  withDetectedTools,
} from "./settings-shell";
import type { SetupDetection } from "./setup-types";

const NOW = "2026-12-27T10:11:12.000Z";

const DRAFT: SetupDraft = {
  version: 1,
  baseHash: "absent",
  withheld: [],
  updatedAtIso: NOW,
  candidate: { schemaVersion: 2, hosts: {} },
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
      models: [{ id: "model-a", variants: ["fast", "slow"] }],
    },
    {
      id: "claude-code",
      installed: false,
      detectOutput: "",
      signIn: "signed-out",
      models: "unknown",
    },
    {
      id: "agy",
      installed: true,
      detectOutput: "",
      signIn: "unknown",
      models: { source: "fallback", models: [{ id: "fallback-model" }] },
    },
  ],
};

function storageOf(text: string | null): SetupStorage {
  return {
    getItem: () => text,
    setItem: () => {},
  };
}

function storedText(changes: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...DRAFT, ...changes });
}

describe("the first-run draft", () => {
  it("starts a new draft when the stored one belongs to a file", () => {
    const stored: SetupDraft = {
      ...DRAFT,
      baseHash: "existing-file-hash",
      candidate: { schemaVersion: 2, hosts: { box: {} } },
    };

    const draft = firstRunDraft(stored, NOW);

    expect(draft).toEqual({
      version: 1,
      baseHash: "absent",
      withheld: [],
      updatedAtIso: NOW,
      candidate: { schemaVersion: 2, hosts: {} },
    });
    expect(draft).not.toBe(stored);
    expect(draft.baseHash).toBe("absent");
    expect(draft.candidate).toEqual({ schemaVersion: 2, hosts: {} });
  });

  it("keeps a stored first-run draft but not one made from a file", () => {
    const stored: SetupDraft = {
      ...DRAFT,
      updatedAtIso: "2026-12-27T09:00:00.000Z",
      candidate: { schemaVersion: 2, hosts: { box: { runner: { kind: "opencode" } } } },
    };

    expect(firstRunDraft(stored, NOW)).toBe(stored);
    expect(firstRunDraft({ ...stored, baseHash: "existing-file-hash" }, NOW)).not.toBe(stored);
  });

  it("uses the initial draft for absent and unreadable stored text", () => {
    expect(firstRunDraft(loadSetupDraft(storageOf(null)), NOW)).toEqual(initialDraft(NOW));

    const malformed = [
      "{",
      "null",
      storedText({ version: undefined }),
      storedText({ version: null }),
      storedText({ baseHash: null }),
      storedText({ updatedAtIso: null }),
      storedText({ candidate: null }),
      storedText({ candidate: "text" }),
    ];
    for (const text of malformed) {
      expect(loadSetupDraft(storageOf(text)), text).toBeNull();
      expect(firstRunDraft(loadSetupDraft(storageOf(text)), NOW), text).toEqual(initialDraft(NOW));
    }
  });

  it("refuses oversized stored text before parsing and starts from the initial draft", () => {
    const parse = vi.spyOn(JSON, "parse");
    const text = storedText({ candidate: { note: "x".repeat(MAX_SETUP_TEXT_BYTES) } });
    expect(new TextEncoder().encode(text).byteLength).toBeGreaterThan(MAX_SETUP_TEXT_BYTES);

    expect(loadSetupDraft(storageOf(text))).toBeNull();
    expect(parse).not.toHaveBeenCalled();
    expect(firstRunDraft(loadSetupDraft(storageOf(text)), NOW)).toEqual(initialDraft(NOW));
  });

  it("keeps an unknown candidate key", () => {
    const text = storedText({ candidate: { schemaVersion: 2, hosts: {}, future: { keep: true } } });
    const loaded = loadSetupDraft(storageOf(text));

    expect(loaded?.candidate).toEqual({ schemaVersion: 2, hosts: {}, future: { keep: true } });
    expect(firstRunDraft(loaded, NOW).candidate).toHaveProperty("future", { keep: true });
  });

  it("refuses reserved keys in a stored draft", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const text = `{"version":1,"baseHash":"absent","withheld":[],"updatedAtIso":"${NOW}","candidate":{"hosts":{"box":{"runner":{"kind":"agy","${key}":{}}}}}}`;
      expect(loadSetupDraft(storageOf(text)), key).toBeNull();
    }
  });

  it("refuses an array-like stored list as not an array", () => {
    const text = storedText({ withheld: { 0: "policy.telemetry.salt", length: 1 } });

    expect(loadSetupDraft(storageOf(text))).toBeNull();
  });
});

describe("the visible steps", () => {
  it("hides the agy step for a malformed hosts value", () => {
    for (const hosts of [null, [], "box", 7]) {
      const steps = visibleSteps({ schemaVersion: 2, hosts });

      expect(steps).not.toContain("agy-security");
      expect(steps).toEqual([
        "profile-hosts",
        "tools",
        "isolation",
        "seats",
        "forge",
        "verification",
        "waves",
        "shelf-credentials",
        "review",
      ]);
    }
  });

  it("shows the agy step only with an agy runner", () => {
    const withoutAgy = visibleSteps({
      schemaVersion: 2,
      hosts: { box: { runner: { kind: "opencode" } } },
    });
    const withAgy = visibleSteps({
      schemaVersion: 2,
      hosts: { box: { runner: { kind: "agy" } } },
    });

    expect(withoutAgy).not.toContain("agy-security");
    expect(withAgy).toContain("agy-security");
    expect(withAgy.indexOf("agy-security")).toBe(3);
  });

  it("marks earlier steps done and later steps pending", () => {
    expect(stepItems(["profile-hosts", "tools", "seats"], "tools")).toEqual([
      { id: "profile-hosts", label: "Profile and hosts", state: "done" },
      { id: "tools", label: "Tools", state: "active" },
      { id: "seats", label: "Seats", state: "pending" },
    ]);
  });

  it("makes the first step active when the active one is gone", () => {
    const steps = visibleSteps({ schemaVersion: 2, hosts: {} });

    expect(stepItems(steps, "agy-security")[0]).toEqual({
      id: "profile-hosts",
      label: "Profile and hosts",
      state: "active",
    });
    expect(stepItems(steps, "agy-security")[1]?.state).toBe("pending");
  });
});

describe("the detected tools in a candidate", () => {
  it("adds a tool installed later and removes none", () => {
    const candidate = {
      schemaVersion: 2,
      hosts: {},
      tools: ["opencode", "grok"],
      future: { keep: true },
    };

    const next = withDetectedTools(candidate, DETECTION);

    expect(next).toEqual({
      ...candidate,
      tools: ["opencode", "grok", "agy"],
    });
    expect(next.future).toEqual({ keep: true });
    expect(next.tools).toContain("grok");
  });

  it("starts with no tool list", () => {
    expect(withDetectedTools({ schemaVersion: 2, hosts: {} }, DETECTION)).toEqual({
      schemaVersion: 2,
      hosts: {},
      tools: ["opencode", "agy"],
    });
  });

  it("changes a valid tool list and leaves an invalid list unchanged", () => {
    for (const tools of ["opencode", { 0: "opencode", length: 1 }, ["opencode", 3], [null]]) {
      const candidate = { schemaVersion: 2, hosts: {}, tools };
      expect(withDetectedTools(candidate, DETECTION), JSON.stringify(tools)).toBe(candidate);
    }

    const valid = { schemaVersion: 2, hosts: {}, tools: ["opencode"] };
    expect(withDetectedTools(valid, DETECTION)).not.toBe(valid);
    expect(withDetectedTools(valid, DETECTION).tools).toEqual(["opencode", "agy"]);
  });

  it("returns the candidate unchanged only when there is nothing to add", () => {
    const candidate = { schemaVersion: 2, hosts: {}, tools: ["opencode"] };
    const detection: SetupDetection = {
      ...DETECTION,
      enabledTools: DETECTION.enabledTools.map((tool) =>
        tool.id === "opencode" ? { ...tool, installed: true } : { ...tool, installed: false },
      ),
    };

    expect(withDetectedTools(candidate, detection)).toBe(candidate);
    expect(withDetectedTools(candidate, DETECTION).tools).toEqual(["opencode", "agy"]);
  });
});

describe("the recommendation request", () => {
  it("sends one model entry per variant and unwraps a fallback list", () => {
    expect(recommendBody(DETECTION, { schemaVersion: 2, hosts: {} })).toEqual({
      tools: [
        { id: "opencode", signIn: "signed-in" },
        { id: "claude-code", signIn: "signed-out" },
        { id: "agy", signIn: "unknown" },
      ],
      models: {
        opencode: [
          { id: "model-a", variant: "fast" },
          { id: "model-a", variant: "slow" },
        ],
        "claude-code": "unknown",
        agy: [{ id: "fallback-model" }],
      },
      policy: {},
    });
  });

  it("keeps unknown model lists unknown", () => {
    const body = recommendBody(DETECTION, { schemaVersion: 2, hosts: {} });

    expect(body.models["claude-code"]).toBe("unknown");
    expect(body.models["claude-code"]).not.toEqual([]);
  });

  it("sends the free seat policy only when the candidate turns free seats off", () => {
    const off = recommendBody(DETECTION, {
      schemaVersion: 2,
      hosts: {},
      policy: { useFreeSeats: false },
    });
    const on = recommendBody(DETECTION, {
      schemaVersion: 2,
      hosts: {},
      policy: { useFreeSeats: true },
    });

    expect(off.policy).toEqual({ useFreeSeats: false });
    expect(on.policy).toEqual({});
  });
});

describe("the setup session banner", () => {
  it("explains a second tab", () => {
    const banner = sessionBanner("already-open");

    expect(banner).toContain("another tab");
    expect(banner).toContain("fleet-v2 setup --ui");
  });

  it("tells the reader to open the new address in the same tab", () => {
    for (const reason of ["session-expired", "missing-session"] as const) {
      const banner = sessionBanner(reason);

      expect(banner, reason).toContain("fleet-v2 setup --ui");
      expect(banner, reason).toContain("new address");
      expect(banner, reason).toContain("same tab");
      expect(banner, reason).toContain("draft");
      expect(banner, reason).toContain("this tab only");
    }
  });

  it("says that editing runs in setup mode", () => {
    expect(sessionBanner("not-setup-mode")).toContain("Editing runs in setup mode");
  });

  it("uses the ordinary failure text for every other reason", () => {
    for (const reason of ["conflict", "invalid", "malformed", "unreachable"] as const) {
      expect(sessionBanner(reason)).toBe(failureText(reason));
    }
  });
});
