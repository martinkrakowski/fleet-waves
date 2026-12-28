import { afterEach, describe, expect, it, vi } from "vitest";

import { MAX_SETUP_TEXT_BYTES } from "./setup-client";
import type { SetupStorage } from "./setup-client";
import { SETUP_DRAFT_STORAGE_KEY, loadSetupDraft, saveSetupDraft } from "./setup-draft";
import type { SetupDraft } from "./setup-draft";

const DRAFT: SetupDraft = {
  version: 1,
  baseHash: "abc",
  withheld: ["policy.telemetry.salt"],
  updatedAtIso: "2026-01-02T03:04:05.006Z",
  candidate: { profile: "single", policy: { telemetry: { enabled: true } }, seats: [1, null] },
};

function memoryStorage() {
  const items = new Map<string, string>();
  const storage: SetupStorage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
  };
  return { storage, items };
}

function holding(text: string) {
  const memory = memoryStorage();
  memory.items.set(SETUP_DRAFT_STORAGE_KEY, text);
  return memory;
}

/** The stored form of the draft with some fields replaced; `undefined` leaves one out. */
const stored = (changes: Record<string, unknown> = {}) => JSON.stringify({ ...DRAFT, ...changes });
const bytesOf = (text: string) => new TextEncoder().encode(text).byteLength;

/** A draft whose stored text is exactly `bytes` long, filled with two-byte letters. */
function draftOfBytes(bytes: number): SetupDraft {
  const room = bytes - bytesOf(JSON.stringify({ ...DRAFT, candidate: { note: "" } }));
  return { ...DRAFT, candidate: { note: "é".repeat(Math.floor(room / 2)) + "a".repeat(room % 2) } };
}

