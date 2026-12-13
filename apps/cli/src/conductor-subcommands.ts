/**
 * Registry of table-driven `fleet-v2 conductor <subcommand>` entries.
 *
 * A subcommand that validates its own arguments (and so must be reached
 * before the generic help shortcut) is added here as one entry instead of at
 * three separate sites in conductor.ts. Entries stay alphabetical by name.
 */
import type { FleetCliRuntime } from './composition.js';
import type { ConductorCliOptions } from './conductor.js';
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
