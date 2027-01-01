/**
 * The doctor engine (plan section 6): read-only checks over a loaded
 * installation, reported as an ordered stream of `DoctorLine`s. The engine
 * performs no side effect itself — every observation enters through the
 * injected `DoctorProbes` — and a probe that throws becomes an `UNKNOWN`
 * line, never a crash. Details carry paths, modes, versions and reasons
 * only; never file contents, keys or tokens. The sweep also probes the
 * opencode server each host runs (`server-answers`) and reports whether the
 * servers list every opencode seat the installation names (`model-listed`).
 */

import type {
  FleetInstallationModel,
  HostModel,
  LoadResult,
  SeatModel,
} from '@fleet/installation';
import { assessConfigHealth, configHealthMessages, isNotificationsExplicitlyDisabled, isSafeSshHost, resolveNotificationsEnabled, resolveRunnerAvailability, resolveRunnerRank } from '@fleet/installation';
import { LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';
import type { ToolId } from '@fleet/tooling';

import { renderAutoMergeStatus, summariseAutoMerge } from '../policy/auto-merge.js';

import { checkGhAuthNonInteractive, checkGhPrChecksJson } from './gh-binary.js';
import { NO_GATE_TOOLCHAIN_PROBE, gateToolchainVerdict } from './gate-toolchain.js';
import { gateSandboxVersionsVerdict } from './gate-sandbox-versions.js';
import type { DoctorLine, DoctorStatus } from './types.js';
import type { DoctorProbes, DiskQuotaUsage } from './probes.js';

/** A trimmed, lowercase hex git commit id of 7–40 characters. */
const COMMIT_ID = /^[0-9a-f]{7,40}$/i;

/** A commit id is valid after trimming; comparisons use the lowercase form. */
function normaliseCommit(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return COMMIT_ID.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

/** Display form of a commit id: at most 8 hex characters. */
function shortCommit(commit: string): string {
  return commit.slice(0, 8);
}

/**
 * At most the final path segment of an install root name, so no directory
 * prefix ever reaches a doctor detail.
 */
function installRootBasename(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? '';
  return base;
}

/** A load result doctor can check: absent or loaded, never invalid. */
export type DoctorableInstallation = Exclude<LoadResult, { status: 'invalid' }>;

export interface RunDoctorOptions {
  /**
   * Probe each seat with the one-step seat probe. `false` reports one
   * `UNKNOWN` line per seat and calls `seatProbe` zero times.
   */
  readonly probeSeats: boolean;
  /**
   * Probe every opencode server the installation runs and report
   * `server-answers` lines plus `model-listed`. `false` skips server probes
   * and does not emit `model-listed`. Defaults to `true`.
   */
  readonly probeServers?: boolean;
  /**
   * The operator environment the routing check inspects (H3b). The engine
   * itself never reads `process.env`; the CLI root passes it. When omitted,
   * no routing lines are reported.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * The process platform the notifications check reports for. The engine
   * never reads `process.platform`; the CLI root passes it. When omitted,
   * the notifications detail describes both cases.
   */
  readonly platform?: string;
}

const PLATFORM_TOOLS = ['sh', 'nc', 'curl'] as const;

/**
 * The routing variables a v2 installation ignores (plan section 3, "Runtime
 * reads the selected host, never the environment"). `FLEET_OCM_RUN_BIN` is
 * deliberately absent: it is a binary path, not a route.
 */
export const ROUTING_ENV_VARS: readonly string[] = [
  'OCM_REMOTE_PORT',
  'OCM_HOST',
  'FLEET_WORKTREE_SSH_HOST',
];

/** Longest detail a probe may contribute to a doctor line. */
const MAX_DETAIL_CHARS = 200;

const REDACTED = '[redacted]';

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);

/** ANSI CSI and OSC sequences, as escaped source so that no control character stands in a literal. */
const TERMINAL_SEQUENCES =
  String.raw`${ESC}\[[0-?]*[ -/]*[@-~]|${ESC}\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\)`;

/** A regex character-class range built from code points, without a lint suppression. */
function charRange(from: number, to: number): string {
  return `${String.fromCharCode(from)}-${String.fromCharCode(to)}`;
}

/** The other control and invisible characters; tab to carriage return is white space and is folded instead. */
const INVISIBLE_CHARACTERS =
  `[${charRange(0x00, 0x08)}${charRange(0x0e, 0x1f)}${charRange(0x7f, 0x9f)}` +
  `${charRange(0x00ad, 0x00ad)}${charRange(0x061c, 0x061c)}` +
  `${charRange(0x200b, 0x200f)}${charRange(0x2028, 0x202e)}` +
  `${charRange(0x2060, 0x2064)}${charRange(0x2066, 0x2069)}` +
  `${charRange(0xfeff, 0xfeff)}]`;

/** What a doctor line never shows: terminal sequences, invisible characters and repeated white space. */
const UNSEEN = new RegExp(String.raw`${TERMINAL_SEQUENCES}|${INVISIBLE_CHARACTERS}|(?<=\s)\s`, 'g');

/** The same, and each run of carriage returns, form feeds or vertical tabs that alone parts two characters. */
const UNSEEN_OR_LONE_BREAK = new RegExp(String.raw`(?<!\s)[\r\f\v]+(?!\s)|${UNSEEN.source}`, 'g');

/**
 * The shared key-block rule burns the whole detail: once an embedded private
 * key header appears, no surrounding words may reach a doctor line.
 */
const PRIVATE_KEY_RULE = LANE_DIFF_SECRET_PATTERNS.find(
  (entry) => entry.name === 'private-key-block',
);

/** Global copies of the other shared rules, then the doctor's own vendor-prefixed and header shapes. */
const NAMED_SHAPES: readonly RegExp[] = [
  ...LANE_DIFF_SECRET_PATTERNS
    .filter((entry) => entry !== PRIVATE_KEY_RULE)
    .map(({ regex }) => new RegExp(regex.source, `${regex.flags.replace('g', '')}g`)),
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /gh[pousr]_[A-Za-z0-9_]{8,}\b/g,
  /\bBearer\s+\S+/gi,
];

/** Stand for one hidden and for one dropped character until the text is shown. */
const HIDDEN = '\ue000';
const DROPPED = '\u0000';

/**
 * The generic token-like shape catches everything else of standing length.
 * It does not eat the expected-vs-actual `sha256 <hex>` pair the runner-binary
 * check reports, so it refuses a match directly behind either label, when the
 * label is a whole word and no part of it is hidden.
 */
const GENERIC_SHAPE = /(?<!(?<![A-Za-z0-9_\ue000-])(?:sha256|expected) )\b[A-Za-z0-9_-]{24,}\b/g;

/** The model ids that the generic shape would hide: the dated ids of the models the Claude Code tool lists. */
const LONG_MODEL_IDS: ReadonlySet<string> = new Set([
  'claude-haiku-4-5-20251001',
  'claude-opus-4-5-20251101',
  'claude-sonnet-4-5-20250929',
]);

/** A word with something hidden in it, whole: no rest of it is shown. */
const WORD_WITH_HIDDEN = /(?<![A-Za-z0-9_\ue000-])[A-Za-z0-9_-]*\ue000[A-Za-z0-9_\ue000-]*/g;

/** `text`, at its own length, with every match of `shapes` hidden; each shape reads the text as it came. */
function hideMatches(text: string, shapes: readonly RegExp[]): string {
  const characters = text.split('');
  for (const match of shapes.flatMap((shape) => [...text.matchAll(shape)])) {
    if (!LONG_MODEL_IDS.has(match[0])) {
      characters.fill(HIDDEN, match.index, match.index + match[0].length);
    }
  }
  return characters.join('');
}

/** `text`, at its own length, with every secret shape hidden; the generic shape sees what the named ones hid. */
function hideShapes(text: string): string {
  return PRIVATE_KEY_RULE?.regex.test(text)
    ? HIDDEN.repeat(text.length)
    : hideMatches(hideMatches(text, NAMED_SHAPES), [GENERIC_SHAPE]);
}

/** The same for `text` read without the matches of `leftOut`, each put back as blanks or, inside a shape, hidden. */
function hideShapesWithout(text: string, leftOut: RegExp): string {
  const hidden = hideShapes(text.replace(leftOut, '').replace(/\s/g, ' '));
  const pieces: string[] = [];
  let from = 0;
  let removed = 0;
  for (const match of text.matchAll(leftOut)) {
    const to = match.index - removed;
    const inside = hidden[to - 1] === HIDDEN && hidden[to] === HIDDEN;
    pieces.push(hidden.slice(from, to), (inside ? HIDDEN : ' ').repeat(match[0].length));
    from = to;
    removed += match[0].length;
  }
  return pieces.join('') + hidden.slice(from);
}

/**
 * Replace every secret-shaped substring, and the word around it, with `[redacted]`. The text is read as it came,
 * with what is never shown as a separator, without it, and without lone breaks too; what any reading finds is hidden.
 */
export function redactSecretShapes(text: string): string {
  const bare = text.replace(UNSEEN, (unseen) => DROPPED.repeat(unseen.length));
  const readings = [
    hideShapes(text),
    hideShapes(bare),
    hideShapesWithout(text, UNSEEN),
    hideShapesWithout(text, UNSEEN_OR_LONE_BREAK),
  ];
  return bare
    .split('')
    .map((character, index) => (readings.some((reading) => reading[index] === HIDDEN) ? HIDDEN : character))
    .filter((character) => character !== DROPPED)
    .join('')
    .replace(WORD_WITH_HIDDEN, REDACTED);
}

/**
 * Bound a probe-produced detail before it reaches a doctor line: fold it to
 * one line, replace every secret-shaped string by `[redacted]`, drop terminal
 * sequences and invisible characters, and keep at most 200 characters. Every
 * pass takes time in line with the length, so the text is not cut before the end.
 */
export function boundDoctorDetail(detail: string): string {
  const folded = detail.replace(/\s+/g, (gap) => (gap.includes('\n') ? ' ' : gap.replace(/[\t ]+/g, ' ')));
  return redactSecretShapes(folded).replace(/\s+/g, ' ').trim().slice(0, MAX_DETAIL_CHARS);
}

/** Format a stat mode as the conventional octal literal, e.g. `0644`. */
function formatMode(mode: number): string {
  return `0${(mode & 0o777).toString(8).padStart(3, '0')}`;
}

/**
 * Run one probe; a throw (or rejection) becomes `undefined` and the caller
 * reports `UNKNOWN` with the given reason. A probe result is never allowed
 * to crash the sweep.
 */
async function safely<T>(probe: () => Promise<T>): Promise<T | undefined> {
  try {
    return await probe();
  } catch {
    return undefined;
  }
}

/** The most probe hosts that are asked at the same time. */
const MAX_HOSTS_AT_ONCE = 4;

/**
 * Run `run` over every entry and give the results back in the order of the
 * entries. Entries of one probe host run in turn; at most four probe hosts
 * run at once. `run` must not reject: its probes go through `safely`.
 */
async function sideBySide<T, R>(
  entries: readonly T[],
  probeHostOfEntry: (entry: T) => string,
  run: (entry: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(entries.length);
  const byHost = new Map<string, number[]>();
  entries.forEach((entry, index) => {
    const probeHost = probeHostOfEntry(entry);
    byHost.set(probeHost, [...(byHost.get(probeHost) ?? []), index]);
  });
  const waiting = [...byHost.values()];
  const worker = async (): Promise<void> => {
    for (let turn = waiting.shift(); turn !== undefined; turn = waiting.shift()) {
      for (const index of turn) {
        results[index] = await run(entries[index]);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(MAX_HOSTS_AT_ONCE, waiting.length) }, worker),
  );
  return results;
}

function line(
  scope: DoctorLine['scope'],
  subject: string,
  check: string,
  status: DoctorStatus,
  detail: string,
): DoctorLine {
  // Every detail of every probe implementation passes this boundary: one
  // line, bounded length, no secret-shaped text.
  return { scope, subject, check, status, detail: boundDoctorDetail(detail) };
}

/** The host string probes address: the ssh alias for ssh hosts, `local` otherwise. */
function probeHostOf(name: string, host: HostModel): string {
  return host.transport === 'ssh' ? (host.sshAlias ?? name) : 'local';
}

/** The probe host of one `[name, host]` entry of the installation. */
function entryProbeHost([name, host]: readonly [string, HostModel]): string {
  return probeHostOf(name, host);
}

/** What a detail prints in place of an ssh alias the transport refuses. */
const UNSAFE_ALIAS_SHOWN = '[unsafe ssh alias]';

/** Detail of the reachability FAIL line of a host whose ssh alias is refused. */
const UNSAFE_ALIAS_DETAIL =
  'ssh alias refused: not a safe host string; no command was run on this host';

/** True when the probe host is an ssh alias the transport refuses before any spawn. */
function isRefusedAlias(probeHost: string): boolean {
  return probeHost !== 'local' && !isSafeSshHost(probeHost);
}

/** The probe host as a detail may print it: never a refused alias. */
function shownHost(probeHost: string): string {
  return isRefusedAlias(probeHost) ? UNSAFE_ALIAS_SHOWN : probeHost;
}

/**
 * One FAIL line per routing variable set while a v2 installation is loaded
 * (plan section 3): the variable is named, never valued, and the detail says
 * where the setting belongs instead. A blank value counts as unset, the same
 * way the composition roots treat it. A v1 or absent installation keeps
 * today's environment behaviour, so no line is reported for it.
 */
function routingEnvLines(
  result: DoctorableInstallation,
  env: Readonly<Record<string, string | undefined>> | undefined,
): DoctorLine[] {
  if (env === undefined || result.installation.schemaVersion !== 2) {
    return [];
  }
  const lines: DoctorLine[] = [];
  for (const name of ROUTING_ENV_VARS) {
    const value = env[name];
    if (value === undefined || value.trim() === '') continue;
    lines.push(
      line(
        'installation',
        name,
        'routing-env',
        'FAIL',
        `${name} is set but ignored for v2; set it on the host entry`,
      ),
    );
  }
  return lines;
}

/**
 * The notifications check detail (E4-1): what `policy.notifications`
 * resolves to, why, and what the local channel does on this platform. The
 * platform comes from the CLI root; when it is omitted the detail names
 * both cases instead of guessing.
 */
function renderNotificationsStatus(model: FleetInstallationModel, platform?: string): string {
  const enabled = resolveNotificationsEnabled(model);
  if (!enabled) {
    return isNotificationsExplicitlyDisabled(model)
      ? 'off (policy.notifications false)'
      : 'off (policy.notifications absent; off for multi-host profile)';
  }
  if (platform === 'darwin') {
    return 'on (macOS desktop notifications)';
  }
  if (platform !== undefined) {
    return 'headless no-op (desktop notifications need macOS)';
  }
  return 'on (desktop notifications on macOS; headless no-op otherwise)';
}

/** Installation-level lines: schema version and any accepted-and-ignored settings. */
async function installationLines(
  result: DoctorableInstallation,
  platform?: string,
): Promise<DoctorLine[]> {
  const lines: DoctorLine[] = [];
  const mapped =
    result.installation.schemaVersion === 1
      ? `schema version 1, mapped onto v2`
      : `schema version 2`;
  lines.push(
    line('installation', 'schema', 'schema-version', 'PASS', mapped),
  );
  if (result.installation.schemaVersion === 2) {
    const freeFlag = result.model.policy?.useFreeSeats;
    if (freeFlag === false) {
      const freeCount = (result.model.seats ?? []).filter(
        (seat) => seat.costClass === 'free',
      ).length;
      lines.push(
        line(
          'installation',
          'policy',
          'free-tier',
          'PASS',
          `off (policy.useFreeSeats false); ${freeCount} free seat(s) disabled`,
        ),
      );
    } else if (freeFlag === undefined) {
      lines.push(
        line(
          'installation',
          'policy',
          'free-tier',
          'PASS',
          'on (policy.useFreeSeats absent; absent means on)',
        ),
      );
    } else {
      lines.push(
        line(
          'installation',
          'policy',
          'free-tier',
          'PASS',
          'on (policy.useFreeSeats true)',
        ),
      );
    }
    lines.push(
      line(
        'installation',
        'policy',
        'auto-merge',
        'PASS',
        renderAutoMergeStatus(summariseAutoMerge(result.installation))[0],
      ),
    );
    lines.push(
      line(
        'installation',
        'policy',
        'notifications',
        'PASS',
        renderNotificationsStatus(result.model, platform),
      ),
    );
  }
  const [subject, check] =
    result.installation.schemaVersion === 2
      ? (['file', 'ignored-settings'] as const)
      : (['shelf', 'v1-ignored-fields'] as const);
  for (const warning of result.warnings) {
    // The loader's warnings name accepted-and-ignored settings (for v1, D1);
    // they are never failures because nothing consumes those settings.
    lines.push(line('installation', subject, check, 'PASS', warning));
  }
  return lines;
}

/** Marker: the injected probes carry no `ciRunnerSlot` method. */
const NO_SLOT_PROBE = Symbol('no-ci-runner-slot-probe');

/** The inactive-slot detail when the fix line cannot be printed whole. */
const SLOT_FIX_FALLBACK =
  'slot not active; fix: sudo systemctl restart <the unit this slot names under ciRunnerSlots> on this host';

/** Status and detail of one slot line; anything but an exact known answer is UNKNOWN. */
function ciRunnerSlotVerdict(
  state: unknown,
  slot: { readonly name: string; readonly unit: string },
  probeHost: string,
): readonly [DoctorStatus, string] {
  if (state === 'active') {
    return ['PASS', `slot ${slot.name} active`];
  }
  if (state === 'inactive') {
    // Printed whole or not at all: a fix line the boundary would redact or
    // cut is replaced, never shown with a hole in the command.
    const fix = `slot ${slot.name} not active; fix: sudo systemctl restart ${slot.unit} on ${shownHost(probeHost)}`;
    return ['FAIL', boundDoctorDetail(fix) === fix ? fix : SLOT_FIX_FALLBACK];
  }
  if (state === NO_SLOT_PROBE) {
    return ['UNKNOWN', `slot ${slot.name} probe not available`];
  }
  return ['UNKNOWN', `slot ${slot.name} state could not be read`];
}

/**
 * One line per CI runner slot the host declares (OG-28c), in declared
 * order. The port read, the call and the answer all happen inside `safely`,
 * so a throwing getter, a throwing or rejecting probe and a hostile answer
 * are UNKNOWN, never a crash. The answer is only compared with `===`; no
 * property of it is read. Details carry the slot name, the unit name and
 * the probe host only.
 */
async function ciRunnerSlotLines(
  name: string,
  host: HostModel,
  probeHost: string,
  probes: DoctorProbes,
): Promise<DoctorLine[]> {
  const lines: DoctorLine[] = [];
  for (const slot of host.ciRunnerSlots ?? []) {
    const state: unknown = await safely(async () => {
      const probe = probes.ciRunnerSlot;
      return typeof probe === 'function'
        ? await probe.call(probes, probeHost, slot.unit)
        : NO_SLOT_PROBE;
    });
    const [status, detail] = ciRunnerSlotVerdict(state, slot, probeHost);
    lines.push(line('host', name, `ci-runner-${slot.name}`, status, detail));
  }
  return lines;
}

/** Marker: the injected probes carry no `loginShell` method. */
const NO_SHELL_PROBE = Symbol('no-login-shell-probe');

/** The minimum fraction of the disk quota that must remain free. */
export const DISK_QUOTA_MIN_HEADROOM = 0.1;

/** Marker: the injected probes carry no `diskQuotaUsage` method. */
const NO_DISK_QUOTA_PROBE = Symbol('no-disk-quota-probe');

/**
 * Read one probe answer's two numbers. `O(1)`: only the probe result's own
 * data descriptors `'usedBytes'` and `'totalBytes'` are inspected, never a
 * getter (a getter is refused, not invoked), never a prototype property,
 * never anything else on the object. An array-like is refused. Anything else
 * is `undefined`.
 */
export function readDiskQuotaUsage(raw: unknown): DiskQuotaUsage | undefined {
  try {
    if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
      return undefined;
    }
    // An array-like is refused too: any own `length` property, data or
    // accessor, whatever its value, marks an array-like. Only the descriptor
    // is inspected, so no getter is ever invoked.
    const lengthDescriptor = Object.getOwnPropertyDescriptor(raw, 'length');
    if (lengthDescriptor !== undefined) {
      return undefined;
    }
    const readings: [string, number | undefined][] = [];
    for (const key of ['usedBytes', 'totalBytes'] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(raw, key);
      if (
        descriptor === undefined ||
        !('value' in descriptor) ||
        typeof descriptor.value !== 'number' ||
        !Number.isSafeInteger(descriptor.value)
      ) {
        return undefined;
      }
      readings.push([key, descriptor.value]);
    }
    const usedBytes = readings[0][1];
    const totalBytes = readings[1][1];
    if (
      usedBytes === undefined ||
      totalBytes === undefined ||
      totalBytes <= 0 ||
      usedBytes < 0 ||
      usedBytes > totalBytes
    ) {
      return undefined;
    }
    return { usedBytes, totalBytes };
  } catch {
    return undefined;
  }
}

/**
 * The shared disk-quota evaluation (OPQ1): one parser and one threshold for
 * the `disk-quota` host check and the `doctor --host` container-quota line.
 * The raw reading enters through `readDiskQuotaUsage` (own data descriptors
 * only, arrays and getters refused); an unreadable, malformed, zero-total
 * reading or a threshold that is not a finite number above 0 (exclusive)
 * is `UNKNOWN`, never a guess. Otherwise the headroom fraction decides
 * PASS (at or above the minimum) or FAIL below it, and the numbers come
 * back numbers-only so no caller ever echoes raw command output.
 */
export function evaluateDiskQuotaHeadroom(
  raw: unknown,
  minHeadroom: number = DISK_QUOTA_MIN_HEADROOM,
): { readonly status: 'PASS' | 'FAIL'; readonly usedBytes: number; readonly totalBytes: number; readonly freeBytes: number; readonly headroomPct: number } | { readonly status: 'UNKNOWN' } {
  if (typeof minHeadroom !== 'number' || !Number.isFinite(minHeadroom) || minHeadroom <= 0) {
    return { status: 'UNKNOWN' };
  }
  const usage = readDiskQuotaUsage(raw);
  if (usage === undefined) {
    return { status: 'UNKNOWN' };
  }
  const freeBytes = usage.totalBytes - usage.usedBytes;
  const headroom = freeBytes / usage.totalBytes;
  if (headroom < minHeadroom) {
    return {
      status: 'FAIL',
      usedBytes: usage.usedBytes,
      totalBytes: usage.totalBytes,
      freeBytes,
      headroomPct: Math.floor(headroom * 1000) / 10,
    };
  }
  return {
    status: 'PASS',
    usedBytes: usage.usedBytes,
    totalBytes: usage.totalBytes,
    freeBytes,
    headroomPct: Math.floor(headroom * 1000) / 10,
  };
}

/** Status and detail of the host's disk-quota line; anything hostile is UNKNOWN. */
function diskQuotaVerdict(
  raw: unknown,
  probeHost: string,
): readonly [DoctorStatus, string] {
  if (raw === NO_DISK_QUOTA_PROBE) {
    return ['UNKNOWN', 'disk quota probe not available'];
  }
  const evaluated = evaluateDiskQuotaHeadroom(raw);
  if (evaluated.status === 'UNKNOWN') {
    return ['UNKNOWN', `disk quota could not be read via ${shownHost(probeHost)}`];
  }
  const pct = evaluated.headroomPct.toFixed(1);
  if (evaluated.status === 'PASS') {
    return ['PASS', `disk quota headroom ${pct}% via ${shownHost(probeHost)}`];
  }
  return [
    'FAIL',
    `disk quota headroom ${pct}% below ${Math.round(DISK_QUOTA_MIN_HEADROOM * 100)}% minimum via ${shownHost(probeHost)}`,
  ];
}

/**
 * One disk-quota line per ssh host that declares a runner. The port read,
 * the call and the answer all happen inside `safely`, so a throwing getter,
 * a throwing or rejecting probe and a hostile answer are UNKNOWN, never a
 * crash. Details carry the probe host only.
 */
async function diskQuotaLine(
  name: string,
  host: HostModel,
  probeHost: string,
  probes: DoctorProbes,
): Promise<DoctorLine | undefined> {
  if (host.transport !== 'ssh' || host.runner === undefined) {
    return undefined;
  }
  const raw: unknown = await safely(async () => {
    // The port is read through its own data descriptor, so a getter on
    // `probes.diskQuotaUsage` is refused without ever being invoked.
    const descriptor = Object.getOwnPropertyDescriptor(probes, 'diskQuotaUsage');
    if (
      descriptor === undefined ||
      !('value' in descriptor) ||
      typeof descriptor.value !== 'function'
    ) {
      return NO_DISK_QUOTA_PROBE;
    }
    return await descriptor.value.call(probes, probeHost);
  });
  const [status, detail] = diskQuotaVerdict(raw, probeHost);
  return line('host', name, 'disk-quota', status, detail);
}

/**
 * One gate-toolchain line per ssh host that holds the `lane-runner` role and
 * declares a worktree root (AB-CB17A): the host's non-interactive `node` and
 * `yarn`, checked by one bounded remote command inside the worktree root.
 * The port read, the call and the answer all happen inside `safely`, so a
 * throwing getter, a throwing or rejecting probe and a hostile answer are
 * UNKNOWN, never a crash. Details carry the reason and the shown host only.
 */
async function gateToolchainLine(
  name: string,
  host: HostModel,
  probeHost: string,
  probes: DoctorProbes,
): Promise<DoctorLine | undefined> {
  if (
    host.transport !== 'ssh' ||
    !host.roles.includes('lane-runner') ||
    host.worktreeRoot === undefined
  ) {
    return undefined;
  }
  const worktreeRoot: string = host.worktreeRoot;
  const raw: unknown = await safely(async () => {
    // The port is read through its own data descriptor, so a getter on
    // `probes.gateToolchain` is refused without ever being invoked.
    const descriptor = Object.getOwnPropertyDescriptor(probes, 'gateToolchain');
    if (
      descriptor === undefined ||
      !('value' in descriptor) ||
      typeof descriptor.value !== 'function'
    ) {
      return NO_GATE_TOOLCHAIN_PROBE;
    }
    return await descriptor.value.call(probes, probeHost, worktreeRoot);
  });
  const [status, detail] = gateToolchainVerdict(raw, probeHost);
  return line('host', name, 'gate-toolchain', status, detail);
}

/** Own data descriptor of the optional sandbox probe, if usable. */
function sandboxProbeDescriptor(probes: DoctorProbes): PropertyDescriptor | undefined {
  try {
    const d = Object.getOwnPropertyDescriptor(probes, 'gateSandboxVersions');
    return d !== undefined && 'value' in d && typeof d.value === 'function' ? d : undefined;
  } catch { return undefined; }
}
async function gateSandboxVersionsLine(
  name: string, host: HostModel, probeHost: string, probes: DoctorProbes,
): Promise<DoctorLine | undefined> {
  const descriptor = sandboxProbeDescriptor(probes);
  if (!host.roles.includes('lane-runner') || descriptor === undefined) return undefined;
  const raw: unknown = await safely(async () =>
    await (descriptor.value as (host: string) => Promise<unknown>).call(probes, probeHost));
  const [status, detail] = gateSandboxVersionsVerdict(raw);
  return line('host', name, 'gate-sandbox-versions', status, detail);
}
/** Detail of every unprobed line of a host whose login shell failed the canary. */
const NOT_PROBED_DETAIL = 'not probed: login shell failed the canary';

/**
 * The login-shell canary answer of every ssh host, keyed by host name; a
 * local host has no entry. The port read, the call and the answer all
 * happen inside `safely`, so a throwing getter and a throwing or rejecting
 * probe store `undefined`, never crash.
 */
async function loginShellStates(
  model: FleetInstallationModel,
  probes: DoctorProbes,
): Promise<ReadonlyMap<string, unknown>> {
  const remote = Object.entries(model.hosts).filter(([, host]) => host.transport === 'ssh');
  const answers = await sideBySide(remote, entryProbeHost, async (entry) => {
    const state: unknown = await safely(async () => {
      const probe = probes.loginShell;
      return typeof probe === 'function'
        ? await probe.call(probes, entryProbeHost(entry))
        : NO_SHELL_PROBE;
    });
    return [entry[0], state] as const;
  });
  return new Map<string, unknown>(answers);
}

/** Status and detail of the login-shell line; the answer is only compared with `===`. */
function loginShellVerdict(state: unknown, probeHost: string): readonly [DoctorStatus, string] {
  if (state === 'intact') {
    return ['PASS', `login shell passes sh -c intact via ${shownHost(probeHost)}`];
  }
  if (state === 'mangled') {
    return [
      'FAIL',
      `login shell did not return the canary unchanged via ${shownHost(probeHost)} (it altered sh -c or printed extra output); this host's other lines are not trustworthy`,
    ];
  }
  if (state === NO_SHELL_PROBE) {
    return ['UNKNOWN', 'login shell probe not available'];
  }
  return ['UNKNOWN', `login shell could not be checked via ${shownHost(probeHost)}`];
}

/** The configuration-derived lines of a host's runner; nothing here is probed. */
function runnerConfigLines(name: string, host: HostModel): DoctorLine[] {
  const lines: DoctorLine[] = [];
  if (host.runner !== undefined) {
    const capabilities = host.runner.capabilities;
    const status: DoctorStatus =
      capabilities.source === 'declared' ? 'PASS' : 'UNKNOWN';
    lines.push(
      line(
        'host',
        name,
        'runner-capabilities',
        status,
        `capability source ${capabilities.source}, filesystemScope ${capabilities.filesystemScope}`,
      ),
    );
    // KF-30b: conducted acceptance gates are throttled only when the host
    // declares `runner.gateSlot`; without it they run unthrottled next to
    // hand-run gates. A missing declaration is a config gap, not a failure,
    // so it reports as a PASS line with a warning detail (the same
    // convention as accepted-and-ignored v1 fields).
    if (host.roles.includes('lane-runner') && host.runner.gateSlot === undefined) {
      lines.push(
        line(
          'host',
          name,
          'gate-slot',
          'PASS',
          'warning: conducted acceptance gates run unthrottled; declare runner.gateSlot to route them through the host-wide gate slot',
        ),
      );
    }
    const optional = host.runner.optional;
    lines.push(
      line(
        'host',
        name,
        'runner-optional',
        'PASS',
        optional === true
          ? 'optional (runner.optional true)'
          : optional === false
            ? 'required (runner.optional false)'
            : 'required (runner.optional absent; absent means required)',
      ),
    );
    // AB-TP3A: the runner's scheduling rank and declared availability.
    // Absent fields resolve to the documented defaults, so the lines are
    // PASS either way; nothing here is probed.
    lines.push(
      line(
        'host',
        name,
        'runner-rank',
        'PASS',
        `rank ${resolveRunnerRank(host.runner)}`,
      ),
    );
    lines.push(
      line(
        'host',
        name,
        'runner-availability',
        'PASS',
        `availability ${resolveRunnerAvailability(host.runner)}`,
      ),
    );
  }
  return lines;
}

/**
 * The lines of a host whose login shell failed the canary, in the order a
 * probed host reports them: every remote check UNKNOWN and unprobed, the
 * runner configuration lines unchanged.
 */
function skippedHostLines(name: string, host: HostModel, probes: DoctorProbes): DoctorLine[] {
  const skipped = (check: string): DoctorLine =>
    line('host', name, check, 'UNKNOWN', NOT_PROBED_DETAIL);
  const checks: string[] = [
    'reachable',
    ...PLATFORM_TOOLS.map((tool) => `command-${tool}`),
    'command-ssh',
  ];
  if (host.worktreeRoot !== undefined) {
    checks.push('worktree-root-writable');
  }
  const lines = checks.map((check) => skipped(check));
  lines.push(...runnerConfigLines(name, host));
  for (const slot of host.ciRunnerSlots ?? []) {
    lines.push(skipped(`ci-runner-${slot.name}`));
  }
  if (host.transport === 'ssh' && host.runner !== undefined) {
    lines.push(skipped('disk-quota'));
  }
  if (host.transport === 'ssh' && host.roles.includes('lane-runner') && host.worktreeRoot !== undefined) {
    lines.push(skipped('gate-toolchain'));
  }
  if (host.roles.includes('lane-runner') && sandboxProbeDescriptor(probes) !== undefined) lines.push(skipped('gate-sandbox-versions'));
  return lines;
}

/** Detail of the `reachable` line; a refused alias is named as refused, never printed. */
function reachableDetail(
  reachable: boolean | undefined,
  probeHost: string,
  roles: string,
): string {
  if (reachable === undefined) {
    return `reachability probe failed (${shownHost(probeHost)})`;
  }
  if (reachable) {
    return `reachable via ${shownHost(probeHost)} (roles: ${roles})`;
  }
  return isRefusedAlias(probeHost) ? UNSAFE_ALIAS_DETAIL : `not reachable via ${probeHost}`;
}

async function hostReachableLine(
  name: string,
  probeHost: string,
  roles: string,
  probes: DoctorProbes,
): Promise<DoctorLine> {
  const reachable = await safely(() => probes.hostReachable(probeHost));
  const detail = reachableDetail(reachable, probeHost, roles);
  if (reachable === undefined) {
    return line('host', name, 'reachable', 'UNKNOWN', detail);
  }
  if (reachable) {
    return line('host', name, 'reachable', 'PASS', detail);
  }
  return line('host', name, 'reachable', 'FAIL', detail);
}

async function commandAvailabilityLine(
  name: string,
  probeHost: string,
  toolName: string,
  probes: DoctorProbes,
): Promise<DoctorLine> {
  const available = await safely(() =>
    probes.commandAvailable(probeHost, toolName),
  );
  const subject = `command-${toolName}`;
  if (available === undefined) {
    return line('host', name, subject, 'UNKNOWN', `availability probe for ${toolName} failed`);
  }
  if (available) {
    return line('host', name, subject, 'PASS', `${toolName} available`);
  }
  return line('host', name, subject, 'FAIL', `${toolName} not available`);
}

async function hostToolLines(
  name: string,
  host: FleetInstallationModel['hosts'][string],
  probeHost: string,
  probes: DoctorProbes,
): Promise<DoctorLine[]> {
  const toolNames: string[] = [...PLATFORM_TOOLS];
  if (host.transport === 'ssh') {
    toolNames.push('ssh');
  }
  const lines: DoctorLine[] = [];
  for (const toolName of toolNames) {
    lines.push(await commandAvailabilityLine(name, probeHost, toolName, probes));
  }
  return lines;
}

async function worktreeWritableLine(
  name: string,
  host: FleetInstallationModel['hosts'][string],
  probeHost: string,
  probes: DoctorProbes,
): Promise<DoctorLine | undefined> {
  const { worktreeRoot } = host;
  if (worktreeRoot === undefined) {
    return undefined;
  }
  const writable = await safely(() => probes.worktreeRootWritable(probeHost, worktreeRoot));
  if (writable === undefined) {
    return line(
      'host',
      name,
      'worktree-root-writable',
      'UNKNOWN',
      `writability probe for ${host.worktreeRoot} failed`,
    );
  }
  if (writable) {
    return line('host', name, 'worktree-root-writable', 'PASS', `${host.worktreeRoot} writable`);
  }
  return line('host', name, 'worktree-root-writable', 'FAIL', `${host.worktreeRoot} not writable`);
}

async function singleHostLines(
  name: string,
  host: FleetInstallationModel['hosts'][string],
  probes: DoctorProbes,
  shells: ReadonlyMap<string, unknown>,
): Promise<DoctorLine[]> {
  const probeHost = probeHostOf(name, host);
  const roles = host.roles.join(', ');
  const lines: DoctorLine[] = [];

  if (shells.has(name)) {
    const shell = shells.get(name);
    const [status, detail] = loginShellVerdict(shell, probeHost);
    lines.push(line('host', name, 'login-shell', status, detail));
    if (shell === 'mangled') {
      return [...lines, ...skippedHostLines(name, host, probes)];
    }
  }

  lines.push(await hostReachableLine(name, probeHost, roles, probes));
  lines.push(...(await hostToolLines(name, host, probeHost, probes)));
  const worktree = await worktreeWritableLine(name, host, probeHost, probes);
  if (worktree !== undefined) {
    lines.push(worktree);
  }
  lines.push(...runnerConfigLines(name, host));
  lines.push(...(await ciRunnerSlotLines(name, host, probeHost, probes)));
  const diskQuota = await diskQuotaLine(name, host, probeHost, probes);
  if (diskQuota !== undefined) {
    lines.push(diskQuota);
  }
  const gateToolchain = await gateToolchainLine(name, host, probeHost, probes);
  if (gateToolchain !== undefined) {
    lines.push(gateToolchain);
  }
  const sandboxVersions = await gateSandboxVersionsLine(name, host, probeHost, probes);
  if (sandboxVersions !== undefined) lines.push(sandboxVersions);
  return lines;
}

/** Per-host and role lines: reachability, platform tools, worktree root, runner capabilities. */
async function hostLines(
  model: FleetInstallationModel,
  probes: DoctorProbes,
  shells: ReadonlyMap<string, unknown>,
): Promise<DoctorLine[]> {
  const perHost = await sideBySide(
    Object.entries(model.hosts),
    entryProbeHost,
    ([name, host]) => singleHostLines(name, host, probes, shells),
  );
  return perHost.flat();
}

async function toolVersionLine(
  subject: string,
  probeHost: string,
  toolId: ToolId,
  probes: DoctorProbes,
): Promise<DoctorLine> {
  const version = await safely(() => probes.toolVersion(probeHost, toolId));
  return line(
    'tool',
    subject,
    'version',
    version === undefined ? 'UNKNOWN' : 'PASS',
    version === undefined ? 'version absent or unparsable' : `version ${version}`,
  );
}

/**
 * Per configured tool on every host in the installation: its version, probed
 * through the same host mapping the other host checks use, or UNKNOWN when
 * absent or unparsable. A host whose login shell failed the canary is not
 * probed. Each line's subject names the host and the tool.
 */
async function toolLines(
  model: FleetInstallationModel,
  probes: DoctorProbes,
  shells: ReadonlyMap<string, unknown>,
): Promise<DoctorLine[]> {
  const perHost = await sideBySide(
    Object.entries(model.hosts),
    entryProbeHost,
    async ([name, host]) => {
      const probeHost = probeHostOf(name, host);
      const lines: DoctorLine[] = [];
      for (const toolId of model.tools ?? []) {
        const subject = `${name}/${toolId}`;
        lines.push(
          shells.get(name) === 'mangled'
            ? line('tool', subject, 'version', 'UNKNOWN', NOT_PROBED_DETAIL)
            : await toolVersionLine(subject, probeHost, toolId as ToolId, probes),
        );
      }
      return lines;
    },
  );
  return perHost.flat();
}

function collectCredentialPaths(
  model: FleetInstallationModel,
): Array<{ host: string; path: string }> {
  const credentialPaths: Array<{ host: string; path: string }> = [];
  for (const host of Object.values(model.hosts)) {
    const authFile = host.runner?.authFile;
    if (authFile !== undefined) {
      // KF-14c: ocm-run reads the runner authFile where it runs, on the
      // orchestrator host (dispatch and the review route both spawn it here
      // and tunnel to the lane host), so the file is probed locally for every
      // host; the lane host never holds it.
      credentialPaths.push({ host: 'local', path: authFile });
    }
  }
  const decisions = model.decisions;
  if (decisions !== undefined && decisions.provider === 'jev') {
    credentialPaths.push({ host: 'local', path: decisions.keyFile });
  }
  return credentialPaths;
}

async function credentialFileLine(
  credential: { host: string; path: string },
  probes: DoctorProbes,
): Promise<DoctorLine> {
  let mode: number | undefined;
  try {
    mode = await probes.fileMode(credential.host, credential.path);
  } catch {
    return line(
      'credential',
      credential.path,
      'file-mode',
      'UNKNOWN',
      `${credential.path}: mode probe failed`,
    );
  }
  if (mode === undefined) {
    return line(
      'credential',
      credential.path,
      'file-mode',
      'FAIL',
      `${credential.path}: missing`,
    );
  }
  if ((mode & 0o077) !== 0) {
    return line(
      'credential',
      credential.path,
      'file-mode',
      'FAIL',
      `${credential.path}: mode ${formatMode(mode)} is group- or world-readable`,
    );
  }
  return line(
    'credential',
    credential.path,
    'file-mode',
    'PASS',
    `${credential.path}: mode ${formatMode(mode)}`,
  );
}

/** Credential files: mode only, never contents. Group/world-readable or missing is FAIL. */
async function credentialLines(
  model: FleetInstallationModel,
  probes: DoctorProbes,
): Promise<DoctorLine[]> {
  const lines: DoctorLine[] = [];
  for (const credential of collectCredentialPaths(model)) {
    lines.push(await credentialFileLine(credential, probes));
  }
  return lines;
}

/** The bundled runner binary: resolved path and sha256 against the expected hash. */
async function runnerBinaryLines(probes: DoctorProbes): Promise<DoctorLine[]> {
  const binary = await safely(() => probes.ocmRunBinary());
  if (binary === undefined) {
    return [
      line(
        'runner-binary',
        'ocm-run',
        'hash',
        'UNKNOWN',
        'bundled ocm-run unresolved or unreadable',
      ),
    ];
  }
  const expected = await safely(() => probes.expectedOcmRunHash());
  if (expected === undefined) {
    return [
      line(
        'runner-binary',
        'ocm-run',
        'hash',
        'UNKNOWN',
        `expected hash unavailable (${binary.path})`,
      ),
    ];
  }
  const matches = binary.sha256 === expected;
  return [
    line(
      'runner-binary',
      'ocm-run',
      'hash',
      matches ? 'PASS' : 'FAIL',
      matches
        ? `${binary.path} sha256 ${binary.sha256}`
        : `${binary.path} sha256 ${binary.sha256} does not match expected ${expected}`,
    ),
  ];
}

/** The reviewed `gh` binary: first executable fixed candidate, or FAIL naming all candidates. */
async function ghBinaryLines(probes: DoctorProbes): Promise<DoctorLine[]> {
  const gh = await safely(() => probes.ghBinary());
  if (gh === undefined) {
    return [
      line('gh-binary', 'gh', 'resolved', 'UNKNOWN', 'gh resolution probe failed'),
      line(
        'gh-binary',
        'gh',
        'auth-non-interactive',
        'UNKNOWN',
        'gh binary not resolved; non-interactive auth not checked',
      ),
    ];
  }
  if (gh.resolved !== undefined) {
    const resolved = line('gh-binary', 'gh', 'resolved', 'PASS', gh.resolved);
    // CB16: the offline `pr checks --json` support line; none when the probe is not configured.
    const prChecksProbe = probes.ghPrChecksJson;
    const prChecksLines: DoctorLine[] = [];
    if (prChecksProbe !== undefined) {
      const found = await safely(() =>
        checkGhPrChecksJson(gh.resolved!, gh.candidates, () => prChecksProbe.call(probes, gh.resolved!)),
      );
      prChecksLines.push(
        found === undefined
          ? line('gh-binary', 'gh', 'gh-pr-checks-json', 'UNKNOWN', 'gh pr checks help probe failed')
          : line(found.scope, found.subject, found.check, found.status, found.detail),
      );
    }
    if (probes.ghAuth === undefined) {
      return [
        resolved,
        line('gh-binary', 'gh', 'auth-non-interactive', 'UNKNOWN', 'gh auth probe not configured'),
        ...prChecksLines,
      ];
    }
    const authLine = await safely(() =>
      checkGhAuthNonInteractive(() => probes.ghAuth!(gh.resolved!)),
    );
    if (authLine === undefined) {
      // checkGhAuthNonInteractive never throws; this guard keeps the sweep
      // alive even if that ever changes.
      return [
        resolved,
        line('gh-binary', 'gh', 'auth-non-interactive', 'UNKNOWN', 'gh non-interactive auth probe failed'),
        ...prChecksLines,
      ];
    }
    return [
      resolved,
      line(authLine.scope, authLine.subject, authLine.check, authLine.status, authLine.detail),
      ...prChecksLines,
    ];
  }
  return [
    line(
      'gh-binary',
      'gh',
      'resolved',
      'FAIL',
      `gh not found at ${gh.candidates.join(', ')}; conducted runs open PRs through one of these paths`,
    ),
    line(
      'gh-binary',
      'gh',
      'auth-non-interactive',
      'UNKNOWN',
      'gh binary not resolved; non-interactive auth not checked',
    ),
  ];
}

/**
 * The opencode servers the installation names: one entry per host with an
 * opencode runner that declares its port. A host with no runner, an `agy`
 * runner or no port contributes nothing.
 */
interface DoctorServer {
  readonly name: string;
  readonly probeHost: string;
  readonly port: number;
}

function opencodeServers(model: FleetInstallationModel): DoctorServer[] {
  const servers: DoctorServer[] = [];
  for (const [name, host] of Object.entries(model.hosts)) {
    const runner = host.runner;
    if (runner === undefined || runner.kind !== 'opencode' || runner.port === undefined) {
      continue;
    }
    servers.push({ name, probeHost: probeHostOf(name, host), port: runner.port });
  }
  return servers;
}

/** One server's line, the model ids it lists and whether it gave a list at all. */
async function singleServerLine(
  server: DoctorServer,
  probes: DoctorProbes,
  shells: ReadonlyMap<string, unknown>,
): Promise<{ line: DoctorLine; models: readonly string[]; gaveList: boolean }> {
  const answered = (status: DoctorStatus, detail: string, models?: readonly string[]) => ({
    line: line('host', server.name, 'server-answers', status, detail),
    models: models ?? [],
    gaveList: models !== undefined,
  });
  if (shells.get(server.name) === 'mangled') {
    return answered('UNKNOWN', NOT_PROBED_DETAIL);
  }
  // The answer is read inside `safely` too, so an unreadable one stays on this host.
  const read = await safely(async () => {
    const outcome = await probes.serverProbe(server.probeHost, server.port);
    const models = outcome.models === undefined ? undefined : [...outcome.models];
    return answered(seatOutcomeStatus(outcome.outcome), outcome.reason, models);
  });
  return read ?? answered('UNKNOWN', 'the server probe failed');
}

/** What the opencode servers said about their models. */
interface ServerModels {
  /** The union of the model ids the servers list. */
  readonly models: readonly string[];
  /** True when every server gave a list, even an empty one. */
  readonly allGaveList: boolean;
}

/**
 * One `server-answers` line per opencode server, probed on the host that
 * runs it, plus what the servers said about their models. A server on a
 * host whose login shell failed the canary is not probed and gives no list.
 */
async function serverLines(
  model: FleetInstallationModel,
  probes: DoctorProbes,
  shells: ReadonlyMap<string, unknown>,
): Promise<ServerModels & { lines: DoctorLine[] }> {
  const answers = await sideBySide(
    opencodeServers(model),
    (server) => server.probeHost,
    (server) => singleServerLine(server, probes, shells),
  );
  return {
    lines: answers.map((answer) => answer.line),
    models: [...new Set(answers.flatMap((answer) => answer.models))],
    allGaveList: answers.every((answer) => answer.gaveList),
  };
}

/**
 * One installation line about the opencode seats the installation names:
 * does some server the installation runs actually list each seat's model?
 * A model in no list is a FAIL only when every server gave a list. No
 * opencode seat means no line at all.
 */
function seatModelLine(
  model: FleetInstallationModel,
  { models: listedModels, allGaveList }: ServerModels,
): DoctorLine | undefined {
  const freeOff = model.policy?.useFreeSeats === false;
  const seats = (model.seats ?? []).filter(
    (seat) => seat.tool === 'opencode' && !(freeOff && seat.costClass === 'free'),
  );
  if (seats.length === 0) {
    return undefined;
  }
  const listed = (seat: SeatModel): boolean =>
    listedModels.includes(seat.model) ||
    (seat.variant !== undefined && listedModels.includes(`${seat.model}#${seat.variant}`));
  const missingModels = seats.filter((seat) => !listed(seat)).map((seat) => seat.model);
  if (listedModels.length === 0) {
    return line(
      'installation',
      'seats',
      'model-listed',
      'UNKNOWN',
      'no opencode server listed its models; the seats could not be checked',
    );
  }
  if (missingModels.length === 0) {
    return line(
      'installation',
      'seats',
      'model-listed',
      'PASS',
      `the opencode server lists all ${seats.length} opencode seat(s)`,
    );
  }
  if (!allGaveList) {
    return line(
      'installation',
      'seats',
      'model-listed',
      'UNKNOWN',
      `not every opencode server listed its models; these seats could not be checked: ${missingModels.join(', ')}`,
    );
  }
  return line(
    'installation',
    'seats',
    'model-listed',
    'FAIL',
    `the opencode server does not list ${missingModels.join(', ')}`,
  );
}

function isPaidNvidiaSeat(seat: SeatModel, freeOff: boolean): boolean {
  return (
    freeOff &&
    seat.model.toLowerCase().startsWith('nvidia/') &&
    seat.costClass !== 'free'
  );
}

function seatOutcomeStatus(outcome: string): DoctorLine['status'] {
  if (outcome === 'pass') {
    return 'PASS';
  }
  if (outcome === 'fail') {
    return 'FAIL';
  }
  return 'UNKNOWN';
}

/**
 * RMD-138: the `api` review transport's environment, checked self-contained
 * because `@fleet/onboarding` does not depend on `@fleet/evidence-and-acceptance`.
 * The rules mirror `ApiReviewSettings.resolveApiReviewSettings`: both variables
 * are required together, a set-but-invalid value is a problem rather than an
 * unset one, and no detail ever carries a value — the problem text is a fixed
 * string naming the variables and the rule only.
 */
const API_REVIEW_BASE_URL_VAR = 'FLEET_REVIEW_API_BASE_URL';
const API_REVIEW_SCHEMA_VAR = 'FLEET_REVIEW_API_SCHEMA';

const API_SCHEMA_ENFORCEMENTS: readonly string[] = ['native-json-schema', 'json-object'];

type ApiReviewEnvProblem =
  | 'base-url-not-a-url'
  | 'base-url-not-http'
  | 'base-url-embeds-credentials'
  | 'schema-not-allowed'
  | 'base-url-without-schema'
  | 'schema-without-base-url';

function describeApiReviewEnvProblem(code: ApiReviewEnvProblem): string {
  switch (code) {
    case 'base-url-not-a-url':
      return `${API_REVIEW_BASE_URL_VAR} is not a URL`;
    case 'base-url-not-http':
      return `${API_REVIEW_BASE_URL_VAR} must be http or https`;
    case 'base-url-embeds-credentials':
      return `${API_REVIEW_BASE_URL_VAR} must not embed credentials`;
    case 'schema-not-allowed':
      return `${API_REVIEW_SCHEMA_VAR} must be one of ${API_SCHEMA_ENFORCEMENTS.join(', ')}`;
    case 'base-url-without-schema':
      return `${API_REVIEW_BASE_URL_VAR} is set without ${API_REVIEW_SCHEMA_VAR}`;
    case 'schema-without-base-url':
      return `${API_REVIEW_SCHEMA_VAR} is set without ${API_REVIEW_BASE_URL_VAR}`;
  }
}

function apiReviewBaseProblem(base: string): ApiReviewEnvProblem | undefined {
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    return 'base-url-not-a-url';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'base-url-not-http';
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return 'base-url-embeds-credentials';
  }
  return undefined;
}

