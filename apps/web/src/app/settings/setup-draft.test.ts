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
});
