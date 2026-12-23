/**
 * Pure rules of INV23: the scheduled jobs of the fleet's hosts against one operator-kept list.
 * `readScheduledJobList` turns the parsed list file into a typed list or refuses it whole, so a misspelt key can
 * never switch a rule off. `judgeScheduledJobs` compares the list with one reading of each host and with what
 * earlier readings remembered. No I/O, no clock read, never an exception on a value of the declared types.
 *
 * What a reading remembers (`ScheduledJobsMemory`): failed runs in a row, since when a job only skips, and since
 * when each finding holds. It is kept here and not read from the hosts' logs, because a busy host's log holds only
 * hours. A run is therefore counted when a reading sees it: runs that start and end between two readings are missed.
 */

export const SCHEDULED_JOB_FINDING_CODES = [
  "failing",
  "only-skipping",
  "listed-on-but-off",
  "listed-off-but-on",
  "stopped-but-enabled",
  "not-listed",
  "dependency-off",
] as const;
export type ScheduledJobFindingCode = (typeof SCHEDULED_JOB_FINDING_CODES)[number];

export type ScheduledJobScope = "user" | "system";
export const SCHEDULED_JOB_SCOPES: readonly ScheduledJobScope[] = ["user", "system"];

export interface ScheduledJobHost {
  readonly name: string;
  /** `local`, an ssh destination, or null for a host whose jobs are listed but cannot be read from here. */
  readonly reach: string | null;
  /** Name patterns (`*` only) of the units that must be listed when they run. */
  readonly watch: Readonly<Record<ScheduledJobScope, readonly string[]>>;
  readonly ignore: readonly string[];
}

export interface ScheduledJob {
  /** `<host>/<unit>`. */
  readonly id: string;
  readonly host: string;
  readonly scope: ScheduledJobScope;
  /** The timer, or the service of a job that runs all the time. A `*` name only marks units as known. */
  readonly unit: string;
  /** The service whose runs are judged: the one a timer starts, or the unit itself. */
  readonly service: string;
  readonly expected: "on" | "off" | "any";
  readonly dependsOn: readonly string[];
  /** Failed runs in a row that make a finding. */
  readonly failLimit: number;
  readonly skip: { readonly text: string; readonly limitMinutes: number; readonly log: string | null } | null;
}

export interface ScheduledJobList {
  readonly hosts: readonly ScheduledJobHost[];
  readonly jobs: readonly ScheduledJob[];
}

export interface ScheduledUnitState {
  readonly active: string;
  readonly sub: string;
  readonly fileState: string;
  readonly result: string;
  /** Identifies one run of a service; empty when it never ran. */
  readonly invocation: string;
}

export interface ScheduledHostReading {
  /** Keyed `<scope>/<unit>`; a unit the host does not know is absent. */
  readonly units: ReadonlyMap<string, ScheduledUnitState>;
  /** Every running service and timer, by scope. */
  readonly running: Readonly<Record<ScheduledJobScope, readonly string[]>>;
  /** By job id: the newest output has the job's skip text; a job whose output could not be found is absent. */
  readonly skipping: ReadonlyMap<string, boolean>;
}

export interface ScheduledJobsMemory {
  readonly jobs: Readonly<Record<string, { readonly invocation: string; readonly failures: number; readonly skipSinceIso: string | null }>>;
  readonly findings: Readonly<Record<string, { readonly sinceIso: string; readonly raised: boolean }>>;
}

export const EMPTY_SCHEDULED_JOBS_MEMORY: ScheduledJobsMemory = Object.freeze({ jobs: Object.freeze({}), findings: Object.freeze({}) });

export interface ScheduledJobsJudgement {
  readonly memory: ScheduledJobsMemory;
  /** Settled findings, each `<code> <host>/<unit>`, with ` <dependency>` after it for `dependency-off`. */
  readonly findings: readonly string[];
  /** Findings seen for less than the settling time: a release stops and starts units for some minutes. */
  readonly settling: number;
  readonly jobs: number;
  readonly hostsUnread: number;
  /** The listed hosts that cannot be read from here (`reach: null`): the list says so, and nobody checks them. */
  readonly hostsNotChecked: readonly string[];
}

/** A finding about a unit's on/off state counts after this long; `failing` and `only-skipping` have their own limits. */
export const SCHEDULED_JOB_SETTLE_MINUTES = 15;
export const SCHEDULED_JOBS_MAX = 256;

const SETTLED_AT_ONCE: readonly string[] = ["failing", "only-skipping"] satisfies readonly ScheduledJobFindingCode[];