/**
 * The fixed problem text of the api review environment, or `undefined` when
 * both variables are set and valid. `undefined` and whitespace-only count as
 * unset; neither set is its own problem, not merely "nothing configured".
 */
function apiReviewEnvProblem(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const rawBase = env[API_REVIEW_BASE_URL_VAR];
  const base = typeof rawBase === 'string' ? rawBase.trim() : '';
  const rawSchema = env[API_REVIEW_SCHEMA_VAR];
  const schema = typeof rawSchema === 'string' ? rawSchema.trim() : '';
  if (base === '' && schema === '') {
    return `${API_REVIEW_BASE_URL_VAR} and ${API_REVIEW_SCHEMA_VAR} are not set`;
  }
  const baseProblem = base === '' ? undefined : apiReviewBaseProblem(base);
  const schemaProblem: ApiReviewEnvProblem | undefined =
    schema !== '' && !API_SCHEMA_ENFORCEMENTS.includes(schema)
      ? 'schema-not-allowed'
      : undefined;
  const pairProblem: ApiReviewEnvProblem | undefined =
    base !== '' && schema === '' && baseProblem === undefined
      ? 'base-url-without-schema'
      : base === '' && schema !== '' && schemaProblem === undefined
        ? 'schema-without-base-url'
        : undefined;
  const problemCode = baseProblem ?? schemaProblem ?? pairProblem;
  return problemCode === undefined ? undefined : describeApiReviewEnvProblem(problemCode);
}

