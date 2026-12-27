/**
 * RunnerPreflightAdapter (C4) implements RunnerPreflightPort over the installation's lane-runner hosts.
 * One pair is one candidate host with its declared runner kind. A probe holds no slot and dispatches
 * nothing; it runs three checks in order and answers with the first that fails:
 *
 *  - `endpoint`: the runner endpoint answers (the host's tunnel is up; `endpointUp` is true for a host that needs none);
 *  - `cli`: the runner CLI loads, for the kinds that have one (`agy`: `--check` of the script a dispatch starts; `cliLoads` is absent for `opencode`);
 *  - `reserve`: the host's held reservations fit its lane budget (no more than `maxLanes`).
 *
 * The CLI check goes through the host's own command executor, never a local spawn. Every check failure or
 * throw is a failed check, never an exception.
 *
 * The CLI check of an agy host is a login on it, and a login there shows as a lane process to the host's
 * guard. So an agy pair is not probed while one of its slots is reserved, nor, on the periodic pass, while
 * no agy seat is turned on. Such an answer is `skipped`: neither a pass nor a failure.
 */
import type { ReserveExecutionCapacityCandidateHost } from '../../application/ports/in/ReserveExecutionCapacityPort.in-port.js';
import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ExecutionJournalPort } from '../../application/ports/out/ExecutionJournalPort.out-port.js';
import type { RunnerPreflightPort } from '../../application/ports/out/RunnerPreflightPort.out-port.js';
import type {
  PreflightPurpose,
  PreflightSkip,
  PreflightVerdict,
  RunnerPair,
} from '../../domain/runner-preflight.js';
import { agyRunBinOf } from './AgyRunnerAdapter.adapter.js';

export interface RunnerPreflightAdapterOptions {
  readonly hosts: () => readonly ReserveExecutionCapacityCandidateHost[];
  /** Whether the host's runner endpoint answers (its tunnel is up). A host that needs no tunnel is always up. */
  readonly endpointUp: (hostName: string) => boolean | Promise<boolean>;
  readonly executionJournal: Pick<ExecutionJournalPort, 'listActiveReservations'>;
  /** The command executor of a named host, or null when there is none. Absent: the CLI check is skipped. */
  readonly executorForHost?: (hostName: string) => CommandExecutorPort | null;
  /** The agy-run script path on the lane host; absent, the path a dispatch would start (`agyRunBinOf`). */
  readonly agyRunBin?: string;
  /** Bound of the CLI check's own command, in milliseconds. */
  readonly cliTimeoutMs?: number;
  /**
   * Whether any seat that is turned on would run on an agy lane host now. The CLI check of an agy
   * host logs in to it, so the periodic pass leaves it out while this is false. Absent: always true.
   */
  readonly agySeatActive?: () => boolean;
}

const DEFAULT_CLI_TIMEOUT_MS = 4_000;

export class RunnerPreflightAdapter implements RunnerPreflightPort {
  constructor(private readonly options: RunnerPreflightAdapterOptions) {}

  pairs(): readonly RunnerPair[] {
    return this.options.hosts().map((host) => ({ host: host.name, kind: host.kind }));
  }

  async probe(pair: RunnerPair, purpose: PreflightPurpose = 'pass'): Promise<PreflightVerdict> {
    const host = this.options.hosts().find((candidate) => candidate.name === pair.host && candidate.kind === pair.kind);
    if (host === undefined) {
      return { ok: false, check: 'endpoint' };
    }
    if (!(await this.safely(() => this.options.endpointUp(host.name)))) {
      return { ok: false, check: 'endpoint' };
    }
    if (host.kind === 'agy') {
      const skipped = await this.agySkip(host.name, purpose);
      if (skipped !== null) {
        return { ok: false, skipped };
      }
      if (!(await this.safely(() => this.agyCliLoads(host.name)))) {
        return { ok: false, check: 'cli' };
      }
    }
    if (!(await this.safely(() => this.reserveConsistent(host)))) {
      return { ok: false, check: 'reserve' };
    }
    return { ok: true };
  }

  private async safely(check: () => boolean | Promise<boolean>): Promise<boolean> {
    try {
      return (await check()) === true;
    } catch {
      return false;
    }
  }

  /** Why an agy host is not to be logged in to now, or null. A read that fails skips nothing. */
  private async agySkip(hostName: string, purpose: PreflightPurpose): Promise<PreflightSkip | null> {
    // An admission is asking for this pair by name, so only the periodic pass asks whether a seat wants it.
    if (purpose === 'pass' && this.options.agySeatActive !== undefined) {
      try {
        if (this.options.agySeatActive() === false) return 'no-active-seat';
      } catch {
        // Unknown: probe as usual.
      }
    }
    const reserved = await this.safely(async () =>
      (await this.options.executionJournal.listActiveReservations()).some(
        (reservation) => reservation.held && reservation.hostName === hostName,
      ),
    );
    return reserved ? 'reserved' : null;
  }

  private async agyCliLoads(hostName: string): Promise<boolean> {
    if (this.options.executorForHost === undefined) {
      return true;
    }
    const executor = this.options.executorForHost(hostName);
    if (executor === null) {
      return false;
    }
    const result = await executor.run([agyRunBinOf(this.options.agyRunBin), '--check'], {
      timeoutMs: this.options.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
    });
    return result.exitCode === 0;
  }

  private async reserveConsistent(host: ReserveExecutionCapacityCandidateHost): Promise<boolean> {
    const held = (await this.options.executionJournal.listActiveReservations()).filter(
      (reservation) => reservation.held && reservation.hostName === host.name,
    );
    const budget = Math.max(1, host.maxLanes ?? 1);
    return held.length <= budget;
  }
}
