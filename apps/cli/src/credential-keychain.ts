/**
 * One access token per server address in the operating system's keychain:
 * `security` on macOS, `secret-tool` on Linux. The secret reaches the helper
 * through standard input only, and nothing the helper prints is returned except
 * a stored value of the accepted shape.
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';

const SERVICE = 'fleet-v2';
const HELPER_TIMEOUT_MS = 10_000;
const HELPER_MAX_OUTPUT_BYTES = 4096;
const HELPER_ENV_NAMES = ['HOME', 'LANG', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] as const;

const ACCOUNT_MAX_LENGTH = 300;
const ACCOUNT_CHARACTERS = /^[a-z0-9.:/[\]-]+$/;
const SECRET_SHAPE = /^[A-Za-z0-9_-]{32,128}$/;

/** What the helper answered; `null` when it did not end by itself within the limits. */
export type HelperResult = {
  readonly code: number;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
} | null;

export type HelperRun = (file: string, args: readonly string[], stdin: string) => Promise<HelperResult>;

export type KeychainRefusal = {
  readonly ok: false;
  /** `not-removed`: the entry may still be stored. */
  readonly reason: 'invalid-input' | 'keychain-unavailable' | 'keychain-error' | 'not-found' | 'not-removed';
};

export interface CredentialKeychain {
  store(account: string, secret: string): Promise<{ readonly ok: true } | KeychainRefusal>;
  read(account: string): Promise<{ readonly ok: true; readonly secret: string } | KeychainRefusal>;
  remove(account: string): Promise<{ readonly ok: true } | KeychainRefusal>;
}

interface HelperCommand {
  readonly args: readonly string[];
  readonly stdin: string;
}

interface Helper {
  readonly file: string;
  store(account: string, secret: string): HelperCommand;
  read(account: string): HelperCommand;
  remove(account: string): HelperCommand;
  isNoEntry(result: NonNullable<HelperResult>): boolean;
  /** The call made after a removal, and the only answer that shows no entry is left. */
  verify(account: string): HelperCommand;
  isGone(result: NonNullable<HelperResult>): boolean;
}

const MAC_HELPER: Helper = {
  file: '/usr/bin/security',
  // Both values were checked first, so the command line needs no quoting.
  store: (account, secret) => ({
    args: ['-i'],
    stdin: `add-generic-password -U -s ${SERVICE} -a ${account} -w ${secret}\n`,
  }),
  read: (account) => ({ args: ['find-generic-password', '-s', SERVICE, '-a', account, '-w'], stdin: '' }),
  remove: (account) => ({ args: ['delete-generic-password', '-s', SERVICE, '-a', account], stdin: '' }),
  isNoEntry: (result) => result.code === 44,
  verify: (account) => MAC_HELPER.read(account),
  isGone: (result) => result.code === 44,
};

const LINUX_HELPER: Helper = {
  file: '/usr/bin/secret-tool',
  store: (account, secret) => ({
    args: ['store', `--label=${SERVICE}`, 'service', SERVICE, 'account', account],
    stdin: secret,
  }),
  read: (account) => ({ args: ['lookup', 'service', SERVICE, 'account', account], stdin: '' }),
  remove: (account) => ({ args: ['clear', 'service', SERVICE, 'account', account], stdin: '' }),
  // The same code is used when the keychain cannot be reached, which also prints.
  isNoEntry: (result) => result.code === 1 && result.stdout.length === 0 && result.stderr.length === 0,
  // A lookup is silent for a locked entry too; a search without unlocking still lists it.
  verify: (account) => ({ args: ['search', '--all', 'service', SERVICE, 'account', account], stdin: '' }),
  isGone: (result) => result.code === 0 && result.stdout.length === 0 && result.stderr.length === 0,
};

function helperFor(platform: string): Helper | undefined {
  if (platform === 'darwin') return MAC_HELPER;
  return platform === 'linux' ? LINUX_HELPER : undefined;
}

function helperEnvironment(source: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const name of HELPER_ENV_NAMES) {
    const value = source[name];
    if (value !== undefined) environment[name] = value;
  }
  return environment;
}

export interface HelperRunOptions {
  readonly source?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
}

