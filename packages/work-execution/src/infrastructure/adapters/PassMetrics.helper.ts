/**
 * PF3: conductor pass metrics, written as a Prometheus text file
 * (`conductor-pass-metrics.prom`, replaced atomically after each pass) for a
 * node-exporter textfile collector. Counters and the histogram count from
 * process start, as Prometheus expects. Never throws: a failed write reports
 * `false` and the pass goes on.
 *
 * - `pass_duration_seconds`: histogram of whole-pass wall time.
 * - `remote_calls_total{phase}`: remote executor calls by phase.
 * - `pass_phase_seconds_total{phase}`: time spent by phase.
 * - `forge_calls_total{phase}`: GitHub commands started by phase.
 */

import { join } from 'node:path';

import { CONDUCTOR_PASS_PHASES, type ConductorPassTiming } from '../../domain/conductor-pass-timing.js';
import { writeBytesAtomically } from './file-store.js';

export const PASS_DURATION_BUCKETS_SECONDS: readonly number[] = [5, 15, 30, 60, 120, 300, 600, 900, 1800];
export const PASS_METRICS_FILE_NAME = 'conductor-pass-metrics.prom';

export class PassMetrics {
  private readonly bucketCounts: number[] = PASS_DURATION_BUCKETS_SECONDS.map(() => 0);
  private count = 0;
  private sumSeconds = 0;
  private readonly calls = new Map<string, number>();
  private readonly phaseSeconds = new Map<string, number>();
  private readonly forgeCalls = new Map<string, number>();

  constructor(private readonly stateDir?: string) {}

  observe(timing: ConductorPassTiming): void {
    const seconds = timing.durationMs / 1000;
    this.count += 1;
    this.sumSeconds += seconds;
    PASS_DURATION_BUCKETS_SECONDS.forEach((le, i) => {
      if (seconds <= le) {
        this.bucketCounts[i] = (this.bucketCounts[i] ?? 0) + 1;
      }
    });
    for (const phase of timing.phases) {
      this.calls.set(phase.phase, (this.calls.get(phase.phase) ?? 0) + phase.remoteCalls);
      this.phaseSeconds.set(phase.phase, (this.phaseSeconds.get(phase.phase) ?? 0) + phase.ms / 1000);
      this.forgeCalls.set(phase.phase, (this.forgeCalls.get(phase.phase) ?? 0) + (phase.forgeCalls ?? 0));
    }
  }

  render(): string {
    const lines: string[] = [
      '# HELP pass_duration_seconds Conductor pass wall time.',
      '# TYPE pass_duration_seconds histogram',
    ];
    PASS_DURATION_BUCKETS_SECONDS.forEach((le, i) => {
      lines.push(`pass_duration_seconds_bucket{le="${le}"} ${this.bucketCounts[i] ?? 0}`);
    });
    lines.push(`pass_duration_seconds_bucket{le="+Inf"} ${this.count}`);
    lines.push(`pass_duration_seconds_sum ${this.sumSeconds}`);
    lines.push(`pass_duration_seconds_count ${this.count}`);
    lines.push('# HELP remote_calls_total Remote executor calls by conductor pass phase.');
    lines.push('# TYPE remote_calls_total counter');
    for (const phase of CONDUCTOR_PASS_PHASES) {
      lines.push(`remote_calls_total{phase="${phase}"} ${this.calls.get(phase) ?? 0}`);
    }
    lines.push('# HELP pass_phase_seconds_total Time spent by conductor pass phase.');
    lines.push('# TYPE pass_phase_seconds_total counter');
    for (const phase of CONDUCTOR_PASS_PHASES) {
      lines.push(`pass_phase_seconds_total{phase="${phase}"} ${this.phaseSeconds.get(phase) ?? 0}`);
    }
    lines.push('# HELP forge_calls_total GitHub commands started by conductor pass phase.');
    lines.push('# TYPE forge_calls_total counter');
    for (const phase of CONDUCTOR_PASS_PHASES) {
      lines.push(`forge_calls_total{phase="${phase}"} ${this.forgeCalls.get(phase) ?? 0}`);
    }
    return `${lines.join('\n')}\n`;
  }

  /** Observes one pass and rewrites the file; false when there is no state directory or the write failed. */
  async record(timing: ConductorPassTiming): Promise<boolean> {
    this.observe(timing);
    if (this.stateDir === undefined) {
      return false;
    }
    try {
      await writeBytesAtomically(join(this.stateDir, PASS_METRICS_FILE_NAME), Buffer.from(this.render(), 'utf8'));
      return true;
    } catch {
      return false;
    }
  }
}