/**
 * The api-review-env details are compile-time literals naming the two
 * variables and the rule only, never a value; the detail boundary would hide
 * the 25-character variable name as a token-shaped word, so a literal is
 * restored whole — the same rule the slot fix line follows (printed whole,
 * never shown with a hole).
 */
function apiReviewCheckLine(
  seatId: string,
  status: DoctorStatus,
  detail: string,
): DoctorLine {
  const bounded = line('seat', seatId, 'api-review-env', status, detail);
  return boundDoctorDetail(detail) === detail ? bounded : { ...bounded, detail };
}

async function singleSeatLines(
  seat: SeatModel,
  freeOff: boolean,
  probes: DoctorProbes,
  options: RunDoctorOptions,
): Promise<DoctorLine[]> {
  const lines: DoctorLine[] = [];
  if (isPaidNvidiaSeat(seat, freeOff)) {
    lines.push(
      line(
        'seat',
        seat.id,
        'nvidia-cost-class',
        'PASS',
        `warning: an nvidia/ model declared ${seat.costClass}; NVIDIA also serves free routes, so confirm this seat is the paid route`,
      ),
    );
  }
  if (freeOff && seat.costClass === 'free') {
    lines.push(
      line(
        'seat',
        seat.id,
        'free-tier',
        'PASS',
        'disabled: costClass free and policy.useFreeSeats is false; not probed',
      ),
    );
    return lines;
  }
  if (seat.tool === 'api') {
    // RMD-138: the environment check is not a probe, so it runs whether or
    // not seats are probed; a FAIL skips the seat probe entirely.
    const envProblem = apiReviewEnvProblem(options.env ?? {});
    lines.push(
      envProblem === undefined
        ? apiReviewCheckLine(
            seat.id,
            'PASS',
            `${API_REVIEW_BASE_URL_VAR} and ${API_REVIEW_SCHEMA_VAR} configured`,
          )
        : apiReviewCheckLine(seat.id, 'FAIL', envProblem),
    );
    if (envProblem !== undefined) {
      return lines;
    }
  }
  if (!options.probeSeats) {
    lines.push(
      line('seat', seat.id, 'probe', 'UNKNOWN', 'not probed (--probe-seats)'),
    );
    return lines;
  }
  const outcome = await safely(() => probes.seatProbe(seat as SeatModel));
  if (outcome === undefined) {
    lines.push(line('seat', seat.id, 'probe', 'UNKNOWN', 'seat probe failed'));
    return lines;
  }
  lines.push(
    line('seat', seat.id, 'probe', seatOutcomeStatus(outcome.outcome), outcome.reason),
  );
  return lines;
}