const HOST_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const SSH_DESTINATION = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;
const UNIT = /^[A-Za-z0-9*][A-Za-z0-9:_.@*-]{0,99}\.(?:service|timer)$/;
const PATTERN = /^[A-Za-z0-9*][A-Za-z0-9:_.@*-]{0,99}$/;
const LOG_PATH = /^\/[A-Za-z0-9_@%+=:,./-]{1,255}$/;
const LIST_KEYS = ["version", "about", "hosts", "jobs"];
const HOST_KEYS = ["name", "reach", "watch", "ignore", "note"];
const JOB_KEYS = [
  "host", "scope", "unit", "runs", "expected", "dependsOn", "failLimit", "skipText", "skipLimitMinutes", "skipLog",
  // For the people who read the list; the check does not use them.
  "does", "needs", "mayTurnOn", "healthy", "onlySkipping", "purposeKnown", "note",
];

type Rec = Readonly<Record<string, unknown>>;

function closedRecord(value: unknown, keys: readonly string[]): Rec | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return Object.keys(value).every((key) => keys.includes(key)) ? (value as Rec) : null;
}

function strings(value: unknown, pattern: RegExp, max: number): readonly string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) return null;
  return value.every((entry) => typeof entry === "string" && pattern.test(entry)) ? (value as string[]) : null;
}

function wholeNumber(value: unknown, fallback: number | null, max: number): number | null {
  if (value === undefined) return fallback;
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max ? value : null;
}

function readHost(raw: unknown): ScheduledJobHost | null {
  const rec = closedRecord(raw, HOST_KEYS);
  const watchRec = rec === null ? null : closedRecord(rec.watch ?? {}, SCHEDULED_JOB_SCOPES);
  if (rec === null || watchRec === null) return null;
  const { name, reach } = rec;
  const user = strings(watchRec.user, PATTERN, 32);
  const system = strings(watchRec.system, PATTERN, 32);
  const ignore = strings(rec.ignore, PATTERN, 64);
  if (typeof name !== "string" || !HOST_NAME.test(name) || user === null || system === null || ignore === null) return null;
  if (reach !== null && (typeof reach !== "string" || !SSH_DESTINATION.test(reach))) return null;
  return { name, reach, watch: { user, system }, ignore };
}

function readSkip(rec: Rec): ScheduledJob["skip"] | undefined {
  const { skipText: text, skipLog: log } = rec;
  const limitMinutes = wholeNumber(rec.skipLimitMinutes, null, 525_600);
  if (text === undefined && log === undefined && rec.skipLimitMinutes === undefined) return null;
  if (typeof text !== "string" || text.trim() === "" || text.length > 200 || limitMinutes === null) return undefined;
  if (log !== undefined && (typeof log !== "string" || !LOG_PATH.test(log) || log.split("/").includes(".."))) return undefined;
  return { text, limitMinutes, log: log === undefined ? null : (log as string) };
}

function readJob(raw: unknown): ScheduledJob | null {
  const rec = closedRecord(raw, JOB_KEYS);
  if (rec === null) return null;
  const { host, scope = "user", unit, expected } = rec;
  if (typeof host !== "string" || typeof unit !== "string" || !UNIT.test(unit)) return null;
  if ((scope !== "user" && scope !== "system") || (expected !== "on" && expected !== "off" && expected !== "any")) return null;
  if (unit.includes("*") && expected !== "any") return null;
  const service = rec.runs ?? unit.replace(/\.timer$/, ".service");
  if (typeof service !== "string" || !UNIT.test(service) || !service.endsWith(".service")) return null;
  const dependsOn = strings(rec.dependsOn, /^[a-z0-9-]+\/[^\s/]+$/, 16);
  const failLimit = wholeNumber(rec.failLimit, 3, 100);
  const skip = readSkip(rec);
  if (dependsOn === null || failLimit === null || skip === undefined) return null;
  return { id: `${host}/${unit}`, host, scope, unit, service, expected, dependsOn, failLimit, skip };
}

/** The typed list, or null when any part of it is malformed, repeated or names an unlisted host or dependency. */
export function readScheduledJobList(raw: unknown): ScheduledJobList | null {
  const rec = closedRecord(raw, LIST_KEYS);
  if (rec === null || rec.version !== 1 || !Array.isArray(rec.hosts) || !Array.isArray(rec.jobs)) return null;
  if (rec.hosts.length === 0 || rec.hosts.length > 16 || rec.jobs.length === 0 || rec.jobs.length > SCHEDULED_JOBS_MAX) return null;
  const hosts = rec.hosts.map(readHost);
  const jobs = rec.jobs.map(readJob);
  const names = new Set(hosts.map((host) => host?.name));
  const ids = new Set(jobs.map((job) => job?.id));
  if (hosts.includes(null) || jobs.includes(null) || names.size !== hosts.length || ids.size !== jobs.length) return null;
  const list = { hosts: hosts as ScheduledJobHost[], jobs: jobs as ScheduledJob[] };
  return list.jobs.every((job) => names.has(job.host) && job.dependsOn.every((id) => ids.has(id))) ? list : null;
}

