/**
 * Unit tests for the project probe and retire helpers (WEBPROJ-1).
 *
 * A fake sender stands in for the write proxy: every test asserts the exact
 * operation, params, payload and timeout, that a local refusal sends nothing,
 * and that an answer the helper cannot read is malformed and leaves whether
 * the write happened unknown.
 */

import { describe, expect, it, vi } from "vitest";
import type { ProxySender } from "./board-actions";
import {
  probeConfirmBody,
  probeProjectViaProxy,
  retireConfirmBody,
  retireProjectViaProxy,
} from "./project-actions";

const ok = (body: unknown): ReturnType<ProxySender> =>
  Promise.resolve({ ok: true, status: 200, body });
const failed = (status: number | null, error: string, body?: unknown): ReturnType<ProxySender> =>
  Promise.resolve({ ok: false, status, error, body });
const envelope = (result: unknown, code = "OK") => ({ operationId: "op", code, result });

const probeResult = (overrides: Record<string, unknown> = {}) => ({
  outcome: "probed",
  projectId: "project-1",
  recorded: true,
  report: { checks: [{ name: "clone", result: "pass" }] },
  ...overrides,
});
const probeEnvelope = (checks: readonly unknown[], recorded = true) =>
  envelope(probeResult({ recorded, report: { checks } }));

const retireResult = (overrides: Record<string, unknown> = {}) => ({
  outcome: "retired",
  profile: { projectId: "project-1", revision: 4 },
  ...overrides,
});
const retireEnvelope = (revision: number) =>
  envelope(retireResult({ profile: { projectId: "project-1", revision } }));

describe("project confirm bodies", () => {
  it("describes the probe's read-only checks and receipt refusal for the named project", () => {
    const body = probeConfirmBody("project-1");
    const other = probeConfirmBody("project-2");
    expect(body.route).toBe("live: POST /v1/projects/:id/probe (operate scope, via web proxy)");
    expect(body.does).toContain("project-1");
    expect(body.does).toContain("read-only checks");
    expect(body.does).toContain("receipt");
    expect(body.does).toContain("profile changes");
    expect(body.doesNot).toContain("changes no file");
    expect(other.does).toContain("project-2");
    expect(other.does).not.toBe(body.does);
  });

  it("describes the retire refusal of new work and what it does not do", () => {
    const body = retireConfirmBody("project-1");
    const other = retireConfirmBody("project-2");
    expect(body.route).toBe("live: POST /v1/projects/:id/retire (operate scope, via web proxy)");
    expect(body.does).toContain("project-1");
    expect(body.does).toContain("new work orders");
    expect(body.does).toContain("refused");
    expect(body.doesNot).toContain("deletes nothing");
    expect(body.doesNot).toContain("stops no running work");
    expect(body.doesNot).toContain("no command brings a retired project back");
    expect(other.does).toContain("project-2");
    expect(other.does).not.toBe(body.does);
  });
});