/** Seat lines: probed, or explicitly not probed. */
async function seatLines(
  model: FleetInstallationModel,
  probes: DoctorProbes,
  options: RunDoctorOptions,
): Promise<DoctorLine[]> {
  const lines: DoctorLine[] = [];
  const freeOff = model.policy?.useFreeSeats === false;
  for (const seat of model.seats ?? []) {
    lines.push(...(await singleSeatLines(seat, freeOff, probes, options)));
  }
  return lines;
}

async function resolveServerChecks(
  model: FleetInstallationModel,
  probes: DoctorProbes,
  probeServers: boolean,
  shells: ReadonlyMap<string, unknown>,
): Promise<{
  serverAnswers: Awaited<ReturnType<typeof serverLines>> | undefined;
  seatModelCheck: DoctorLine | undefined;
}> {
  if (!probeServers) {
    return { serverAnswers: undefined, seatModelCheck: undefined };
  }
  const serverAnswers = await serverLines(model, probes, shells);
  const seatModelCheck = seatModelLine(model, serverAnswers);
  return { serverAnswers, seatModelCheck };
}

/**
 * Run every doctor check over a loaded installation, in the order:
 * installation, routing, the seat model list, hosts and their roles, the
 * servers' answers, configured tools, credential files, the bundled runner
 * binary, the reviewed gh binary, the pinned build's freshness, then seats.
 * Each yielded line is one
 * check. The login-shell, host, server and tool stages run one after the
 * other; inside a stage up to four probe hosts are asked side by side, one
 * probe at a time on each, and the lines keep the order of the installation.
 * Every other probe runs in turn. The login-shell canary of every ssh host
 * is answered before anything else is probed. The server answers are computed before the `model-listed` line is
 * yielded (that line needs the union of the servers' model ids), but the
 * host lines are yielded before the server lines so every `host` line stays
 * together. When `options.probeServers` is `false`, server probing and the
 * `model-listed` check are skipped entirely.
 */