function matches(pattern: string, unit: string): boolean {
  if (!pattern.includes("*")) return pattern === unit;
  const source = pattern.split("*").map((part) => part.replaceAll(".", String.raw`\.`)).join(".*");
  return new RegExp(`^${source}$`).test(unit);
}

const ON_STATES: ReadonlySet<string> = new Set(["active", "activating", "reloading", "deactivating"]);
const isOn = (state: ScheduledUnitState | undefined): boolean => state !== undefined && ON_STATES.has(state.active);

const NEW_JOB: ScheduledJobsMemory["jobs"][string] = { invocation: "", failures: 0, skipSinceIso: null };

/** True when the service's `result` is the outcome of a finished run, not the blank slate of one in progress. */
function hasEnded(state: ScheduledUnitState): boolean {
  return state.active === "inactive" || state.active === "failed" || state.sub === "auto-restart" || state.sub === "exited";
}

function failuresInARow(state: ScheduledUnitState | undefined, { invocation, failures }: ScheduledJobsMemory["jobs"][string]): { invocation: string; failures: number } {
  if (state === undefined || state.invocation === "") return { invocation, failures };
  if (state.active === "active" && state.sub === "running") return { invocation: state.invocation, failures: 0 };
  if (!hasEnded(state) || state.invocation === invocation) return { invocation, failures };
  return { invocation: state.invocation, failures: state.result === "success" ? 0 : failures + 1 };
}

function onOffFinding(job: ScheduledJob, state: ScheduledUnitState | undefined): ScheduledJobFindingCode | null {
  if (job.expected === "on") return isOn(state) ? null : "listed-on-but-off";
  if (job.expected === "any") return null;
  if (isOn(state)) return "listed-off-but-on";
  return state?.fileState === "enabled" || state?.fileState === "enabled-runtime" ? "stopped-but-enabled" : null;
}

function notListed(host: ScheduledJobHost, reading: ScheduledHostReading, jobs: readonly ScheduledJob[]): readonly string[] {
  return SCHEDULED_JOB_SCOPES.flatMap((scope) => {
    const known = [...jobs.filter((job) => job.scope === scope).flatMap((job) => [job.unit, job.service]), ...host.ignore];
    return reading.running[scope].filter(
      (unit) => host.watch[scope].some((pattern) => matches(pattern, unit)) && !known.some((pattern) => matches(pattern, unit)),
    );
  });
}

/** The remembered findings that count at `nowIso`, sorted. */
export function settledFindings(memory: ScheduledJobsMemory, nowIso: string): readonly string[] {
  const settledBefore = Date.parse(nowIso) - SCHEDULED_JOB_SETTLE_MINUTES * 60_000;
  return Object.entries(memory.findings)
    .filter(([key, entry]) => SETTLED_AT_ONCE.includes(key.split(" ")[0]!) || Date.parse(entry.sinceIso) <= settledBefore)
    .map(([key]) => key)
    .sort((a, b) => a.localeCompare(b, "en"));
}

interface JudgedJob {
  readonly memory: ScheduledJobsMemory["jobs"][string];
  readonly findings: readonly string[];
}

/** The runs, the skipping and the dependencies of one job that is on. */
function judgeRunningJob(
  job: ScheduledJob,
  before: ScheduledJobsMemory["jobs"][string],
  reading: ScheduledHostReading,
  isDependencyOff: (id: string) => boolean,
  nowIso: string,
): JudgedJob {
  const runs = failuresInARow(reading.units.get(`${job.scope}/${job.service}`), before);
  const skipping = reading.skipping.get(job.id);
  let { skipSinceIso } = before;
  if (skipping === true) skipSinceIso ??= nowIso;
  if (skipping === false) skipSinceIso = null;
  const findings = job.dependsOn.filter(isDependencyOff).map((id) => `dependency-off ${job.id} ${id}`);
  if (runs.failures >= job.failLimit) findings.push(`failing ${job.id}`);
  const skippedMinutes = skipSinceIso === null ? -1 : (Date.parse(nowIso) - Date.parse(skipSinceIso)) / 60_000;
  if (job.skip !== null && skippedMinutes >= job.skip.limitMinutes) findings.push(`only-skipping ${job.id}`);
  return { memory: { ...runs, skipSinceIso }, findings };
}

