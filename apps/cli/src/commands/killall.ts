/**
 * `fleet-v2 killall` (lane KA2 + KA3a): the KILLALL control over the merge
 * train and the lane servers (plan §6). One command writes the killall halt
 * marker by its own record, pauses the merge train by a record beside the
 * verification pause, asks the stop agent (KA3, in another repository;
 * unavailable here) to force-stop every running lane, and prints the
 * validated stop report with the drill status ("stop not drilled" until a
 * matching passing drill record exists). `--lift` clears the train pause then
 * the marker, fail closed. `--drill` runs the live drill on scratch state
 * only, behind a typed word at an interactive terminal (D-KA8); the live
 * stop agent and drill runner are unbuilt, so an authorized drill returns
 * `stop-agent-unavailable` without a fake-agent pass. All I/O goes through
 * the injected `CliIo` and terminal; no value, path or payload is ever
 * echoed, and every adapter call's exceptions are converted to fixed reason
 * codes here rather than reaching the CLI's generic error handler.
 */

import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';

import {
  KillallDrillRecordAdapter,
  KillallHaltMarkerAdapter,
  KillallStopAgentUnavailableAdapter,
  KillallTrainPauseAdapter,
  deriveKillallDrillStatus,
  killallStopReportConfirmed,
  readKillallStopReportRecord,
  type KillallDrillStatus,
  type KillallHaltMarkerPort,
  type KillallStopAgentPort,
  type KillallStopReportRecord,
  type KillallTrainPausePort,
} from '@fleet/work-execution';

import type { CliIo } from '../index.js';

/** The interactive terminal the typed-word check (D-KA8) reads; tests inject a fake. */
export interface KillallCliTerminal {
  readonly isTTY: boolean;
  readonly readLine: () => Promise<string | null>;
}

/** The default terminal: one line from stdin when it is a TTY. */
function defaultTerminal(): KillallCliTerminal {
  return {
    isTTY: process.stdin.isTTY === true,
    readLine: async () => {
      const rl = createInterface({ input: process.stdin });
      try {
        return await rl.question('');
      } finally {
        rl.close();
      }
    },
  };
}

export interface KillallCliOptions {
  /** Clock override for tests; production uses the system clock. */
  readonly now?: () => string;
  /** The resolved state directory (`--state-dir` / `FLEET_STATE_DIR`); undefined = not durable. */
  readonly stateDir?: string;
  /** The stop agent port; tests inject a fake, production gets the unavailable adapter. */
  readonly stopAgent?: KillallStopAgentPort;
  /** The interactive terminal; tests inject a fake, production reads stdin. */
  readonly terminal?: KillallCliTerminal;
  /** The stop path version a drill record must match; production default 'v1'. */
  readonly stopPathVersion?: string;
}

export const KILLALL_HELP = `Usage: fleet-v2 killall [--lift] | [--drill --scratch-state-dir <path> [--stop-path-version <version>]]

Stop every running lane, pause the merge train and set the killall halt marker
(plan §6): one record marks the killall halt, another pauses the train by its
own record beside the verification pause, and the stop agent (KA3) force-stops
every running lane and reports each confirmed or unconfirmed; the report lists
the train separately. --lift clears the train pause then the marker, fail
closed; it is the only way to lift a killall halt.
--drill runs the live drill on scratch state only, never on real lanes: it
needs a scratch state directory distinct from the real one and a typed word at
an interactive terminal (D-KA8); the owner starts it each time.
Exit codes: 0 completed (halt: marker, train pause and every lane sweep
confirmed; lift: pause and marker cleared), 1 refused/blocked/unknown/
unconfirmed, 2 usage error.`;

/** A fixed refusal document, printed on a failed write; never an echo. */
function refusal(reason: string): { readonly outcome: 'refused'; readonly reason: string } {
  return { outcome: 'refused', reason };
}

/** The current time: the injected clock, or the system clock. */
function nowIso(options: KillallCliOptions): string {
  return options.now !== undefined ? options.now() : new Date().toISOString();
}

/**
 * The drill status of a state directory, read read-only: never throws, never
 * guesses. A missing, unreadable, failed or version-mismatched record is
 * always "stop not drilled".
 */
async function drillStatusOf(stateDir: string, stopPathVersion: string): Promise<KillallDrillStatus> {
  const drillRecord = new KillallDrillRecordAdapter({ stateDir, readOnly: true });
  let read: Awaited<ReturnType<KillallDrillRecordAdapter['read']>>;
  try {
    read = await drillRecord.read();
  } catch {
    return { status: 'stop-not-drilled', label: 'stop not drilled', reason: 'unreadable' };
  }
  if (read.status === 'present') {
    return deriveKillallDrillStatus(read.record, stopPathVersion);
  }
  return deriveKillallDrillStatus(read.status === 'unreadable' ? 'unreadable' : null, stopPathVersion);
}

