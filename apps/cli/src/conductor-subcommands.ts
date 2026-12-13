/**
 * Registry of table-driven `fleet-v2 conductor <subcommand>` entries.
 *
 * A subcommand that validates its own arguments (and so must be reached
 * before the generic help shortcut) is added here as one entry instead of at
 * three separate sites in conductor.ts. Entries stay alphabetical by name.
 */
import type { FleetCliRuntime } from './composition.js';
import type { ConductorCliOptions } from './conductor.js';
import { passHealthCommand } from './conductor-pass-health.js';
import { releaseDueCommand } from './conductor-release-due.js';
import type { CliIo } from './index.js';

export interface ConductorSubcommand {
  readonly name: string;
  /** Usage lines for CONDUCTOR_HELP, without the leading `fleet-v2 conductor ` indent. */
  readonly usage: readonly string[];
  /** Explanatory paragraph(s) for CONDUCTOR_HELP, without surrounding blank lines. */
  readonly help: string;
  readonly run: (
    argv: readonly string[],
    io: CliIo,
    runtime: FleetCliRuntime,
    options: ConductorCliOptions,
  ) => Promise<number>;
}

export const CONDUCTOR_SUBCOMMANDS: readonly ConductorSubcommand[] = [
  {
    name: 'pass-health',
    usage: ['fleet-v2 conductor pass-health [--max-age-minutes <n>]'],
    help: `conductor pass-health is read-only: it reads the recorded pass outcomes and prints
one JSON document, exits 0 when a pass inside the window (default 30 minutes)
succeeded, 1 when every recent pass failed, none is recent or the evidence is missing,
unreadable, stale or dated in the future, and 2 on a usage error. It writes
nothing and takes no lock.`,
    run: (argv, io, runtime, options) => passHealthCommand(argv, io, runtime, options),
  },
  {
    name: 'release-due',
    usage: ['fleet-v2 conductor release-due [--checkout <abs>] [--min-interval-minutes <n>]'],
    help: `conductor release-due is read-only: it prints one JSON document, exits 0 when a
release is due, 1 when it is not due and 2 on a usage error, and never
releases, restarts or writes a lock. It never fetches; fetch origin/main in
the checkout first.`,
    run: (argv, io, runtime, options) => releaseDueCommand(argv, io, runtime, options),
  },
];

export function findConductorSubcommand(name: string): ConductorSubcommand | undefined {
  return CONDUCTOR_SUBCOMMANDS.find((entry) => entry.name === name);
}

/** The table's usage lines, each prefixed with the help block's continuation indent. */
export function conductorSubcommandUsageLines(): string {
  return CONDUCTOR_SUBCOMMANDS.flatMap((entry) => entry.usage.map((line) => `       ${line}`)).join('\n');
}

export function conductorSubcommandHelpText(): string {
  return CONDUCTOR_SUBCOMMANDS.map((entry) => entry.help).join('\n\n');
}
