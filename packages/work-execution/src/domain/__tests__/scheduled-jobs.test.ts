import { describe, expect, it } from "vitest";

import {
  EMPTY_SCHEDULED_JOBS_MEMORY,
  judgeScheduledJobs,
  readScheduledJobList,
  readScheduledJobsMemory,
  settledFindings,
  type ScheduledHostReading,
  type ScheduledJobsMemory,
  type ScheduledUnitState,
} from "../scheduled-jobs.js";

const NOW = "2026-12-22T04:00:00.000Z";
const at = (minutes: number): string => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();

const HOST = { name: "host-a", reach: "local", watch: { user: ["fleet-*"] } };
const TIMER = { host: "host-a", unit: "fleet-one.timer", expected: "on" };
const DAEMON = { host: "host-a", unit: "fleet-two.service", expected: "on" };

function listOf(jobs: readonly object[], hosts: readonly object[] = [HOST]) {
  const list = readScheduledJobList({ version: 1, about: "test", hosts, jobs });
  if (list === null) throw new Error("the test's list is invalid");
  return list;
}

const waiting: ScheduledUnitState = { active: "active", sub: "waiting", fileState: "enabled", result: "success", invocation: "" };
const off: ScheduledUnitState = { active: "inactive", sub: "dead", fileState: "disabled", result: "success", invocation: "" };
const running: ScheduledUnitState = { active: "active", sub: "running", fileState: "enabled", result: "success", invocation: "r1" };
const ended = (invocation: string, result = "success"): ScheduledUnitState => ({
  active: result === "success" ? "inactive" : "failed", sub: "dead", fileState: "static", result, invocation,
});

function reading(units: Record<string, ScheduledUnitState>, extra: Partial<ScheduledHostReading> = {}): ScheduledHostReading {
  return {
    units: new Map(Object.entries(units).map(([unit, state]) => [`user/${unit}`, state])),
    running: { user: [], system: [] },
    skipping: new Map(),
    ...extra,
  };
}

/** Judges one reading of host-a after another, minutes apart, and returns the last judgement. */
function judgeAll(list: ReturnType<typeof listOf>, steps: readonly (readonly [number, ScheduledHostReading | null])[]) {
  let memory: ScheduledJobsMemory = EMPTY_SCHEDULED_JOBS_MEMORY;
  let last: ReturnType<typeof judgeScheduledJobs> | undefined;
  for (const [minutes, value] of steps) {
    last = judgeScheduledJobs(list, new Map([["host-a", value]]), memory, at(minutes));
    memory = last.memory;
  }
  return last!;
}

const HEALTHY = { "fleet-one.timer": waiting, "fleet-one.service": ended("a"), "fleet-two.service": running };