/**
 * PF4: seat-chain and reaper health. Nothing is printed for a healthy configuration. A chain with an
 * unavailable seat, or a worktree reaper that is off or unconfigured, is a PASS line whose detail starts
 * with `warning:` (the same shape as the gate-slot warning: visible, and the exit code stays 0); a chain
 * with no usable seat is a FAIL. Details carry seat ids and fixed reason codes only.
 */
function configHealthLines(result: DoctorableInstallation): DoctorLine[] {
  if (result.installation.schemaVersion !== 2) {
    return [];
  }
  const health = assessConfigHealth(result.model);
  const messages = configHealthMessages(health);
  return [
    ...messages.errors.map((message) => line('installation', 'chains', 'seat-chains', 'FAIL', message)),
    ...messages.warnings.map((message) =>
      line('installation', message.startsWith('worktree') ? 'reaper' : 'chains', message.startsWith('worktree') ? 'worktree-gc' : 'seat-chains', 'PASS', `warning: ${message}`),
    ),
  ];
}

export async function* runDoctor(
  result: DoctorableInstallation,
  probes: DoctorProbes,
  options: RunDoctorOptions,
): AsyncGenerator<DoctorLine> {
  const shells = await loginShellStates(result.model, probes);
  const probeServers = options.probeServers ?? true;
  const { serverAnswers, seatModelCheck } = await resolveServerChecks(
    result.model,
    probes,
    probeServers,
    shells,
  );
  const stages: Array<() => DoctorLine[] | Promise<DoctorLine[]>> = [
    () => installationLines(result, options.platform),
    () => configHealthLines(result),
    () => routingEnvLines(result, options.env),
    () => (seatModelCheck !== undefined ? [seatModelCheck] : []),
    () => hostLines(result.model, probes, shells),
    () => (serverAnswers !== undefined ? serverAnswers.lines : []),
    () => toolLines(result.model, probes, shells),
    () => credentialLines(result.model, probes),
    () => runnerBinaryLines(probes),
    () => ghBinaryLines(probes),
    () => pinnedBuildLines(probes),
    () => seatLines(result.model, probes, options),
  ];
  for (const stage of stages) {
    for (const doctorLine of await stage()) {
      yield doctorLine;
    }
  }
}