/** A save is refused and leaves the earlier draft; the same text in storage is not loaded. */
function expectRefused(draft: SetupDraft): void {
  const { storage, items } = holding(stored());
  expect(saveSetupDraft(draft, storage)).toBe(false);
  expect(items.get(SETUP_DRAFT_STORAGE_KEY)).toBe(stored());
  expect(loadSetupDraft(holding(JSON.stringify(draft)).storage)).toBeNull();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the setup draft of the tab", () => {
  it("gives back the draft it saved, with the withheld names", () => {
    const { storage, items } = memoryStorage();
    vi.stubGlobal("sessionStorage", storage);
    expect(saveSetupDraft(DRAFT)).toBe(true);
    expect([...items.keys()]).toEqual([SETUP_DRAFT_STORAGE_KEY]);
    expect(loadSetupDraft()).toEqual(DRAFT);

    const next: SetupDraft = { ...DRAFT, baseHash: "absent", withheld: [], candidate: {} };
    expect(saveSetupDraft(next, storage)).toBe(true);
    expect(loadSetupDraft(storage)).toEqual(next);
    expect(items.size).toBe(1);
  });

  it("reads nothing from a stored draft it cannot trust", () => {
    expect(loadSetupDraft(memoryStorage().storage)).toBeNull();
    expect(loadSetupDraft(holding(stored()).storage)).toEqual(DRAFT);

    const damaged = [
      "", "{", "null", "[]", '"draft"',
      ...Object.keys(DRAFT).flatMap((key) => [stored({ [key]: undefined }), stored({ [key]: null })]),
      stored({ version: 2 }), stored({ version: "1" }),
      stored({ baseHash: "" }), stored({ baseHash: "  " }), stored({ baseHash: 1 }),
      stored({ withheld: { length: 0 } }), stored({ withheld: "policy" }), stored({ withheld: [1] }),
      stored({ updatedAtIso: "2026-01-02T03:04:05Z" }), stored({ updatedAtIso: "yesterday" }), stored({ updatedAtIso: 1 }),
      stored({ candidate: [] }), stored({ candidate: "text" }),
      stored({ surplus: 1 }),
      stored().replace('"profile"', '"__proto__"'),
      stored().replace('"telemetry"', '"constructor"'),
      stored().replace('"enabled"', '"prototype"'),
      stored() + " ".repeat(MAX_SETUP_TEXT_BYTES),
    ];
    for (const text of damaged) {
      const { storage, items } = holding(text);
      expect(loadSetupDraft(storage), text.slice(0, 200)).toBeNull();
      expect(items.get(SETUP_DRAFT_STORAGE_KEY)).toBe(text);
    }
  });

  it("keeps the earlier draft when a save is refused", () => {
    const { storage, items } = memoryStorage();
    expect(saveSetupDraft(DRAFT, storage)).toBe(true);
    const earlier = items.get(SETUP_DRAFT_STORAGE_KEY);
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const refused: object[] = [
      { ...DRAFT, baseHash: " " },
      { ...DRAFT, surplus: 1 },
      { ...DRAFT, updatedAtIso: "2026-01-02" },
      { ...DRAFT, candidate: JSON.parse('{"a":{"__proto__":1}}') as object },
      { ...DRAFT, candidate: cycle },
      draftOfBytes(MAX_SETUP_TEXT_BYTES + 1),
    ];
    for (const draft of refused) {
      expect(saveSetupDraft(draft as SetupDraft, storage)).toBe(false);
      expect(items.get(SETUP_DRAFT_STORAGE_KEY)).toBe(earlier);
    }
  });

  it("answers without throwing when the storage refuses", () => {
    const refuse = (): never => {
      throw new Error("denied");
    };
    const denied: SetupStorage = { getItem: refuse, setItem: refuse };
    expect(saveSetupDraft(DRAFT, denied)).toBe(false);
    expect(loadSetupDraft(denied)).toBeNull();
    vi.stubGlobal("sessionStorage", undefined);
    expect(saveSetupDraft(DRAFT)).toBe(false);
    expect(loadSetupDraft()).toBeNull();
  });

  it("counts the size of a draft in bytes", () => {
    const largest = draftOfBytes(MAX_SETUP_TEXT_BYTES);
    const { storage, items } = memoryStorage();
    expect(saveSetupDraft(largest, storage)).toBe(true);
    expect(bytesOf(items.get(SETUP_DRAFT_STORAGE_KEY) ?? "")).toBe(MAX_SETUP_TEXT_BYTES);
    expect(loadSetupDraft(storage)).toEqual(largest);

    const over = JSON.stringify(draftOfBytes(MAX_SETUP_TEXT_BYTES + 1));
    expect(over.length).toBeLessThan(MAX_SETUP_TEXT_BYTES);
    expect(saveSetupDraft(draftOfBytes(MAX_SETUP_TEXT_BYTES + 1), memoryStorage().storage)).toBe(false);
    const parse = vi.spyOn(JSON, "parse");
    expect(loadSetupDraft(holding(over).storage)).toBeNull();
    expect(parse).not.toHaveBeenCalled();
  });

  it("refuses to save or load a draft holding secret-shaped text or the telemetry salt", () => {
    const { storage, items } = memoryStorage();
    expect(saveSetupDraft(DRAFT, storage)).toBe(true);
    const earlier = items.get(SETUP_DRAFT_STORAGE_KEY);

    // Assembled from fragments so this file itself holds no complete secret shape.
    const token = ["gh", "p_", "A".repeat(24)].join("");
    const fine = ["github_p", "at_", "A".repeat(24)].join("");
    const late = "x".repeat(70_000) + " " + token;
    const bearer = ["Bea", "rer ", "sample-value"].join("");
    const upper = ["BEAR", "ER ", "sample-value"].join("");
    const mixed = ["BeAr", "Er ", "sample-value"].join("");
    expect(bytesOf(JSON.stringify({ ...DRAFT, candidate: { note: late } }))).toBeGreaterThan(70_000);

    const refused: SetupDraft[] = [
      { ...DRAFT, baseHash: token },
      { ...DRAFT, candidate: { [token]: "held" } },
      { ...DRAFT, candidate: { note: token } },
      { ...DRAFT, candidate: { note: fine } },
      { ...DRAFT, candidate: { note: late } },
      { ...DRAFT, candidate: { note: bearer } },
      { ...DRAFT, candidate: { note: upper } },
      { ...DRAFT, candidate: { note: mixed } },
      { ...DRAFT, candidate: { policy: { telemetry: { salt: null } } } },
      { ...DRAFT, candidate: { policy: { telemetry: { salt: "value" } } } },
    ];
    for (const draft of refused) {
      const text = JSON.stringify(draft);
      expect(saveSetupDraft(draft, storage)).toBe(false);
      expect(items.get(SETUP_DRAFT_STORAGE_KEY)).toBe(earlier);
      expect(loadSetupDraft(holding(text).storage)).toBeNull();
    }
  });

  it.each([
    "task-fix-issue-3373-setup-draft",
    "risk-assessment-2026-q4-review",
    "/srv/desk-01-backup-volume-main",
    "Task-Board-Adapters-2026-Q4-Review",
    "/srv/Disk-02/desk-07-Backup-Volume-EU2",
    "mask-2026-10-27T18-04-05-Run-B",
    "himalaya29.build-cache-Volume-2026",
    "mygithub_pat_rotation_schedule_2026",
  ])("keeps the ordinary value %s on save and on load", (value) => {
    const draft: SetupDraft = { ...DRAFT, candidate: { worktreeRoot: value, [value]: [value] } };
    const { storage, items } = memoryStorage();
    expect(saveSetupDraft(draft, storage)).toBe(true);
    expect(items.get(SETUP_DRAFT_STORAGE_KEY)).toBe(JSON.stringify(draft));
    expect(loadSetupDraft(storage)).toEqual(draft);
  });

  // Joined from parts, with one repeated letter as the value, so this file holds no key.
  const filler = "a".repeat(20);
  const keys: readonly (readonly [string, string])[] = [
    ["a routed provider key", ["sk", "-or-v1-", filler].join("")],
    ["a provider key with separators", ["sk", "-pro_j-", filler, "A7-", "b_c"].join("")],
    ["an access token", ["ya", "29.", "a-b_", filler].join("")],
    ["a fine-grained token", ["github", "_pat_", "a_", filler].join("")],
    ["a classic token", ["gh", "p_", filler].join("")],
    ["an access key id", ["AK", "IA", "A".repeat(16)].join("")],
    ["an API key with separators", ["AI", "za", "aaaa-_".repeat(6)].join("")],
    ["a short chat token", ["xo", "xb-", "aaaa-".repeat(3)].join("")],
    ["an assigned password", ["pass", "word: '", "a".repeat(8), "'"].join("")],
    ["an address with a password", ["http", "s://user:", "a".repeat(8), "@host"].join("")],
  ];
  const places: readonly (readonly [string, string])[] = [
    ["at the start", ""],
    ["after a letter", "x"],
    ["after a digit", "7"],
    ["after a slash", "/"],
    ["after a quote", '"'],
    ["after an ordinary name", "task-fix-issue-3373-setup-draft x"],
  ];
  it.each(keys.flatMap(([kind, key]) => places.map(([place, before]) => [kind, place, before + key] as const)))(
    "refuses %s %s on save and on load",
    (_kind, _place, note) => {
      expectRefused({ ...DRAFT, candidate: { note } });
    },
  );

  it("refuses a provider key of short parts where a word starts, also behind an ordinary name", () => {
    const key = ["sk", "-aaaa-1111", "-bbbb-2222", "-cccc"].join("");
    for (const before of ["", "/", "-", "_", "task-fix-issue-3373-setup-draft "]) {
      expectRefused({ ...DRAFT, candidate: { note: before + key } });
    }
  });

  it.each([
    ["a provider key", ["sk", "-"].join(""), "-b"],
    ["an access token", ["ya", "29."].join(""), "-b"],
    ["a fine-grained token", ["github", "_pat_"].join(""), "_b"],
  ])("after a letter keeps %s with a run of 19 letters and digits and refuses one of 20", (_kind, prefix, end) => {
    // The digit matters: words of lower-case letters alone are not a key to the registry.
    const keyOfRun = (length: number) => `${prefix}${"a".repeat(length - 1)}1${end}`;
    const kept: SetupDraft = { ...DRAFT, candidate: { note: `x${keyOfRun(19)}` } };
    const { storage } = memoryStorage();
    expect(saveSetupDraft(kept, storage)).toBe(true);
    expect(loadSetupDraft(storage)).toEqual(kept);

    expectRefused({ ...DRAFT, candidate: { note: `x${keyOfRun(20)}` } });
    expectRefused({ ...DRAFT, candidate: { note: keyOfRun(19) } });
  });

  it("refuses a task- name that ends in a hash of 40 hexadecimal characters", () => {
    expectRefused({ ...DRAFT, candidate: { note: `task-${"0a1b2c3d".repeat(5)}` } });
  });

  it("refuses an assigned password directly after a letter, however short its parts", () => {
    const note = ["xpass", "word: '", "aaa-111", "'"].join("");
    expectRefused({ ...DRAFT, candidate: { note } });
  });

  it("refuses secret-shaped text and control characters inside arrays, deeper objects and key names", () => {
    const token = ["gh", "p_", "A".repeat(24)].join("");
    for (const text of [token, "a\u0007b"]) {
      expectRefused({ ...DRAFT, candidate: { seats: ["fine", text] } });
      expectRefused({ ...DRAFT, candidate: { policy: { review: { seat: { note: text } } } } });
      expectRefused({ ...DRAFT, candidate: { policy: { review: [{ [text]: "fine" }] } } });
    }
  });

  it("refuses a stored draft whose repeated key hides secret-shaped text", () => {
    const token = ["gh", "p_", "A".repeat(24)].join("");
    const base = stored();
    const hidden = [
      base.replace(
        '"candidate":{"profile":"single"',
        `"candidate":{"note":${JSON.stringify(token)},"note":"ok","profile":"single"`,
      ),
      base.replace(
        '"candidate":{"profile":"single"',
        `"candidate":{"\\u006eote":${JSON.stringify(token)},"note":"ok","profile":"single"`,
      ),
      base.replace('"candidate":', `"candidate":{"note":${JSON.stringify(token)}},"candidate":`),
    ];
    for (const text of hidden) {
      expect(text).not.toBe(base);
      expect(loadSetupDraft(holding(text).storage)).toBeNull();
    }
  });

  it("refuses unknown withheld names, control characters and over-deep candidates", () => {
    const { storage, items } = memoryStorage();
    expect(saveSetupDraft(DRAFT, storage)).toBe(true);
    const earlier = items.get(SETUP_DRAFT_STORAGE_KEY);

    /** A candidate whose scalar sits at `levels`, with the candidate itself level 1. */
    const nested = (levels: number): Record<string, unknown> => {
      let node: unknown = 1;
      for (let i = 1; i < levels; i += 1) node = { child: node };
      return node as Record<string, unknown>;
    };
    const flat = (scalars: number): Record<string, unknown> =>
      Object.fromEntries(Array.from({ length: scalars }, (_, i) => [`k${i}`, i]));
    const listed = (scalars: number): Record<string, unknown> => ({ list: Array.from({ length: scalars }, () => 1) });

    const refused: SetupDraft[] = [
      { ...DRAFT, withheld: ["policy.other"] },
      { ...DRAFT, withheld: ["policy.telemetry.salt", "policy.telemetry.salt"] },
      { ...DRAFT, baseHash: "ab\u0000c" },
      { ...DRAFT, baseHash: "ab\u2028c" },
      { ...DRAFT, candidate: { "a\nb": 1 } },
      { ...DRAFT, candidate: { note: "a\u2029b" } },
      { ...DRAFT, candidate: nested(17) },
      { ...DRAFT, candidate: flat(4096) },
      { ...DRAFT, candidate: listed(4095) },
    ];
    for (const draft of refused) {
      const text = JSON.stringify(draft);
      expect(saveSetupDraft(draft, storage)).toBe(false);
      expect(items.get(SETUP_DRAFT_STORAGE_KEY)).toBe(earlier);
      expect(loadSetupDraft(holding(text).storage)).toBeNull();
    }

    const atLimits: SetupDraft[] = [
      { ...DRAFT, candidate: nested(16) },
      { ...DRAFT, candidate: flat(4095) },
      { ...DRAFT, candidate: listed(4094) },
    ];
    for (const draft of atLimits) {
      const memory = memoryStorage();
      expect(saveSetupDraft(draft, memory.storage)).toBe(true);
      expect(loadSetupDraft(memory.storage)).toEqual(draft);
    }
  });

  it("keeps a draft holding credential file paths and task- names", () => {
    // Built from fragments so this file itself matches no path rule.
    const homePath = (user: string, rest: string) => ["/ho", "me/", user, "/", rest].join("");
    const draft: SetupDraft = {
      ...DRAFT,
      candidate: {
        task: "task-board-adapters",
        "task-secret-screen": "task-lane-diff-check",
        credentials: [
          homePath("alice", ".ssh/id_ed25519"),
          homePath("bob", ".config/gh/hosts.yml"),
          homePath("alice", [".antigravity/antigravity", "-oauth-token"].join("")),
        ],
      },
    };
    const { storage, items } = memoryStorage();
    expect(saveSetupDraft(draft, storage)).toBe(true);
    expect(items.get(SETUP_DRAFT_STORAGE_KEY)).toBe(JSON.stringify(draft));
    expect(loadSetupDraft(storage)).toEqual(draft);

    // The same draft is refused once a secret shape is added, so acceptance is
    // not what an unscreened implementation would give every draft.
    const secret = ["gh", "p_", "A".repeat(24)].join("");
    const withSecret: SetupDraft = { ...draft, candidate: { ...draft.candidate, note: secret } };
    expect(saveSetupDraft(withSecret, storage)).toBe(false);
    expect(loadSetupDraft(holding(JSON.stringify(withSecret)).storage)).toBeNull();
    expect(items.get(SETUP_DRAFT_STORAGE_KEY)).toBe(JSON.stringify(draft));
  });

  it("pins the envelope rules and keeps unknown keys inside the candidate", () => {
    const { storage, items } = memoryStorage();
    expect(saveSetupDraft(DRAFT, storage)).toBe(true);
    const earlier = items.get(SETUP_DRAFT_STORAGE_KEY);

    const malformed: object[] = [
      { version: undefined, baseHash: "abc", withheld: [], updatedAtIso: DRAFT.updatedAtIso, candidate: {} },
      { ...DRAFT, baseHash: null },
      { ...DRAFT, candidate: null },
      { ...DRAFT, updatedAtIso: 1 },
      { ...DRAFT, surplus: 1 },
      { ...DRAFT, withheld: { 0: "policy.telemetry.salt", length: 1 } },
      { ...DRAFT, candidate: JSON.parse('{"constructor":1}') as object },
      draftOfBytes(MAX_SETUP_TEXT_BYTES + 1),
    ];
    for (const draft of malformed) {
      expect(saveSetupDraft(draft as SetupDraft, storage)).toBe(false);
      expect(items.get(SETUP_DRAFT_STORAGE_KEY)).toBe(earlier);
    }
    expect(loadSetupDraft(holding(stored({ withheld: { 0: "policy.telemetry.salt", length: 1 } })).storage)).toBeNull();

    const withExtra: SetupDraft = { ...DRAFT, candidate: { ...DRAFT.candidate, "task-extra": "held" } };
    expect(saveSetupDraft(withExtra, storage)).toBe(true);
    expect(loadSetupDraft(storage)).toEqual(withExtra);
  });
});