/** Starts exactly the given path, without a shell, under a time and an output limit. */
export function createHelperRun(options: HelperRunOptions = {}): HelperRun {
  const { source = process.env, timeoutMs = HELPER_TIMEOUT_MS } = options;
  return (file, args, stdin) =>
    new Promise((resolve) => {
      const child = spawn(file, [...args], { env: helperEnvironment(source), shell: false });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let total = 0;
      const finish = (result: HelperResult): void => {
        clearTimeout(timer);
        resolve(result);
      };
      const stop = (): void => {
        child.kill('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
        finish(null);
      };
      // Listened for first: a helper that could not be started reports it here.
      child.on('error', () => resolve(null));
      // With no descriptors left the child has no streams at all.
      if (!child.stdin || !child.stdout || !child.stderr) {
        resolve(null);
        return;
      }
      const timer = setTimeout(stop, timeoutMs);
      const collect = (into: Buffer[]) => (chunk: Buffer): void => {
        total += chunk.length;
        if (total > HELPER_MAX_OUTPUT_BYTES) stop();
        else into.push(chunk);
      };
      child.stdout.on('data', collect(stdout));
      child.stderr.on('data', collect(stderr));
      child.on('error', () => finish(null));
      child.on('close', (code) => {
        finish(code === null ? null : { code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
      });
      // A helper that ends without reading its input is judged by its exit code.
      child.stdin.on('error', () => undefined);
      child.stdin.end(stdin);
    });
}

function isExecutableFile(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

// `typeof` and the length come first: no object is read or turned into text.
function isAccount(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > ACCOUNT_MAX_LENGTH) return false;
  if (!ACCOUNT_CHARACTERS.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.origin !== value) return false;
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname));
}

// Takes the host name of a parsed URL, where an IPv4 address is already four decimal parts.
function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

function isSecret(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && SECRET_SHAPE.test(value);
}

function refused(reason: KeychainRefusal['reason']): KeychainRefusal {
  return { ok: false, reason };
}

const pending = new Map<string, Promise<unknown>>();

/**
 * Runs one change of an account's entry after the earlier ones in this process,
 * so the read-back of one never sees, or removes, what another wrote.
 */
function inTurn<T>(account: string, work: () => Promise<T>): Promise<T> {
  const turn = (pending.get(account) ?? Promise.resolve()).then(work);
  const settled: Promise<void> = turn
    .catch(() => undefined)
    .then(() => {
      if (pending.get(account) === settled) pending.delete(account);
    });
  pending.set(account, settled);
  return turn;
}

export interface CredentialKeychainDeps {
  readonly platform?: string;
  readonly run?: HelperRun;
  readonly isExecutable?: (file: string) => boolean;
}

export function createCredentialKeychain(deps: CredentialKeychainDeps = {}): CredentialKeychain {
  const { platform = process.platform, run = createHelperRun(), isExecutable = isExecutableFile } = deps;
  const helper = helperFor(platform);

  /** One helper call: its answer when it exited, else the refusal. */
  async function call(
    file: string,
    command: HelperCommand,
  ): Promise<NonNullable<HelperResult> | KeychainRefusal> {
    try {
      if (!isExecutable(file)) return refused('keychain-unavailable');
      return (await run(file, command.args, command.stdin)) ?? refused('keychain-error');
    } catch {
      return refused('keychain-error');
    }
  }

  /** The stored value as the helper prints it, not yet checked for shape. */
  async function lookup(
    found: Helper,
    account: string,
  ): Promise<{ readonly ok: true; readonly value: string } | KeychainRefusal> {
    const result = await call(found.file, found.read(account));
    if ('ok' in result) return result;
    if (found.isNoEntry(result)) return refused('not-found');
    if (result.code !== 0) return refused('keychain-error');
    // One byte per character, so a byte outside the accepted set cannot turn into one inside it.
    return { ok: true, value: result.stdout.toString('latin1').replace(/\n$/, '') };
  }

  async function write(
    found: Helper,
    account: string,
    secret: string,
  ): Promise<{ readonly ok: true } | KeychainRefusal> {
    const written = await call(found.file, found.store(account, secret));
    if ('ok' in written) return written;
    if (written.code !== 0) return refused('keychain-error');
    const stored = await lookup(found, account);
    if (!stored.ok) return refused('keychain-error');
    if (stored.value === secret) return { ok: true };
    await call(found.file, found.remove(account));
    return refused('keychain-error');
  }

  async function erase(found: Helper, account: string): Promise<{ readonly ok: true } | KeychainRefusal> {
    const removed = await call(found.file, found.remove(account));
    if ('ok' in removed) return removed;
    if (removed.code !== 0 && !found.isNoEntry(removed)) return refused('keychain-error');
    const left = await call(found.file, found.verify(account));
    if ('ok' in left || !found.isGone(left)) return refused('not-removed');
    return { ok: true };
  }

  return {
    async store(account, secret) {
      if (!isAccount(account) || !isSecret(secret)) return refused('invalid-input');
      if (helper === undefined) return refused('keychain-unavailable');
      return inTurn(account, () => write(helper, account, secret));
    },

    async read(account) {
      if (!isAccount(account)) return refused('invalid-input');
      if (helper === undefined) return refused('keychain-unavailable');
      const stored = await lookup(helper, account);
      if (!stored.ok) return stored;
      return isSecret(stored.value) ? { ok: true, secret: stored.value } : refused('keychain-error');
    },

    async remove(account) {
      if (!isAccount(account)) return refused('invalid-input');
      if (helper === undefined) return refused('keychain-unavailable');
      return inTurn(account, () => erase(helper, account));
    },
  };
}
