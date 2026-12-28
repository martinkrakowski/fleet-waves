import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  computeRegisterWorkOrderRequestDigest,
  MAX_OWNED_PATHS,
  MAX_REPO_REL_PATH_LENGTH,
  overlapPathCode,
  type HeldWorkOrderRecord,
  type HeldWorkOrderRequestSnapshot,
} from "../../../domain/held-work-order.js";
import { STORE_FILE_MAX_BYTES } from "../file-store.js";
import {
  HELD_WORK_ORDERS_FILE,
  HeldWorkOrderRepositoryAdapter,
} from "../HeldWorkOrderRepositoryAdapter.adapter.js";

const REQUEST: HeldWorkOrderRequestSnapshot = {
  projectId: "proj-1",
  taskId: "task-1",
  laneId: "lane-1",
  repository: "acme/fleet",
  baseCommit: "1111111111111111111111111111111111111111",
  ownedPaths: ["packages/a/src"],
  policyRevision: "rev-1",
  risk: "high",
  baseBranch: "main",
  prerequisiteWorkOrderIds: [],
};

function intentRecord(
  overrides: Partial<HeldWorkOrderRecord> = {},
): HeldWorkOrderRecord {
  const workOrderId = overrides.workOrderId ?? "wo-1";
  const briefRequestRef =
    overrides.briefRequestRef === undefined
      ? "brief-req-01"
      : overrides.briefRequestRef;
  const requestDigest =
    overrides.requestDigest ??
    computeRegisterWorkOrderRequestDigest(
      workOrderId,
      REQUEST,
      briefRequestRef,
    );
  return {
    version: 1,
    stage: "intent",
    intentId: overrides.intentId ?? `hold-${requestDigest.slice(0, 24)}`,
    workOrderId,
    requestDigest,
    briefRequestRef,
    blockerKind: "open-pr",
    blockerId: "42",
    pathCode: overlapPathCode("packages/a/src"),
    heldAtIso: "2026-11-07T10:00:00.000Z",
    ...overrides,
  };
}

const NEW_PATH_CODE = overlapPathCode("packages/b/src");

let stateDir: string;

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "held-update-blocker-"));
});

afterEach(async () => {
  await fs.rm(stateDir, { recursive: true, force: true });
});

async function heldRecord(
  adapter: HeldWorkOrderRepositoryAdapter,
  stage: "held" | "intent" = "held",
) {
  const intent = intentRecord({ request: REQUEST });
  expect((await adapter.recordHoldIntent(intent)).outcome).toBe("recorded");
  if (stage === "held") {
    const done = await adapter.completeHoldIntent({
      intentId: intent.intentId,
      workOrderId: intent.workOrderId,
      requestDigest: intent.requestDigest,
    });
    expect(done.outcome).toBe("held");
  }
  const listed = await adapter.listHeldWorkOrders();
  if (listed.outcome !== "ok") throw new Error("unreadable");
  return listed.records[0]!;
}

function validInput(record: HeldWorkOrderRecord): Record<string, unknown> {
  return {
    workOrderId: record.workOrderId,
    requestDigest: record.requestDigest,
    blockerKind: "active-work-order",
    blockerId: "wo-other",
    pathCode: NEW_PATH_CODE,
  };
}

async function listOne(
  adapter: HeldWorkOrderRepositoryAdapter,
): Promise<HeldWorkOrderRecord> {
  const listed = await adapter.listHeldWorkOrders();
  if (listed.outcome !== "ok") throw new Error("unreadable");
  return listed.records[0]!;
}