describe("project actions happy paths", () => {
  it("sends the probe with an empty payload and a 120 second timeout", async () => {
    const sendProxy = vi.fn<ProxySender>(() => ok(probeEnvelope([{ result: "pass" }])));
    expect(await probeProjectViaProxy("project-1", { sendProxy })).toEqual({
      ok: true,
      outcome: "probed",
      recorded: true,
      worst: "pass",
    });
    expect(sendProxy.mock.calls[0]?.[0]).toEqual({
      operationId: "probeProject",
      params: { projectId: "project-1" },
      payload: {},
      timeoutMs: 120_000,
    });

    const custom = vi.fn<ProxySender>(() => ok(probeEnvelope([{ result: "pass" }])));
    await probeProjectViaProxy("project-1", { sendProxy: custom, timeoutMs: 5000 });
    expect(custom.mock.calls[0]?.[0].timeoutMs).toBe(5000);
  });

  it("sends retire with only the expected revision", async () => {
    const sendProxy = vi.fn<ProxySender>(() => ok(retireEnvelope(4)));
    expect(await retireProjectViaProxy("project-1", 3, { sendProxy })).toEqual({
      ok: true,
      outcome: "retired",
      revision: 4,
    });
    expect(sendProxy.mock.calls[0]?.[0]).toEqual({
      operationId: "retireProject",
      params: { projectId: "project-1" },
      payload: { expectedRevision: 3 },
      timeoutMs: undefined,
    });

    await retireProjectViaProxy("project-1", 0, { sendProxy });
    expect(sendProxy.mock.calls[1]?.[0].payload).toEqual({ expectedRevision: 0 });
  });

  it("reports the worst check and whether the receipt was recorded", async () => {
    const cases = [
      {
        checks: [{ result: "pass" }, { result: "pass" }],
        recorded: true,
        worst: "pass",
      },
      {
        checks: [{ result: "pass" }, { result: "unknown" }],
        recorded: false,
        worst: "unknown",
      },
      {
        checks: [{ result: "unknown" }, { result: "fail" }, { result: "pass" }],
        recorded: true,
        worst: "fail",
      },
      {
        checks: Array.from({ length: 1000 }, () => ({ result: "pass" })),
        recorded: true,
        worst: "pass",
      },
    ];
    for (const row of cases) {
      const sendProxy: ProxySender = () => ok(probeEnvelope(row.checks, row.recorded));
      expect(await probeProjectViaProxy("project-1", { sendProxy })).toEqual({
        ok: true,
        outcome: "probed",
        recorded: row.recorded,
        worst: row.worst,
      });
    }
  });

  it("a probe with no checks is unknown, never a pass", async () => {
    const empty: ProxySender = () => ok(probeEnvelope([], true));
    expect(await probeProjectViaProxy("project-1", { sendProxy: empty })).toEqual({
      ok: true,
      outcome: "probed",
      recorded: true,
      worst: "unknown",
    });
    const onePass: ProxySender = () => ok(probeEnvelope([{ result: "pass" }], false));
    expect(await probeProjectViaProxy("project-1", { sendProxy: onePass })).toEqual({
      ok: true,
      outcome: "probed",
      recorded: false,
      worst: "pass",
    });
  });
});

describe("project actions refusals", () => {
  it("refuses a bad id or revision without sending anything", async () => {
    const sendProxy = vi.fn<ProxySender>();
    for (const projectId of ["", "..", "a/b", "a\\b", "   ", null, 123]) {
      expect(
        await probeProjectViaProxy(projectId as unknown as string, { sendProxy }),
      ).toEqual({
        ok: false,
        code: "refused",
        reason: "project id must be a safe path parameter",
        happened: "no",
      });
      expect(
        await retireProjectViaProxy(projectId as unknown as string, 1, { sendProxy }),
      ).toEqual({
        ok: false,
        code: "refused",
        reason: "project id must be a safe path parameter",
        happened: "no",
      });
    }
    for (const revision of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "3", null]) {
      expect(
        await retireProjectViaProxy("project-1", revision as unknown as number, { sendProxy }),
      ).toEqual({
        ok: false,
        code: "refused",
        reason: "the expected revision must be a non-negative integer",
        happened: "no",
      });
    }
    expect(sendProxy).not.toHaveBeenCalled();
  });

  it("sends a project id that needs URL encoding to the proxy", async () => {
    const sendProxy = vi.fn<ProxySender>(() => ok(probeEnvelope([{ result: "pass" }])));
    await probeProjectViaProxy("my project", { sendProxy });
    await retireProjectViaProxy("my project", 1, { sendProxy });
    expect(sendProxy.mock.calls.map(([request]) => request.params)).toEqual([
      { projectId: "my project" },
      { projectId: "my project" },
    ]);
  });

  it("a stale revision is refused with the reason of the API", async () => {
    const sendProxy: ProxySender = () =>
      failed(
        422,
        "refused",
        envelope({ reason: "the project profile is at revision 4" }, "REFUSED"),
      );
    expect(await retireProjectViaProxy("project-1", 3, { sendProxy })).toEqual({
      ok: false,
      code: "refused",
      reason: "the project profile is at revision 4",
      happened: "no",
    });
  });

  it("a busy probe is busy, not malformed or rate-limited", async () => {
    const rows = [
      [409, "a probe of project-1 is already running"],
      [429, "probe capacity is busy; retry shortly"],
    ] as const;
    for (const [status, reason] of rows) {
      const sendProxy: ProxySender = () =>
        failed(status, "the write proxy answered " + status, envelope({ reason }, "BUSY"));
      expect(await probeProjectViaProxy("project-1", { sendProxy })).toEqual({
        ok: false,
        code: "busy",
        reason,
        happened: "no",
      });
    }
  });
});