/** The drill-status JSON fields: the label, plus date and version when drilled. */
function drillStatusFields(status: KillallDrillStatus): Record<string, unknown> {
  return {
    drillStatus: status.label,
    ...(status.status === 'drilled'
      ? { drillDrilledAtIso: status.drilledAtIso, drillStopPathVersion: status.stopPathVersion }
      : {}),
  };
}

/**
 * The halt flow (plan §6: marker first, then the train pause, then the stop
 * agent, then the report). Any earlier failure stops the sequence and exits 1.
 */
async function haltFlow(
  io: CliIo,
  options: KillallCliOptions,
  haltMarker: KillallHaltMarkerPort,
  trainPause: KillallTrainPausePort,
  stopAgent: KillallStopAgentPort,
): Promise<number> {
  // (a) The marker first, with a fresh clock.
  let markerSet: Awaited<ReturnType<KillallHaltMarkerPort['set']>>;
  try {
    markerSet = await haltMarker.set({ halted: true, nowIso: nowIso(options) });
  } catch {
    io.stdout(`${JSON.stringify(refusal('marker-write-failed'))}\n`);
    return 1;
  }
  if (markerSet.outcome === 'refused') {
    io.stdout(`${JSON.stringify(markerSet)}\n`);
    return 1;
  }
  const haltedAtIso = markerSet.record.changedAtIso;

  // (b) The train pause next, with its own fresh clock.
  let pauseSet: Awaited<ReturnType<KillallTrainPausePort['set']>>;
  try {
    pauseSet = await trainPause.set({ paused: true, nowIso: nowIso(options) });
  } catch {
    io.stdout(`${JSON.stringify(refusal('pause-write-failed'))}\n`);
    return 1;
  }
  if (pauseSet.outcome === 'refused') {
    io.stdout(`${JSON.stringify(pauseSet)}\n`);
    return 1;
  }

  // (c) Ask the stop agent with the already-recorded marker time.
  let agent: Awaited<ReturnType<KillallStopAgentPort['stop']>>;
  try {
    agent = await stopAgent.stop({ haltedAtIso });
  } catch {
    agent = { ok: false, reason: 'transport-error' };
  }
  if (!agent.ok) {
    const report: KillallStopReportRecord = {
      version: 1,
      haltedAtIso,
      marker: 'halted',
      cleanSweeps: 0,
      lanes: [],
      train: { paused: true, acknowledged: false, unconfirmedReason: 'sweep-unreachable' },
    };
    const drillStatus = await drillStatusOf(
      options.stateDir as string,
      options.stopPathVersion ?? 'v1',
    );
    io.stdout(`${JSON.stringify({ ...report, ...drillStatusFields(drillStatus) })}\n`);
    return 1;
  }

  // (d) Validate the agent's raw payload; a malformed payload is fixed text, never the payload.
  const read = readKillallStopReportRecord(agent.payload);
  if (!read.ok) {
    io.stdout(`${JSON.stringify(refusal('stop agent report unreadable'))}\n`);
    return 1;
  }
  const haltedMatches = read.record.haltedAtIso === haltedAtIso;
  const confirmed = haltedMatches && killallStopReportConfirmed(read.record, haltedAtIso);
  const unconfirmedReason = !haltedMatches ? 'halted-at-mismatch' : undefined;
  const drillStatus = await drillStatusOf(
    options.stateDir as string,
    options.stopPathVersion ?? 'v1',
  );
  io.stdout(
    `${JSON.stringify({
      outcome: 'completed',
      marker: 'halted',
      train: pauseSet.record,
      report: read.record,
      confirmed,
      ...drillStatusFields(drillStatus),
      ...(unconfirmedReason !== undefined
        ? { unconfirmedReason, reason: unconfirmedReason }
        : {}),
    })}\n`,
  );
  return confirmed ? 0 : 1;
}

/** The lift flow: clear the train pause, then the marker; a refusal leaves it halted. */
async function liftFlow(
  io: CliIo,
  options: KillallCliOptions,
  haltMarker: KillallHaltMarkerPort,
  trainPause: KillallTrainPausePort,
): Promise<number> {
  // (a) Clear the train pause first, with a fresh clock.
  let pauseSet: Awaited<ReturnType<KillallTrainPausePort['set']>>;
  try {
    pauseSet = await trainPause.set({ paused: false, nowIso: nowIso(options) });
  } catch {
    io.stdout(`${JSON.stringify(refusal('pause-write-failed'))}\n`);
    return 1;
  }
  if (pauseSet.outcome === 'refused') {
    io.stdout(`${JSON.stringify(pauseSet)}\n`);
    return 1;
  }

  // (b) Then clear the marker, with its own fresh clock.
  let markerSet: Awaited<ReturnType<KillallHaltMarkerPort['set']>>;
  try {
    markerSet = await haltMarker.set({ halted: false, nowIso: nowIso(options) });
  } catch {
    io.stdout(`${JSON.stringify(refusal('marker-write-failed'))}\n`);
    return 1;
  }
  if (markerSet.outcome === 'refused') {
    io.stdout(`${JSON.stringify(markerSet)}\n`);
    return 1;
  }

  io.stdout(`${JSON.stringify({ outcome: 'completed', marker: 'clear', train: 'clear' })}\n`);
  return 0;
}