/** Control, separator and bidi characters that must never reach a doctor line. */
// eslint-disable-next-line no-control-regex
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/** Marker: the probe result could not be read safely. */
const UNREADABLE_RESULT = Symbol('unreadable-pinned-build-result');

interface PinnedBuildSnapshot {
  readonly pinnedCommit: unknown;
  readonly baseTipCommit: unknown;
  readonly behindCount: unknown;
  readonly installRootName: unknown;
}

/**
 * Copy every field of an untrusted pinned-build result once, so no later
 * read can run a hostile accessor. A non-object result, or any accessor that
 * throws, yields `UNREADABLE_RESULT`.
 */
function snapshotPinnedBuild(
  result: unknown,
): PinnedBuildSnapshot | null | typeof UNREADABLE_RESULT {
  if (result === undefined || result === null) {
    return null;
  }
  try {
    if (typeof result !== 'object') {
      return UNREADABLE_RESULT;
    }
    const record = result as Record<string, unknown>;
    return {
      pinnedCommit: record.pinnedCommit,
      baseTipCommit: record.baseTipCommit,
      behindCount: record.behindCount,
      installRootName: record.installRootName,
    };
  } catch {
    return UNREADABLE_RESULT;
  }
}

type PinnedBuildProbeRead =
  | { readonly ok: true; readonly probeFn: NonNullable<DoctorProbes['pinnedBuild']> }
  | { readonly ok: false; readonly lines: DoctorLine[] };