describe("HeldWorkOrderRepositoryAdapter.updateHeldBlocker", () => {
  it("updates the blocker and persists across a fresh adapter", async () => {
    const adapter = new HeldWorkOrderRepositoryAdapter({ stateDir });
    const before = await heldRecord(adapter);
    const result = await adapter.updateHeldBlocker(validInput(before) as never);
    expect(result).toEqual({ outcome: "updated" });
    const after = await listOne(
      new HeldWorkOrderRepositoryAdapter({ stateDir }),
    );
    expect(after.blockerKind).toBe("active-work-order");
    expect(after.blockerId).toBe("wo-other");
    expect(after.pathCode).toBe(NEW_PATH_CODE);
  });

  it("changes only the blocker fields", async () => {
    const adapter = new HeldWorkOrderRepositoryAdapter({ stateDir });
    const before = await heldRecord(adapter);
    expect(
      await adapter.updateHeldBlocker(validInput(before) as never),
    ).toEqual({ outcome: "updated" });
    const after = await listOne(adapter);
    const { blockerKind, blockerId, pathCode, ...restBefore } = before;
    const {
      blockerKind: k2,
      blockerId: i2,
      pathCode: p2,
      ...restAfter
    } = after;
    expect(restAfter).toEqual(restBefore);
    expect(after.stage).toBe("held");
    expect(k2).not.toBe(blockerKind);
    expect(i2).not.toBe(blockerId);
    expect(p2).not.toBe(pathCode);
  });

  it("answers not-found for an unknown work order", async () => {
    const adapter = new HeldWorkOrderRepositoryAdapter({ stateDir });
    const before = await heldRecord(adapter);
    const result = await adapter.updateHeldBlocker({
      ...validInput(before),
      workOrderId: "wo-unknown",
    } as never);
    expect(result).toEqual({ outcome: "not-found" });
    expect(await listOne(adapter)).toEqual(before);
  });

  it("refuses a digest mismatch or an intent-stage record", async () => {
    const adapter = new HeldWorkOrderRepositoryAdapter({ stateDir });
    const before = await heldRecord(adapter);
    const mismatch = await adapter.updateHeldBlocker({
      ...validInput(before),
      requestDigest: "f".repeat(64),
    } as never);
    expect(mismatch).toEqual({ outcome: "refused" });
    expect(await listOne(adapter)).toEqual(before);

    const intentDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "held-update-blocker-intent-"),
    );
    try {
      const intentAdapter = new HeldWorkOrderRepositoryAdapter({
        stateDir: intentDir,
      });
      const intent = await heldRecord(intentAdapter, "intent");
      expect(intent.stage).toBe("intent");
      expect(
        await intentAdapter.updateHeldBlocker(validInput(intent) as never),
      ).toEqual({ outcome: "refused" });
      expect(await listOne(intentAdapter)).toEqual(intent);
    } finally {
      await fs.rm(intentDir, { recursive: true, force: true });
    }
  });

  it("refuses an invalid blocker and leaves the record unchanged", async () => {
    const adapter = new HeldWorkOrderRepositoryAdapter({ stateDir });
    const before = await heldRecord(adapter);
    const bad: Record<string, unknown>[] = [
      { blockerId: "" },
      { blockerId: "x".repeat(500) },
      { pathCode: "path-xyz" },
      { blockerKind: "not-a-kind" },
    ];
    for (const override of bad) {
      expect(
        await adapter.updateHeldBlocker({
          ...validInput(before),
          ...override,
        } as never),
      ).toEqual({
        outcome: "refused",
      });
      expect(await listOne(adapter)).toEqual(before);
    }
  });

  it("refuses and does not touch an unreadable store", async () => {
    const adapter = new HeldWorkOrderRepositoryAdapter({ stateDir });
    const before = await heldRecord(adapter);
    const file = path.join(stateDir, HELD_WORK_ORDERS_FILE);
    await fs.writeFile(file, "{not json");
    const bytes = await fs.readFile(file);
    expect(
      await adapter.updateHeldBlocker(validInput(before) as never),
    ).toEqual({ outcome: "refused" });
    expect((await fs.readFile(file)).equals(bytes)).toBe(true);
  });

  it("refuses hostile input", async () => {
    const adapter = new HeldWorkOrderRepositoryAdapter({ stateDir });
    const before = await heldRecord(adapter);
    const valid = validInput(before);
    const throwing = { ...valid };
    Object.defineProperty(throwing, "blockerId", {
      enumerable: true,
      get() {
        throw new Error("hostile");
      },
    });
    const missing = { ...valid };
    delete missing.blockerId;
    const hostile: unknown[] = [
      null,
      undefined,
      throwing,
      new Proxy(valid, {}),
      { ...valid, blockerId: 42 },
      { ...valid, blockerKind: 7 },
      { ...valid, workOrderId: { nested: "x" } },
      { ...valid, pathCode: ["a"] },
      missing,
      JSON.parse(
        `{"workOrderId":"${before.workOrderId}","requestDigest":"${before.requestDigest}","blockerKind":"active-work-order","blockerId":"wo-other","pathCode":"${NEW_PATH_CODE}","__proto__":{"x":1}}`,
      ),
      { ...valid, constructor: "x" },
      { ...valid, prototype: "x" },
      { ...valid, [Symbol("x")]: 1 },
    ];
    const file = path.join(stateDir, HELD_WORK_ORDERS_FILE);
    const bytes = await fs.readFile(file);
    for (const input of hostile) {
      expect(await adapter.updateHeldBlocker(input as never)).toEqual({
        outcome: "refused",
      });
      expect(await listOne(adapter)).toEqual(before);
      expect((await fs.readFile(file)).equals(bytes)).toBe(true);
    }
  });

  it('refuses an update that would leave the file past the read limit, and the store stays readable', { timeout: 60_000 }, async () => {
    const heldRow = (index: number, blockerId: string, pathCount = MAX_OWNED_PATHS, lastLength = MAX_REPO_REL_PATH_LENGTH): Record<string, unknown> => {
      const request: HeldWorkOrderRequestSnapshot = {
        ...REQUEST,
        ownedPaths: Array.from({ length: pathCount }, (_, n) =>
          `${index}-${n}-`.padEnd(n === pathCount - 1 ? lastLength : MAX_REPO_REL_PATH_LENGTH, 'a'),
        ),
      };
      const workOrderId = `wo-${index}`;
      const requestDigest = computeRegisterWorkOrderRequestDigest(workOrderId, request, 'brief-req-01');
      return {
        ...intentRecord({ workOrderId, requestDigest, request, blockerKind: 'active-work-order', blockerId }),
        stage: 'held',
        schemaVersion: 1,
      };
    };
    const size = (rows: Record<string, unknown>[]): number =>
      Buffer.byteLength(`${JSON.stringify(rows, null, 2)}\n`, 'utf8');
    // What one more row adds to a list that is not empty: its own text and `,\n`.
    const frame = Buffer.byteLength('[\n\n]\n', 'utf8');
    const added = (row: Record<string, unknown>): number => size([row]) - frame + 2;
    const target = STORE_FILE_MAX_BYTES - 100;
    const perRow = size([heldRow(0, 'a')]);
    const rows: Record<string, unknown>[] = Array.from({ length: Math.floor(target / perRow) - 3 }, (_, index) =>
      heldRow(index, 'a'),
    );
    let filled = size(rows);
    for (;;) {
      const row = heldRow(rows.length, 'a');
      if (filled + added(row) > target) break;
      rows.push(row);
      filled += added(row);
    }
    // One shorter tuner row brings the file to within a few bytes of the target; its size is linear in the last path length.
    const tunerIndex = rows.length;
    let count = MAX_OWNED_PATHS;
    while (filled + added(heldRow(tunerIndex, 'a', count, 8)) > target) count -= 1;
    const probe = filled + added(heldRow(tunerIndex, 'a', count, 8));
    const tunerLength = 8 + (target - probe);
    expect(tunerLength).toBeLessThanOrEqual(MAX_REPO_REL_PATH_LENGTH);
    rows.push(heldRow(tunerIndex, 'a', count, tunerLength));
    // Pad other rows' blocker ids so the file sits exactly 100 bytes under the cap.
    let slack = target - size(rows);
    for (let index = 1; index < rows.length - 1 && slack > 0; index += 1) {
      const add = Math.min(127, slack);
      rows[index] = heldRow(index, 'a'.repeat(1 + add));
      slack -= add;
    }
    expect(slack).toBe(0);
    expect(size(rows)).toBe(STORE_FILE_MAX_BYTES - 100);
    const file = path.join(stateDir, HELD_WORK_ORDERS_FILE);
    await fs.writeFile(file, `${JSON.stringify(rows, null, 2)}\n`, 'utf8');
    const bytes = await fs.readFile(file);

    const adapter = new HeldWorkOrderRepositoryAdapter({ stateDir });
    const before = await adapter.listHeldWorkOrders();
    expect(before.outcome === 'ok' && before.records.length).toBe(rows.length);
    const first = rows[0]!;
    const result = await adapter.updateHeldBlocker({
      workOrderId: first.workOrderId,
      requestDigest: first.requestDigest,
      blockerKind: 'active-work-order',
      blockerId: 'b'.repeat(128),
      pathCode: first.pathCode,
    } as never);
    expect(result).toEqual({ outcome: 'refused' });
    expect((await fs.readFile(file)).equals(bytes)).toBe(true);
    expect(await new HeldWorkOrderRepositoryAdapter({ stateDir }).listHeldWorkOrders()).toEqual(before);
  });
});