/**
 * The drill flow (KA3a, plan §6 "Live drill", D-KA8): scratch state only, a
 * typed word at an interactive terminal, and the owner starts it each time.
 * Because KA3-2/KA3-3 (the live stop agent and drill runner) are unbuilt, an
 * authorized drill returns `stop-agent-unavailable` without a fake-agent pass
 * and without writing any drill record.
 */
async function drillFlow(
  io: CliIo,
  options: KillallCliOptions,
  drill: { readonly scratchStateDir: string; readonly stopPathVersion?: string },
): Promise<number> {
  const stateDir = options.stateDir;
  if (stateDir === undefined || stateDir.trim() === '') {
    io.stderr('killall requires a durable state directory\n');
    return 2;
  }
  if (drill.scratchStateDir.trim() === '' || resolve(drill.scratchStateDir) === resolve(stateDir)) {
    io.stderr(`${KILLALL_HELP}\n`);
    return 2;
  }
  const terminal = options.terminal ?? defaultTerminal();
  if (!terminal.isTTY) {
    io.stdout(`${JSON.stringify({ outcome: 'refused', reason: 'terminal-required' })}\n`);
    return 1;
  }
  io.stderr('Type DRILL to authorize live drill on scratch state: ');
  const answer = await terminal.readLine();
  if ((answer ?? '').trim() !== 'DRILL') {
    io.stdout(`${JSON.stringify({ outcome: 'refused', reason: 'owner-authorization-required' })}\n`);
    return 1;
  }
  io.stdout(
    `${JSON.stringify({
      outcome: 'unavailable',
      reason: 'stop-agent-unavailable',
      drillStatus: 'stop not drilled',
    })}\n`,
  );
  return 1;
}

/** The `--drill` arguments after the mode word, or null for an unknown flag. */
function parseDrillArgs(
  argv: readonly string[],
): { readonly scratchStateDir: string; readonly stopPathVersion?: string } | null {
  let scratchStateDir: string | undefined;
  let stopPathVersion: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const word = argv[i];
    if (word === '--scratch-state-dir') {
      const value = argv[i + 1];
      if (value === undefined) {
        return null;
      }
      scratchStateDir = value;
      i += 1;
      continue;
    }
    if (word === '--stop-path-version') {
      const value = argv[i + 1];
      if (value === undefined) {
        return null;
      }
      stopPathVersion = value;
      i += 1;
      continue;
    }
    return null;
  }
  if (scratchStateDir === undefined) {
    return null;
  }
  return { scratchStateDir, ...(stopPathVersion !== undefined ? { stopPathVersion } : {}) };
}

/**
 * `fleet-v2 killall` dispatch. `argv` holds everything after the `killall`
 * group word: nothing (halt), `--lift`, or `--drill --scratch-state-dir <path>
 * [--stop-path-version <version>]`; anything else is a usage error.
 */
export async function killallCommand(
  argv: readonly string[],
  io: CliIo,
  options: KillallCliOptions = {},
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    io.stdout(`${KILLALL_HELP}\n`);
    return 0;
  }
  if (argv[0] === '--drill') {
    const drill = parseDrillArgs(argv.slice(1));
    if (drill === null) {
      io.stderr(`${KILLALL_HELP}\n`);
      return 2;
    }
    return drillFlow(io, options, drill);
  }
  const lift = argv.length === 1 && argv[0] === '--lift';
  if (argv.length > 0 && !lift) {
    io.stderr(`${KILLALL_HELP}\n`);
    return 2;
  }
  if (options.stateDir === undefined || options.stateDir.trim() === '') {
    io.stderr('killall requires a durable state directory\n');
    return 2;
  }
  const haltMarker = new KillallHaltMarkerAdapter({ stateDir: options.stateDir });
  const trainPause = new KillallTrainPauseAdapter({ stateDir: options.stateDir });
  const stopAgent = options.stopAgent ?? new KillallStopAgentUnavailableAdapter();
  if (lift) {
    return liftFlow(io, options, haltMarker, trainPause);
  }
  return haltFlow(io, options, haltMarker, trainPause, stopAgent);
}