function pinnedBuildUnknown(detail: string): DoctorLine[] {
  return [line('installation', 'build', 'pinned-build', 'UNKNOWN', detail)];
}

function readPinnedBuildProbe(probes: DoctorProbes): PinnedBuildProbeRead {
  let probeFn: DoctorProbes['pinnedBuild'];
  try {
    probeFn = probes.pinnedBuild;
  } catch {
    // Even reading the port can throw (a hostile getter); that is a probe
    // failure, never a crash.
    return { ok: false, lines: pinnedBuildUnknown('pinned build probe failed') };
  }
  if (probeFn === undefined || typeof probeFn !== 'function') {
    return { ok: false, lines: pinnedBuildUnknown('pinned build probe not available') };
  }
  return { ok: true, probeFn };
}

/** `''` when absent, `undefined` when unreadable, else the printable suffix. */
function resolveInstallRootSuffix(installRootName: unknown): string | undefined {
  if (installRootName === undefined) {
    return '';
  }
  const rootName =
    typeof installRootName === 'string'
      ? installRootBasename(installRootName)
      : undefined;
  if (rootName === undefined || UNPRINTABLE.test(rootName)) {
    return undefined;
  }
  return rootName === '' ? '' : ` (install root ${rootName})`;
}

function isValidBehindCount(behind: unknown): behind is number {
  return typeof behind === 'number' && Number.isSafeInteger(behind) && behind >= 0;
}