describe("judgeScheduledJobs", () => {
  it("finds nothing when every job is as the list says", () => {
    const list = listOf([TIMER, DAEMON]);
    expect(judgeAll(list, [[0, reading(HEALTHY)], [60, reading(HEALTHY)]])).toMatchObject({ findings: [], settling: 0, jobs: 2, hostsUnread: 0 });
  });

  it("failing: counts failed runs in a row, one per run, and a good run starts again", () => {
    const list = listOf([{ ...TIMER, failLimit: 2 }]);
    const run = (id: string, result?: string) => reading({ "fleet-one.timer": waiting, "fleet-one.service": ended(id, result) });
    expect(judgeAll(list, [[0, run("a", "exit-code")], [5, run("a", "exit-code")]]).findings).toEqual([]);
    expect(judgeAll(list, [[0, run("a", "exit-code")], [5, run("b", "timeout")]]).findings).toEqual(["failing host-a/fleet-one.timer"]);
    expect(judgeAll(list, [[0, run("a", "exit-code")], [5, run("b")], [10, run("c", "exit-code")]]).findings).toEqual([]);
  });

  it("failing: a run in progress neither counts nor clears, and a service that keeps restarting counts", () => {
    const list = listOf([{ ...DAEMON, failLimit: 2 }]);
    const restarting = (invocation: string): ScheduledUnitState => ({ ...running, active: "activating", sub: "auto-restart", result: "exit-code", invocation });
    const starting: ScheduledUnitState = { ...running, active: "activating", sub: "start", invocation: "b" };
    const steps = [restarting("a"), starting, restarting("b")].map((state, i) => [i, reading({ "fleet-two.service": state })] as const);
    expect(judgeAll(list, steps).findings).toEqual(["failing host-a/fleet-two.service"]);
  });

  it("only-skipping: from the limit on, not before, and one working run ends it", () => {
    const list = listOf([{ ...TIMER, skipText: "skipped", skipLimitMinutes: 60 }]);
    const id = "host-a/fleet-one.timer";
    const skip = (value: boolean) => reading(HEALTHY, { skipping: new Map([[id, value]]) });
    expect(judgeAll(list, [[0, skip(true)], [59, skip(true)]]).findings).toEqual([]);
    expect(judgeAll(list, [[0, skip(true)], [60, skip(true)]]).findings).toEqual([`only-skipping ${id}`]);
    expect(judgeAll(list, [[0, skip(true)], [30, skip(false)], [60, skip(true)]]).findings).toEqual([]);
    // No output to look at is no evidence of work.
    expect(judgeAll(list, [[0, skip(true)], [60, reading(HEALTHY)]]).findings).toEqual([`only-skipping ${id}`]);
  });

  it.each([
    ["listed-on-but-off", { ...TIMER, expected: "on" }, off],
    ["listed-on-but-off", { ...TIMER, expected: "on" }, undefined],
    ["listed-off-but-on", { ...TIMER, expected: "off" }, waiting],
    ["stopped-but-enabled", { ...TIMER, expected: "off" }, { ...off, fileState: "enabled" }],
  ] as const)("%s: a finding once it lasted 15 minutes", (code, job, state) => {
    const now = reading(state === undefined ? {} : { "fleet-one.timer": state });
    const list = listOf([job]);
    expect(judgeAll(list, [[0, now], [14, now]])).toMatchObject({ findings: [], settling: 1 });
    expect(judgeAll(list, [[0, now], [15, now]])).toMatchObject({ findings: [`${code} host-a/fleet-one.timer`], settling: 0 });
  });

  it("says nothing about a job that is off and disabled as listed, nor about one that may be either", () => {
    const failed = { "fleet-one.timer": off, "fleet-one.service": ended("a", "exit-code") };
    for (const expected of ["off", "any"]) {
      const list = listOf([{ ...TIMER, expected, failLimit: 1 }]);
      expect(judgeAll(list, [[0, reading(failed)], [60, reading(failed)]])).toMatchObject({ findings: [], settling: 0 });
    }
  });

  it("not-listed: a running unit that matches the host's patterns; its timer's service, wildcards and ignored units are known", () => {
    const units = ["fleet-one.timer", "fleet-one.service", "fleet-dep-7.service", "fleet-old.service", "fleet-new.timer", "other.service"];
    const list = listOf([TIMER, { host: "host-a", unit: "fleet-dep-*.service", expected: "any" }], [{ ...HOST, ignore: ["fleet-old.service"] }]);
    const now = reading(HEALTHY, { running: { user: units, system: [] } });
    expect(judgeAll(list, [[0, now], [15, now]]).findings).toEqual(["not-listed host-a/fleet-new.timer"]);
  });

  it("not-listed: an ignore pattern hides a unit of its own case only", () => {
    const list = listOf([TIMER], [{ ...HOST, watch: { user: ["*"] }, ignore: ["backup*"] }]);
    const now = reading(HEALTHY, { running: { user: ["backup.service", "Backup.service"], system: [] } });
    expect(judgeAll(list, [[0, now], [15, now]]).findings).toEqual(["not-listed host-a/Backup.service"]);
  });

  it("dependency-off: names both jobs, and only while the dependent is on", () => {
    const list = listOf([{ ...TIMER, dependsOn: ["host-a/fleet-two.service"] }, { ...DAEMON, expected: "any" }]);
    const now = reading({ ...HEALTHY, "fleet-two.service": off });
    expect(judgeAll(list, [[0, now], [15, now]]).findings).toEqual(["dependency-off host-a/fleet-one.timer host-a/fleet-two.service"]);
    const bothOff = reading({ "fleet-one.timer": off, "fleet-two.service": off });
    const offList = listOf([{ ...TIMER, expected: "off", dependsOn: ["host-a/fleet-two.service"] }, { ...DAEMON, expected: "any" }]);
    expect(judgeAll(offList, [[0, bothOff], [15, bothOff]]).findings).toEqual([]);
  });

  it("keeps what it knew about a host that cannot be read, and counts a listed-only host apart", () => {
    const list = listOf([TIMER, { host: "host-b", unit: "fleet-one.timer", expected: "off" }], [HOST, { name: "host-b", reach: null }]);
    const now = reading({ "fleet-one.timer": off });
    const last = judgeAll(list, [[0, now], [15, now], [20, null]]);
    expect(last).toMatchObject({ findings: ["listed-on-but-off host-a/fleet-one.timer"], hostsUnread: 1, hostsNotChecked: ["host-b"] });
  });

  it("forgets a finding that went away, so that its return is new", () => {
    const list = listOf([TIMER]);
    const bad = reading({ "fleet-one.timer": off });
    expect(judgeAll(list, [[0, bad], [15, bad], [20, reading(HEALTHY)], [25, bad]])).toMatchObject({ findings: [], settling: 1 });
  });
});

