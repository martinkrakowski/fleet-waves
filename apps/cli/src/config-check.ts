/**
 * `fleet-v2 config check <file>`: validate one candidate installation file
 * through the same load path the conductor uses (`loadInstallation` with an
 * explicit `file`). Read-only: it composes no runtime, takes no lock, opens
 * no connection and writes nothing. It prints the verdict and the loader's
 * own error lines only, never the file's contents.
 */

import { loadInstallation } from '@fleet/installation';

import type { CliIo } from './index.js';

export const CONFIG_CHECK_HELP = `Usage: fleet-v2 config check <file>
  config check <file>   validate one candidate installation file through the conductor's own load path; read-only: prints the verdict and the loader's own error lines, never the file contents
Drain: the supported drain is the existing runner 'projects' restriction: hosts.<name>.runner.projects is accepted only on an opencode runner, as a non-empty array of at most 64 project ids, each lowercase letters, digits or hyphen, without duplicates; it is refused on an agy runner.
Exit codes: 0 valid (warnings printed), 1 invalid, unreadable or untrusted file, 2 usage error.`;

export interface ConfigCheckCliOptions {
  /** The environment the loader reads; defaults to the process environment. */
  readonly env?: Record<string, string | undefined>;
  /** Replaces the installation loader (tests only). */
  readonly loadInstallation?: typeof loadInstallation;
}

const HELP_TOKENS: readonly string[] = ['help', '--help', '-h'];

/** True when argv asks for help; never throws. */
export function configCheckHelpRequested(argv: readonly string[]): boolean {
  try {
    if (!Array.isArray(argv) || argv.length === 0) return false;
    const first: unknown = argv[0];
    if (typeof first !== 'string') return false;
    if (HELP_TOKENS.includes(first)) return true;
    return first === 'check' && argv.length === 2 && (argv[1] === '--help' || argv[1] === '-h');
  } catch {
    return false;
  }
}

function usage(io: CliIo): number {
  io.stderr(`Invalid config arguments\n${CONFIG_CHECK_HELP}\n`);
  return 2;
}

export async function configCheckCommand(
  argv: readonly string[],
  io: CliIo,
  options: ConfigCheckCliOptions = {},
): Promise<number> {
  if (configCheckHelpRequested(argv)) {
    io.stdout(`${CONFIG_CHECK_HELP}\n`);
    return 0;
  }
  // Exactly one positional file after `check`; any other shape, including a
  // flag, is a usage error and nothing is loaded.
  if (
    argv.length !== 2 ||
    argv[0] !== 'check' ||
    typeof argv[1] !== 'string' ||
    argv[1].startsWith('-')
  ) {
    return usage(io);
  }
  const loader = options.loadInstallation ?? loadInstallation;
  const result = loader({
    file: argv[1],
    ...(options.env !== undefined ? { env: options.env } : {}),
  });
  if (result.status === 'loaded') {
    io.stdout('config check: ok\n');
    for (const warning of result.warnings) {
      io.stdout(`${warning}\n`);
    }
    return 0;
  }
  if (result.status === 'absent') {
    // No file found: never read as valid.
    io.stderr('config check: no installation file\n');
    return 1;
  }
  for (const error of result.errors) {
    io.stderr(`${error}\n`);
  }
  return 1;
}