function pinnedBuildVerdictLine(
  pinnedCommit: string,
  baseTipCommit: string,
  behind: unknown,
  rootSuffix: string,
): DoctorLine {
  if (pinnedCommit === baseTipCommit) {
    return line(
      'installation',
      'build',
      'pinned-build',
      'PASS',
      `pinned build matches base branch tip ${shortCommit(pinnedCommit)}${rootSuffix}`,
    );
  }
  if (!isValidBehindCount(behind)) {
    return line(
      'installation',
      'build',
      'pinned-build',
      'UNKNOWN',
      'commit distance between pinned build and base tip could not be determined',
    );
  }
  if (behind === 0) {
    // Not equal and not behind: the builds have diverged. Never a pass.
    return line(
      'installation',
      'build',
      'pinned-build',
      'UNKNOWN',
      `pinned build ${shortCommit(pinnedCommit)} and base tip ${shortCommit(baseTipCommit)} have diverged${rootSuffix}`,
    );
  }
  return line(
    'installation',
    'build',
    'pinned-build',
    'FAIL',
    `pinned build is ${behind} commit${behind === 1 ? '' : 's'} behind base branch tip ${shortCommit(baseTipCommit)}${rootSuffix}`,
  );
}

/**
 * The pinned-build freshness check: the installed build's commit against the
 * base branch tip. Pure: it consumes only the injected probe result — no
 * `git` subprocess, no filesystem access. Any unreadable field or failed
 * probe reports `UNKNOWN`, never `PASS`; a pinned build behind the tip is
 * `FAIL` with the commit distance.
 */
export async function pinnedBuildLines(probes: DoctorProbes): Promise<DoctorLine[]> {
  const read = readPinnedBuildProbe(probes);
  if (!read.ok) {
    return read.lines;
  }
  const { probeFn } = read;
  // The probe result is untrusted: every field is read inside `safely`, so a
  // throwing accessor (or a hostile `then`) is a probe failure, never a crash.
  const probe = await safely(async () => snapshotPinnedBuild(await probeFn()));
  if (probe === undefined || probe === null) {
    return pinnedBuildUnknown('pinned build probe failed');
  }
  if (probe === UNREADABLE_RESULT) {
    return pinnedBuildUnknown('pinned build probe result could not be read');
  }
  const pinnedCommit = normaliseCommit(probe.pinnedCommit);
  if (pinnedCommit === undefined) {
    return pinnedBuildUnknown('pinned build commit could not be read');
  }
  const baseTipCommit = normaliseCommit(probe.baseTipCommit);
  if (baseTipCommit === undefined) {
    return pinnedBuildUnknown('base branch tip commit could not be read');
  }
  const rootSuffix = resolveInstallRootSuffix(probe.installRootName);
  if (rootSuffix === undefined) {
    return pinnedBuildUnknown('pinned build install root name could not be read');
  }
  return [
    pinnedBuildVerdictLine(pinnedCommit, baseTipCommit, probe.behindCount, rootSuffix),
  ];
}

/**
 * The doctor exit code: `0` when every line passed, `1` when any line
 * failed or is unknown (the `AGENTS.md` contract; a usage error is `2` and
 * belongs to the CLI, not the engine).
 */
export function doctorExitCode(lines: readonly DoctorLine[]): 0 | 1 {
  return lines.filter((l) => l.check !== 'gate-sandbox-versions').every((l) => l.status === 'PASS') ? 0 : 1;
}
