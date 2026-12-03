import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { BriefReadRecord } from "../../../domain/lane-activity-records.js";
import { BriefReadRepositoryAdapter } from "../BriefReadRepositoryAdapter.adapter.js";
import {
  ReadOnlyStateStoreError,
  StateFileUnreadableError,
  StateFileUnreadableReadOnlyError,
} from "../file-store.js";

const LANE = {
  kind: "plan",
  projectId: "example-project",
  planId: "plan-1",
  laneId: "lane-1",
} as const;
const OTHER_LANE = {
  kind: "plan",
  projectId: "example-project",
  planId: "plan-1",
  laneId: "lane-2",
} as const;

function record(
  readAtIso: string,
  overrides: Partial<BriefReadRecord> = {},
): BriefReadRecord {
  return {
    version: 1,
    lane: LANE,
    path: "docs/plans/plan-1/lane-1.brief.md",
    outcome: "read",
    sha256: "a".repeat(64),
    bytes: 42,
    readAtIso,
    ...overrides,
  };
}

describe("BriefReadRepositoryAdapter", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "fleet-brief-reads-test-"),
    );
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it("round-trips a put through the real file and a fresh adapter", async () => {
    const writer = new BriefReadRepositoryAdapter({ stateDir: tempDir });
    expect(await writer.put(record("2026-10-27T10:00:00.000Z"))).toEqual({
      outcome: "saved",
      revision: 1,
    });

    const reader = new BriefReadRepositoryAdapter({ stateDir: tempDir });
    expect(await reader.latest(LANE)).toEqual(
      record("2026-10-27T10:00:00.000Z"),
    );
    expect(await reader.latest(OTHER_LANE)).toBeNull();
  });

  it("keeps exactly one record per lane after two puts, in the file too", async () => {
    const adapter = new BriefReadRepositoryAdapter({ stateDir: tempDir });
    await adapter.put(record("2026-10-27T10:00:00.000Z"));
    await adapter.put(record("2026-10-27T10:05:00.000Z"));
    await adapter.put(record("2026-10-27T10:06:00.000Z", { lane: OTHER_LANE }));

    const raw = JSON.parse(
      await fs.readFile(path.join(tempDir, "brief-reads.json"), "utf8"),
    ) as unknown[];
    expect(raw).toHaveLength(2);
    const laneLatest = await adapter.latest(LANE);
    expect(laneLatest!.readAtIso).toBe("2026-10-27T10:05:00.000Z");
  });

  it("an interleaved write is refused with no file corruption", async () => {
    const target = path.join(tempDir, "brief-reads.json");
    const first = new BriefReadRepositoryAdapter({ stateDir: tempDir });
    await first.put(record("2026-10-27T10:00:00.000Z"));

    // Simulate a concurrent writer that replaced the file after the read:
    // the second adapter's lock-holding put re-reads under the lock, so it
    // still succeeds; a corrupted store instead refuses.
    await fs.writeFile(target, "}{ broken", "utf8");
    const broken = new BriefReadRepositoryAdapter({ stateDir: tempDir });
    expect(await broken.latest(LANE)).toBeNull();
    expect((await broken.put(record("2026-10-27T10:05:00.000Z"))).outcome).toBe(
      "refused",
    );
    const afterRefusal = await fs.readFile(target, "utf8");
    expect(afterRefusal).toEqual("}{ broken");
  });

  it("a genuine interleaved write between read and write is refused by the CAS, leaving the file intact", async () => {
    const target = path.join(tempDir, "brief-reads.json");
    const rogue = JSON.stringify(
      [record("2026-10-27T09:00:00.000Z", { lane: OTHER_LANE })],
      null,
      2,
    );
    const first = new BriefReadRepositoryAdapter({ stateDir: tempDir });
    await first.put(record("2026-10-27T10:00:00.000Z"));

    // A writer that bypasses the lock replaces the file exactly between the
    // adapter's list read and its compare-and-swap re-read.
    const raced = new BriefReadRepositoryAdapter({
      stateDir: tempDir,
      onLockMidWrite: async () => {
        await fs.writeFile(target, rogue, "utf8");
      },
    });
    const result = await raced.put(record("2026-10-27T10:05:00.000Z"));
    expect(result).toEqual({
      outcome: "refused",
      reason:
        "the brief-read store changed during the write; no write was made",
    });
    expect(await fs.readFile(target, "utf8")).toEqual(rogue);
    const reader = new BriefReadRepositoryAdapter({ stateDir: tempDir });
    expect((await reader.latest(OTHER_LANE))!.readAtIso).toBe(
      "2026-10-27T09:00:00.000Z",
    );
    expect(await reader.latest(LANE)).toBeNull();
  });

  it("an unparsable file quarantines and reads as null", async () => {
    await fs.writeFile(path.join(tempDir, "brief-reads.json"), "nope", "utf8");
    const adapter = new BriefReadRepositoryAdapter({ stateDir: tempDir });
    expect(await adapter.latest(LANE)).toBeNull();
    expect(
      (await adapter.put(record("2026-10-27T10:00:00.000Z"))).outcome,
    ).toBe("refused");
    const quarantine = await fs.readdir(path.join(tempDir, "quarantine"));
    expect(
      quarantine.some((name) => name.startsWith("brief-reads.json.")),
    ).toBe(true);
  });

  it("a read that quarantines blocks later writes on the same adapter instance", async () => {
    const target = path.join(tempDir, "brief-reads.json");
    await fs.writeFile(target, "nope", "utf8");

    const adapter = new BriefReadRepositoryAdapter({ stateDir: tempDir });
    expect(await adapter.latest(LANE)).toBeNull();

    const result = await adapter.put(record("2026-10-27T10:00:00.000Z"));
    expect(result).toEqual({
      outcome: "refused",
      reason:
        "the brief-read store is quarantined; no write until it is repaired",
    });
    expect(await fs.readFile(target, "utf8")).toBe("nope");

    await fs.rm(target);
    const afterRemoval = await adapter.put(record("2026-10-27T10:00:00.000Z"));
    expect(afterRemoval).toEqual({
      outcome: "refused",
      reason:
        "the brief-read store is quarantined; no write until it is repaired",
    });
    await expect(fs.stat(target)).rejects.toThrow();
  });

  it("the in-memory variant replaces per lane", async () => {
    const adapter = new BriefReadRepositoryAdapter();
    await adapter.put(record("2026-10-27T10:00:00.000Z"));
    await adapter.put(record("2026-10-27T10:05:00.000Z"));
    await adapter.put(record("2026-10-27T10:06:00.000Z", { lane: OTHER_LANE }));
    expect((await adapter.latest(LANE))!.readAtIso).toBe(
      "2026-10-27T10:05:00.000Z",
    );
    expect((await adapter.latest(OTHER_LANE))!.readAtIso).toBe(
      "2026-10-27T10:06:00.000Z",
    );
  });

  it("two lanes with the same work-order id in different projects keep separate reads", async () => {
    const adapter = new BriefReadRepositoryAdapter({ stateDir: tempDir });
    const laneA = {
      kind: "work-order",
      projectId: "project-a",
      workOrderId: "wo-1",
    } as const;
    const laneB = {
      kind: "work-order",
      projectId: "project-b",
      workOrderId: "wo-1",
    } as const;

    await adapter.put(record("2026-10-27T10:00:00.000Z", { lane: laneA }));
    await adapter.put(record("2026-10-27T10:05:00.000Z", { lane: laneB }));

    expect((await adapter.latest(laneA))!.readAtIso).toBe(
      "2026-10-27T10:00:00.000Z",
    );
    expect((await adapter.latest(laneB))!.readAtIso).toBe(
      "2026-10-27T10:05:00.000Z",
    );
  });

  it("readOnly latest() and list() throw StateFileUnreadableReadOnlyError on invalid JSON, leave no quarantine copy, and preserve original bytes", async () => {
    const target = path.join(tempDir, "brief-reads.json");
    await fs.writeFile(target, "}{ broken", "utf8");

    const adapter = new BriefReadRepositoryAdapter({
      stateDir: tempDir,
      readOnly: true,
    });
    await expect(adapter.latest(LANE)).rejects.toThrow(
      StateFileUnreadableReadOnlyError,
    );
    await expect(adapter.list()).rejects.toThrow(
      StateFileUnreadableReadOnlyError,
    );

    // No quarantine copy was created and the original bytes are untouched.
    await expect(fs.readdir(path.join(tempDir, "quarantine"))).rejects.toThrow();
    expect(await fs.readFile(target, "utf8")).toBe("}{ broken");
  });

  it("readOnly latest() and list() throw StateFileUnreadableReadOnlyError on non-array JSON, malformed record, or null element, and do not set quarantined", async () => {
    const target = path.join(tempDir, "brief-reads.json");
    const unreadableBodies = [
      JSON.stringify({}),
      JSON.stringify(123),
      JSON.stringify("str"),
      // A malformed record: only the version, every other field missing.
      JSON.stringify([{ version: 1 }]),
      JSON.stringify([null]),
    ];

    for (const body of unreadableBodies) {
      await fs.writeFile(target, body, "utf8");
      const adapter = new BriefReadRepositoryAdapter({
        stateDir: tempDir,
        readOnly: true,
      });
      await expect(adapter.latest(LANE)).rejects.toThrow(
        StateFileUnreadableReadOnlyError,
      );
      await expect(adapter.list()).rejects.toThrow(
        StateFileUnreadableReadOnlyError,
      );
      // `quarantined` was not set: list() re-throws instead of raising
      // the quarantined-store error, and latest() re-throws too.
      await expect(adapter.list()).rejects.toThrow(
        StateFileUnreadableReadOnlyError,
      );
      await expect(
        fs.readdir(path.join(tempDir, "quarantine")),
      ).rejects.toThrow();
    }
  });

  it("readOnly latest() returns null and list() returns [] when the store file is missing", async () => {
    const adapter = new BriefReadRepositoryAdapter({
      stateDir: tempDir,
      readOnly: true,
    });
    expect(await adapter.latest(LANE)).toBeNull();
    expect(await adapter.list()).toEqual([]);
  });

  it("readOnly latest() and list() on a valid file return the records; readOnly latest() on an in-memory instance works", async () => {
    // A writable adapter prepares the store; the read-only one only reads it.
    const writer = new BriefReadRepositoryAdapter({ stateDir: tempDir });
    await writer.put(record("2026-10-27T10:00:00.000Z"));

    const adapter = new BriefReadRepositoryAdapter({
      stateDir: tempDir,
      readOnly: true,
    });
    expect(await adapter.latest(LANE)).toEqual(
      record("2026-10-27T10:00:00.000Z"),
    );
    expect(await adapter.list()).toEqual([
      record("2026-10-27T10:00:00.000Z"),
    ]);

    const inMemory = new BriefReadRepositoryAdapter({ readOnly: true });
    expect(await inMemory.latest(LANE)).toBeNull();
    expect(await inMemory.list()).toEqual([]);
  });

  it("readOnly put() throws ReadOnlyStateStoreError (file-backed and in-memory) and writes nothing", async () => {
    const target = path.join(tempDir, "brief-reads.json");
    const fileBacked = new BriefReadRepositoryAdapter({
      stateDir: tempDir,
      readOnly: true,
    });
    await expect(
      fileBacked.put(record("2026-10-27T10:00:00.000Z")),
    ).rejects.toThrow(ReadOnlyStateStoreError);
    await expect(fs.stat(target)).rejects.toThrow();
    await expect(
      fs.readdir(path.join(tempDir, "quarantine")),
    ).rejects.toThrow();

    const inMemory = new BriefReadRepositoryAdapter({ readOnly: true });
    await expect(
      inMemory.put(record("2026-10-27T10:00:00.000Z")),
    ).rejects.toThrow(ReadOnlyStateStoreError);
    expect(await inMemory.list()).toEqual([]);
  });

  it("writable (default) latest() quarantines unreadable file and returns null, while list() throws StateFileUnreadableError", async () => {
    const target = path.join(tempDir, "brief-reads.json");
    await fs.writeFile(target, "nope", "utf8");

    const adapter = new BriefReadRepositoryAdapter({ stateDir: tempDir });
    expect(await adapter.latest(LANE)).toBeNull();
    await expect(adapter.list()).rejects.toThrow(StateFileUnreadableError);
    // The quarantine copy exists and the original bytes are preserved.
    const quarantine = await fs.readdir(path.join(tempDir, "quarantine"));
    expect(
      quarantine.some((name) => name.startsWith("brief-reads.json.")),
    ).toBe(true);
    expect(await fs.readFile(target, "utf8")).toBe("nope");
  });
});