describe("readScheduledJobList", () => {
  const doc = (change: (d: { version: unknown; hosts: Record<string, unknown>[]; jobs: Record<string, unknown>[] }) => void): unknown => {
    const value = { version: 1 as unknown, hosts: [{ ...HOST }] as Record<string, unknown>[], jobs: [{ ...TIMER }, { ...DAEMON }] as Record<string, unknown>[] };
    change(value);
    return value;
  };

  it("fills in the defaults", () => {
    expect(readScheduledJobList(doc(() => {}))!.jobs[0]).toEqual({
      id: "host-a/fleet-one.timer", host: "host-a", scope: "user", unit: "fleet-one.timer", service: "fleet-one.service",
      expected: "on", dependsOn: [], failLimit: 3, skip: null,
    });
  });

  it.each<[string, Parameters<typeof doc>[0]]>([
    ["another version", (d) => { d.version = 2; }],
    ["an unknown field", (d) => { d.jobs[0]!.failLimits = 1; }],
    ["a repeated job", (d) => { d.jobs.push({ ...TIMER }); }],
    ["an unknown host", (d) => { d.jobs[0]!.host = "host-z"; }],
    ["a dependency that is not listed", (d) => { d.jobs[0]!.dependsOn = ["host-a/none.timer"]; }],
    ["a name that is no unit", (d) => { d.jobs[0]!.unit = "--all"; }],
    ["a wildcard that must be on", (d) => { d.jobs[0]!.unit = "fleet-*.timer"; }],
    ["a skip text without a limit", (d) => { d.jobs[0]!.skipText = "skipped"; }],
    ["a relative skip log", (d) => { Object.assign(d.jobs[0]!, { skipText: "s", skipLimitMinutes: 5, skipLog: "x.log" }); }],
    ["an ssh option as destination", (d) => { d.hosts[0]!.reach = "-oProxyCommand=x"; }],
    ["no jobs", (d) => { d.jobs = []; }],
  ])("refuses the whole list for %s", (_name, change) => {
    expect(readScheduledJobList(doc(change))).toBeNull();
  });
});

describe("the memory", () => {
  it("round-trips, and a damaged one is refused", () => {
    const { memory } = judgeAll(listOf([TIMER]), [[0, reading({ "fleet-one.timer": off })]]);
    const stored = JSON.parse(JSON.stringify({ version: 1, ...memory })) as Record<string, unknown>;
    expect(readScheduledJobsMemory(stored)).toEqual(memory);
    expect(readScheduledJobsMemory({ ...stored, version: 2 })).toBeNull();
    expect(readScheduledJobsMemory({ ...stored, findings: { "x y": { sinceIso: "soon", raised: false } } })).toBeNull();
    expect(readScheduledJobsMemory({ ...stored, jobs: { a: { invocation: "", failures: -1, skipSinceIso: null } } })).toBeNull();
    expect(settledFindings(memory, at(15))).toEqual(["listed-on-but-off host-a/fleet-one.timer"]);
  });
});