/**
 * One pass over the list. `readings` holds null for a host that could not be read: its jobs are not judged and what
 * was remembered about them is kept. Findings about on/off state settle for `SCHEDULED_JOB_SETTLE_MINUTES` first.
 */
export function judgeScheduledJobs(
  list: ScheduledJobList,
  readings: ReadonlyMap<string, ScheduledHostReading | null>,
  memory: ScheduledJobsMemory,
  nowIso: string,
): ScheduledJobsJudgement {
  const jobsById = new Map(list.jobs.map((job) => [job.id, job]));
  const isDependencyOff = (id: string): boolean => {
    const job = jobsById.get(id)!;
    const reading = readings.get(job.host) ?? null;
    return reading !== null && !isOn(reading.units.get(`${job.scope}/${job.unit}`));
  };
  const jobs: Record<string, ScheduledJobsMemory["jobs"][string]> = {};
  const seen: string[] = [];
  const unread: string[] = [];

  for (const host of list.hosts.filter((entry) => entry.reach !== null)) {
    const own = list.jobs.filter((job) => job.host === host.name);
    const reading = readings.get(host.name) ?? null;
    if (reading === null) {
      unread.push(host.name);
      for (const job of own) if (Object.hasOwn(memory.jobs, job.id)) jobs[job.id] = memory.jobs[job.id]!;
      continue;
    }
    for (const job of own.filter((entry) => !entry.unit.includes("*"))) {
      const state = reading.units.get(`${job.scope}/${job.unit}`);
      const code = onOffFinding(job, state);
      if (code !== null) seen.push(`${code} ${job.id}`);
      // A job that is off has no runs to judge, and turning it on starts the count again.
      if (!isOn(state)) continue;
      const before = Object.hasOwn(memory.jobs, job.id) ? memory.jobs[job.id]! : NEW_JOB;
      const judged = judgeRunningJob(job, before, reading, isDependencyOff, nowIso);
      jobs[job.id] = judged.memory;
      seen.push(...judged.findings);
    }
    seen.push(...notListed(host, reading, own).map((unit) => `not-listed ${host.name}/${unit}`));
  }

  const kept = Object.entries(memory.findings).filter(([key]) => unread.some((name) => key.includes(` ${name}/`)));
  const findings: Record<string, ScheduledJobsMemory["findings"][string]> = Object.fromEntries(kept);
  for (const key of seen) {
    findings[key] = Object.hasOwn(memory.findings, key) ? memory.findings[key]! : { sinceIso: nowIso, raised: false };
  }
  const settled = settledFindings({ jobs, findings }, nowIso);
  return {
    memory: { jobs, findings },
    findings: settled,
    settling: Object.keys(findings).length - settled.length,
    jobs: list.jobs.length,
    hostsUnread: unread.length,
    hostsNotChecked: list.hosts.filter((host) => host.reach === null).map((host) => host.name),
  };
}

const MEMORY_KEY = /^[^\p{C}]{1,512}$/u;
const isIso = (value: unknown): value is string => typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));

/** The stored memory, or null when it is not one: the caller then reports the check as unknown. */
export function readScheduledJobsMemory(raw: unknown): ScheduledJobsMemory | null {
  const rec = closedRecord(raw, ["version", "jobs", "findings"]);
  if (rec === null || rec.version !== 1) return null;
  const { jobs, findings } = rec;
  if (typeof jobs !== "object" || jobs === null || typeof findings !== "object" || findings === null) return null;
  const jobsOk = Object.entries(jobs).every(([key, value]) => {
    const entry = closedRecord(value, ["invocation", "failures", "skipSinceIso"]);
    return (
      MEMORY_KEY.test(key) && entry !== null && typeof entry.invocation === "string" && Number.isSafeInteger(entry.failures) &&
      (entry.failures as number) >= 0 && (entry.skipSinceIso === null || isIso(entry.skipSinceIso))
    );
  });
  const findingsOk = Object.entries(findings).every(([key, value]) => {
    const entry = closedRecord(value, ["sinceIso", "raised"]);
    return MEMORY_KEY.test(key) && entry !== null && isIso(entry.sinceIso) && typeof entry.raised === "boolean";
  });
  return jobsOk && findingsOk ? { jobs, findings } as ScheduledJobsMemory : null;
}