describe("project actions uncertainty", () => {
  it("a timed-out retire leaves the result unknown", async () => {
    const errors = ["This operation was aborted", "the request timed out"];
    for (const error of errors) {
      const sendProxy: ProxySender = () => failed(null, error);
      expect(await retireProjectViaProxy("project-1", 3, { sendProxy })).toEqual({
        ok: false,
        code: "timeout",
        reason: error,
        happened: "unknown",
      });
    }
  });

  it("a sender that throws leaves the result unknown", async () => {
    const abort: ProxySender = () =>
      Promise.reject(Object.assign(new Error("x"), { name: "AbortError" }));
    expect(await retireProjectViaProxy("project-1", 3, { sendProxy: abort })).toEqual({
      ok: false,
      code: "timeout",
      reason: "the request timed out",
      happened: "unknown",
    });
    const network: ProxySender = () => Promise.reject(new Error("socket closed"));
    expect(await probeProjectViaProxy("project-1", { sendProxy: network })).toEqual({
      ok: false,
      code: "network",
      reason: "the request failed",
      happened: "unknown",
    });
  });

  const probeUnreadableBodies: readonly (readonly [string, unknown])[] = [
    ["unparsed body", null],
    ["missing code", { operationId: "op", result: probeResult() }],
    ["null code", { code: null, result: probeResult() }],
    ["wrong code type", { code: 200, result: probeResult() }],
    ["unexpected code", { code: "REFUSED", result: probeResult() }],
    ["missing result", { code: "OK" }],
    ["null result", { code: "OK", result: null }],
    ["wrong result type", { code: "OK", result: "probed" }],
    ["missing project id", envelope(probeResult({ projectId: undefined }))],
    ["null project id", envelope(probeResult({ projectId: null }))],
    ["wrong project id type", envelope(probeResult({ projectId: 1 }))],
    ["project id of another project", envelope(probeResult({ projectId: "project-2" }))],
    ["missing outcome", envelope({ projectId: "project-1", recorded: true, report: { checks: [] } })],
    ["null outcome", envelope(probeResult({ outcome: null }))],
    ["wrong outcome", envelope(probeResult({ outcome: "retired" }))],
    ["missing recorded", envelope({ projectId: "project-1", outcome: "probed", report: { checks: [] } })],
    ["null recorded", envelope(probeResult({ recorded: null }))],
    ["wrong recorded type", envelope(probeResult({ recorded: "true" }))],
    ["missing report", envelope({ projectId: "project-1", outcome: "probed", recorded: true })],
    ["null report", envelope(probeResult({ report: null }))],
    ["wrong report type", envelope(probeResult({ report: [] }))],
    ["missing checks", envelope(probeResult({ report: {} }))],
    ["null checks", envelope(probeResult({ report: { checks: null } }))],
    ["wrong checks type", envelope(probeResult({ report: { checks: "pass" } }))],
    [
      "array-like checks",
      envelope(probeResult({ report: { checks: { length: 1, 0: { result: "pass" } } } })),
    ],
    ["null check entry", envelope(probeResult({ report: { checks: [null] } }))],
    ["missing check result", envelope(probeResult({ report: { checks: [{}] } }))],
    ["null check result", envelope(probeResult({ report: { checks: [{ result: null }] } }))],
    ["wrong check result type", envelope(probeResult({ report: { checks: [{ result: 1 }] } }))],
    [
      "unrecognised check result",
      envelope(probeResult({ report: { checks: [{ result: "skipped" }] } })),
    ],
    [
      "over 1000 checks",
      envelope(
        probeResult({
          report: {
            checks: Array.from({ length: 1001 }, (_, index) => ({
              name: "check-" + index,
              result: "pass",
            })),
          },
        }),
      ),
    ],
  ];

  const retireUnreadableBodies: readonly (readonly [string, unknown])[] = [
    ["retire unparsed body", null],
    ["retire missing code", { operationId: "op", result: retireResult() }],
    ["retire null code", { code: null, result: retireResult() }],
    ["retire wrong code type", { code: 200, result: retireResult() }],
    ["retire unexpected code", { code: "REFUSED", result: retireResult() }],
    ["retire missing result", { code: "OK" }],
    ["retire null result", { code: "OK", result: null }],
    ["retire wrong result type", { code: "OK", result: [] }],
    ["retire missing outcome", envelope({ profile: { projectId: "project-1", revision: 4 } })],
    ["retire null outcome", envelope(retireResult({ outcome: null }))],
    ["retire wrong outcome", envelope(retireResult({ outcome: "probed" }))],
    ["retire missing profile", envelope({ outcome: "retired" })],
    ["retire null profile", envelope(retireResult({ profile: null }))],
    ["retire wrong profile type", envelope(retireResult({ profile: "profile" }))],
    [
      "retire missing project id",
      envelope(retireResult({ profile: { revision: 4 } })),
    ],
    ["retire null project id", envelope(retireResult({ profile: { projectId: null, revision: 4 } }))],
    [
      "retire wrong project id type",
      envelope(retireResult({ profile: { projectId: 1, revision: 4 } })),
    ],
    [
      "retire project id of another project",
      envelope(retireResult({ profile: { projectId: "project-2", revision: 4 } })),
    ],
    ["retire missing revision", envelope(retireResult({ profile: { projectId: "project-1" } }))],
    [
      "retire null revision",
      envelope(retireResult({ profile: { projectId: "project-1", revision: null } })),
    ],
    [
      "retire wrong revision type",
      envelope(retireResult({ profile: { projectId: "project-1", revision: "4" } })),
    ],
    [
      "retire negative revision",
      envelope(retireResult({ profile: { projectId: "project-1", revision: -1 } })),
    ],
    [
      "retire fraction revision",
      envelope(retireResult({ profile: { projectId: "project-1", revision: 1.5 } })),
    ],
    [
      "retire infinity revision",
      envelope(
        retireResult({ profile: { projectId: "project-1", revision: Number.POSITIVE_INFINITY } }),
      ),
    ],
  ];

  it("an unreadable answer is malformed and leaves the result unknown", async () => {
    for (const [name, body] of probeUnreadableBodies) {
      const sendProxy = vi.fn<ProxySender>(() => ok(body));
      const outcome = await probeProjectViaProxy("project-1", { sendProxy });
      expect(outcome, name).toEqual({
        ok: false,
        code: "malformed",
        reason: expect.any(String),
        happened: "unknown",
      });
      expect(sendProxy, name).toHaveBeenCalledTimes(1);
    }
    for (const [name, body] of retireUnreadableBodies) {
      const sendProxy = vi.fn<ProxySender>(() => ok(body));
      const outcome = await retireProjectViaProxy("project-1", 3, { sendProxy });
      expect(outcome, name).toEqual({
        ok: false,
        code: "malformed",
        reason: expect.any(String),
        happened: "unknown",
      });
      expect(sendProxy, name).toHaveBeenCalledTimes(1);
    }
  });

  it("ignores unknown and reserved keys of the answer", async () => {
    const reserved = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":"ignored","prototype":"ignored"}',
    ) as Record<string, unknown>;
    const check = { ...reserved, name: "clone", result: "unknown", extra: "check-extra" };
    const probeBody = {
      ...reserved,
      operationId: "op",
      code: "OK",
      extra: "envelope-extra",
      result: {
        ...reserved,
        outcome: "probed",
        projectId: "project-1",
        recorded: false,
        extra: "result-extra",
        report: { ...reserved, checks: [check], extra: "report-extra" },
      },
    };
    const probeSender: ProxySender = () => ok(probeBody);
    expect(await probeProjectViaProxy("project-1", { sendProxy: probeSender })).toEqual({
      ok: true,
      outcome: "probed",
      recorded: false,
      worst: "unknown",
    });

    const retireBody = {
      ...reserved,
      operationId: "op",
      code: "OK",
      extra: "envelope-extra",
      result: {
        ...reserved,
        outcome: "retired",
        extra: "result-extra",
        profile: { ...reserved, projectId: "project-1", revision: 7, extra: "profile-extra" },
      },
    };
    const retireSender: ProxySender = () => ok(retireBody);
    expect(await retireProjectViaProxy("project-1", 3, { sendProxy: retireSender })).toEqual({
      ok: true,
      outcome: "retired",
      revision: 7,
    });
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});
