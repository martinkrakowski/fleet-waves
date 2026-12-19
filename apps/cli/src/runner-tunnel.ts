/**
 * RunnerTunnelAdapter (KF-35, folds in CL-2): the one `ssh -N -L` forward the
 * conductor driver holds for its whole lifetime. Every dispatch and review
 * shells out to `bin/ocm-run`, which opens its own `ssh -f -N -L` forward when
 * nothing listens on the dial port — and concurrent calls race to open it.
 * When the driver keeps one forward open, every `ocm-run` it calls finds the
 * port listening and opens nothing.
 *
 * The subprocess and the port probe belong here, in the CLI's infrastructure;
 * the conductor driver only sees the port. The adapter never takes ownership
 * of a forward it did not open: when the dial port is already listening, an
 * operator's tunnel stays the operator's. An owned child that exits mid-run is
 * reported once through the injected callback; the next pass's `ocm-run`
 * calls then fall back to opening their own forward (today's behaviour).
 */

import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { connect } from 'node:net';
import { types } from 'node:util';

import { SSH_BINARY_CANDIDATES, resolveSshBinary } from './ssh-binary.js';

/** What `ensureTunnel` decided before the first pass. */
export type RunnerTunnelStartOutcome =
  | 'opened'
  | 'already-listening'
  | 'not-applicable'
  | 'failed';

/** The child process seam: an exit promise, a kill and a release, nothing more. */
export interface TunnelChild {
  /** Resolves when the child exits (code null on signal or spawn error). */
  readonly exited: Promise<{ readonly code: number | null }>;
  /** Asks the child to terminate; never throws. */
  readonly stop: () => void;
  /** Lets the child outlive this process (no kill); never throws. */
  readonly release: () => void;
}

/** Spawns the ssh forward child; injectable for deterministic tests. */
export type TunnelSpawner = (argv: readonly string[]) => TunnelChild;

/** The tunnel contract the conductor driver uses. */
export interface RunnerTunnelPort {
  /**
   * Open the forward when the dial port is not already listening, and wait
   * (bounded) for it. `onEarlyExit` fires at most once when an owned child
   * exits before `stop`.
   */
  ensureTunnel(handlers?: {
    readonly onEarlyExit?: () => void;
    /** IH1b: names the host key of an optional member whose tunnel failed; the set then skips it. */
    readonly onOptionalFailed?: (hostName: string) => void;
  }): Promise<RunnerTunnelStartOutcome>;
  /** Stop the owned child, if any; a tunnel that was never owned is a no-op. */
  stop(): Promise<void>;
  /**
   * IH1b: the host names the last `ensureTunnel` left up. `null` before
   * `ensureTunnel` has run (and when no `hostName` is configured) reads as
   * "unrestricted" — the tunnel has not started, e.g. `conductor start` — so
   * the reserve is not narrowed by a state nobody observed yet.
   */
  upHosts?(): ReadonlySet<string> | null;
  /**
   * Give up ownership of the forward WITHOUT killing it, so it outlives the
   * driver: detached lanes (`opencode run --attach` through the dial port) keep
   * talking to the server after the driver ends, exactly as with `ocm-run`'s
   * own `ssh -f -N` forward. A tunnel that was never owned is a no-op.
   */
  release(): Promise<void>;
}

export interface RunnerTunnelOptions {
  /** The ssh target (`OCM_HOST`); absent means no tunnel at all. */
  readonly sshHost?: string;
  /** The remote port (`OCM_REMOTE_PORT`); the dial port is this + 1. */
  readonly remotePort?: number;
  /** Dial-port override (tests); the default is `remotePort + 1`. */
  readonly dialPort?: number;
  /** Child spawner override (tests); production spawns `ssh`. */
  readonly spawner?: TunnelSpawner;
  /** Fixed absolute `ssh` locations, in order (tests); never resolved through PATH. */
  readonly sshCandidates?: readonly string[];
  /** Candidate check override (tests); production wants an executable regular file. */
  readonly isExecutable?: (candidate: string) => boolean;
  /** Port probe override (tests); production dials 127.0.0.1. */
  readonly isPortListening?: (port: number) => Promise<boolean>;
  /** Sleep override (tests); production uses real timers. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Bounded wait for the port to open; the brief's "about 10 s". */
  readonly waitMs?: number;
  /** Interval between port probes. */
  readonly pollMs?: number;
  /** IH1b: the installation's host key this forward serves; the set adapter keys `upHosts` by it. */
  readonly hostName?: string;
  /** IH1b: a failed optional member is skipped by the set instead of failing the whole start. */
  readonly optional?: boolean;
}

const DEFAULT_WAIT_MS = 10_000;
const DEFAULT_POLL_MS = 250;

/**
 * A host `ssh` may be given safely: not blank, not leading `-` (it would be
 * read as an option), and no whitespace or control character anywhere
 * (mirrors `bin/ocm-run`'s own `OCM_HOST` check). `-oProxyCommand=…` is the
 * shape this refuses.
 */
export function isUsableSshHost(host: string): boolean {
  if (host.startsWith('-') || /\s/u.test(host)) {
    return false;
  }
  // Control characters (C0 and DEL) may not appear anywhere in the host.
  for (const character of host) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}

/** Production probe: one TCP dial to the loopback dial port. */
function dialLoopback(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' });
    const done = (listening: boolean): void => {
      socket.destroy();
      resolve(listening);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** Production spawner: `ssh -N` without a command, forwarding the dial port. */
function spawnSsh(argv: readonly string[]): TunnelChild {
  // Its own process group, so a terminal interrupt to the driver does not end
  // the forward the detached lanes still use.
  const child = spawn(argv[0]!, argv.slice(1), { stdio: 'ignore', detached: true });
  const exited = new Promise<{ code: number | null }>((resolve) => {
    child.once('error', () => resolve({ code: null }));
    child.once('close', (code) => resolve({ code: code ?? null }));
  });
  return { exited, stop: () => child.kill(), release: () => child.unref() };
}

/** Whether `path` is an executable regular file. */
function isExecutableRegularFile(path: string): boolean {
  try {
    const stats = statSync(path);
    return stats.isFile() && (stats.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** The pre-spawn probe's answer: somebody's forward, a free port, or a probe that threw. */
type PreSpawnProbe = 'listening' | 'closed' | 'error';

/** Whether the ssh target may be handed to `ssh`: not blank, not an option. */
function isUsableTarget(host: string): boolean {
  return host !== '' && isUsableSshHost(host);
}

/**
 * The pre-spawn probe: an already-listening dial port belongs to somebody
 * else, a closed port is ours to open, and a throwing probe is a start
 * failure (nothing is spawned yet).
 */
async function probeBeforeSpawn(
  isPortListening: (port: number) => Promise<boolean>,
  dial: number,
): Promise<PreSpawnProbe> {
  try {
    return (await isPortListening(dial)) ? 'listening' : 'closed';
  } catch {
    return 'error';
  }
}

/** The `ssh -N -L` argument list of one forward. */
function buildSshForwardArgv(sshBinary: string, dial: number, remote: number, host: string): string[] {
  return [
    sshBinary,
    '-N',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=15',
    // Keepalives: a released forward whose connection silently dies must exit,
    // so the port is freed and the next driver opens a fresh forward.
    '-o',
    'ServerAliveInterval=30',
    '-o',
    'ServerAliveCountMax=3',
    '-L',
    `127.0.0.1:${dial}:127.0.0.1:${remote}`,
    '--',
    host,
  ];
}

/** The spawned child, or null when the spawn itself failed. */
function spawnTunnelChild(spawner: TunnelSpawner, argv: readonly string[]): TunnelChild | null {
  try {
    return spawner(argv);
  } catch {
    return null;
  }
}

/** Stops a child that never opened its forward and waits for its exit. */
async function cleanupUnopenedChild(child: TunnelChild, isExited: () => boolean): Promise<void> {
  if (isExited()) {
    return;
  }
  child.stop();
  await child.exited;
}

/**
 * The one runner tunnel of the driver's lifetime. State: at most one owned
 * child at a time; `stop` is idempotent and a no-op when nothing is owned.
 */
export class RunnerTunnelAdapter implements RunnerTunnelPort {
  private readonly sshHost?: string;
  private readonly remotePort?: number;
  private readonly dialPortOverride?: number;
  private readonly spawner: TunnelSpawner;
  private readonly sshCandidates: readonly string[];
  private readonly isExecutable: (candidate: string) => boolean;
  private readonly isPortListening: (port: number) => Promise<boolean>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly waitMs: number;
  private readonly pollMs: number;
  /** IH1b: the installation's host key this forward serves; read by the set adapter. */
  readonly hostName?: string;
  /** IH1b: whether a failed start of this member is skippable by the set adapter. */
  readonly optional?: boolean;
  private child: TunnelChild | null = null;
  /** IH1b: the outcome `ensureTunnel` last decided; `null` before it has run. */
  private startedOutcome: RunnerTunnelStartOutcome | null = null;

  constructor(options: RunnerTunnelOptions = {}) {
    this.sshHost = options.sshHost;
    this.remotePort = options.remotePort;
    this.dialPortOverride = options.dialPort;
    this.spawner = options.spawner ?? spawnSsh;
    this.sshCandidates = options.sshCandidates ?? SSH_BINARY_CANDIDATES;
    this.isExecutable = options.isExecutable ?? isExecutableRegularFile;
    this.isPortListening = options.isPortListening ?? dialLoopback;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.hostName = options.hostName;
    this.optional = options.optional;
  }

  /** The dial port, or null when the environment does not name one. */
  private dialPort(): number | null {
    if (this.dialPortOverride !== undefined) {
      return this.dialPortOverride;
    }
    if (
      this.remotePort === undefined ||
      !Number.isSafeInteger(this.remotePort) ||
      this.remotePort < 1 ||
      this.remotePort > 65534
    ) {
      return null;
    }
    return this.remotePort + 1;
  }

  /** Whether an owned child is currently held. */
  get owned(): boolean {
    return this.child !== null;
  }

  /** The dial port this member would forward, or null without a usable target. */
  resolvedDialPort(): number | null {
    return this.dialPort();
  }

  /** One probe that never throws: a failing probe reads as "not listening". */
  private async answersQuietly(port: number): Promise<boolean> {
    try {
      return await this.isPortListening(port);
    } catch {
      return false;
    }
  }

  async ensureTunnel(
    handlers: {
      readonly onEarlyExit?: () => void;
      readonly onOptionalFailed?: (hostName: string) => void;
    } = {},
  ): Promise<RunnerTunnelStartOutcome> {
    const outcome = await this.openTunnel(handlers);
    this.startedOutcome = outcome;
    return outcome;
  }

  /**
   * IH1b: the host names this member left up. `null` before `ensureTunnel`
   * ran; the empty set after a failure (a sole ssh host whose tunnel failed
   * is not up); the member's own host name after any non-failed outcome. An
   * early exit keeps the name — `ocm-run` reopens its own forward.
   */
  upHosts(): ReadonlySet<string> | null {
    if (this.startedOutcome === null) {
      return null;
    }
    if (this.startedOutcome === 'failed') {
      return new Set();
    }
    return this.hostName !== undefined ? new Set([this.hostName]) : null;
  }

  /** The remote port this forward points at; an override's dial port pairs with its predecessor. */
  private remotePortFor(dial: number): number {
    if (this.dialPortOverride !== undefined) {
      return dial - 1;
    }
    return this.remotePort as number;
  }

  /** The outcome when the child exited: the other driver's forward answers, or the start failed. */
  private async outcomeAfterChildExit(dial: number): Promise<RunnerTunnelStartOutcome> {
    return (await this.answersQuietly(dial)) ? 'already-listening' : 'failed';
  }

  /**
   * The bounded wait for the forward to open: it polls the dial port until
   * the deadline passes, the child exits, or the port answers.
   */
  private async waitForTunnelOpen(
    dial: number,
    isExited: () => boolean,
    onOpened: () => void,
  ): Promise<RunnerTunnelStartOutcome> {
    const deadline = Date.now() + this.waitMs;
    while (Date.now() < deadline) {
      if (isExited()) {
        // Our child lost the bind (ExitOnForwardFailure): another driver may
        // have opened the same forward a moment earlier. Use it, unowned.
        return this.outcomeAfterChildExit(dial);
      }
      if (!(await this.isPortListening(dial))) {
        await this.sleep(this.pollMs);
        continue;
      }
      // The child may have died while the probe ran, and that probe may have
      // reached the child itself: probe again; a port still answering is
      // someone else's forward, used without ownership.
      if (isExited()) {
        return this.outcomeAfterChildExit(dial);
      }
      onOpened();
      return 'opened';
    }
    return 'failed';
  }

  /** Whether the failing tunnel still owns the child it must clean up. */
  private ownsUnopenedChild(child: TunnelChild, opened: boolean): boolean {
    return !opened && this.child === child;
  }

  private async openTunnel(
    handlers: {
      readonly onEarlyExit?: () => void;
      readonly onOptionalFailed?: (hostName: string) => void;
    },
  ): Promise<RunnerTunnelStartOutcome> {
    const dial = this.dialPort();
    // No ssh target or no dial port: `ocm-run` handles the route itself
    // (local server, or its own usage error) and the driver opens nothing.
    if (this.sshHost === undefined || dial === null) {
      return 'not-applicable';
    }
    const host = this.sshHost.trim();
    // An explicit but unusable target is a refusal, not an absence: it fails
    // the start (the conductor prints its fixed failure line) and spawns
    // nothing — a `-oProxyCommand=…` host must never reach the spawner.
    if (!isUsableTarget(host)) {
      return 'failed';
    }
    // An already-listening dial port is somebody else's tunnel: open nothing
    // and take no ownership.
    const probe = await probeBeforeSpawn(this.isPortListening, dial);
    if (probe !== 'closed') {
      return probe === 'listening' ? 'already-listening' : 'failed';
    }
    const remote = this.remotePortFor(dial);
    const sshBinary = resolveSshBinary(this.sshCandidates, this.isExecutable);
    if (sshBinary === undefined) {
      return 'failed';
    }
    const child = spawnTunnelChild(this.spawner, buildSshForwardArgv(sshBinary, dial, remote, host));
    if (child === null) {
      return 'failed';
    }
    let exited = false;
    void child.exited.then(() => {
      exited = true;
    });
    // Ownership is taken before the wait so a throw or an interrupt during it
    // cannot orphan the child: the finally stops the child and awaits its
    // exit before any failure is reported.
    this.child = child;
    let opened = false;
    void child.exited.then(() => {
      // Only an opened tunnel's exit is a mid-run exit reported once; a child
      // that dies during the startup wait is a start failure instead.
      if (opened && this.child === child) {
        this.child = null;
        handlers.onEarlyExit?.();
      }
    });
    try {
      return await this.waitForTunnelOpen(dial, () => exited, () => {
        opened = true;
      });
    } catch {
      // A throwing probe or sleep must not leave the child running.
      return 'failed';
    } finally {
      // An opened tunnel keeps its child; only the failure paths clean up.
      if (this.ownsUnopenedChild(child, opened)) {
        this.child = null;
        await cleanupUnopenedChild(child, () => exited);
      }
    }
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (child === null) {
      return;
    }
    // Dropped before the kill so the early-exit watcher stays quiet.
    this.child = null;
    child.stop();
    await child.exited;
  }

  async release(): Promise<void> {
    const child = this.child;
    if (child === null) {
      return;
    }
    // Dropped first so the early-exit watcher stays quiet; the forward keeps
    // running for the detached lanes and later drivers find it listening.
    this.child = null;
    child.release();
  }
}

/** The member cap: a bound on the constructor's validation cost, O(members.length). */
const MAX_TUNNEL_MEMBERS = 1024;

/** Whether a member slot holds an accessor; a getter is never invoked, it is refused. */
function isAccessorDescriptor(descriptor: PropertyDescriptor | undefined): boolean {
  return descriptor !== undefined && (descriptor.get !== undefined || descriptor.set !== undefined);
}

/**
 * The accepted members shape: a real (non-Proxy) array with a plain
 * `Array.prototype` and at most `MAX_TUNNEL_MEMBERS` entries.
 */
function assertPlainMemberArray(members: readonly RunnerTunnelAdapter[]): void {
  // `types.isProxy` is checked before anything else: it never runs a trap and
  // answers true for a revoked Proxy, whose `Array.isArray` would throw. A
  // Proxy can also lie through `getPrototypeOf`, so it is refused outright.
  if (types.isProxy(members)) {
    throw new TypeError('RunnerTunnelSetAdapter: members must not be a Proxy');
  }
  if (!Array.isArray(members)) {
    throw new TypeError('RunnerTunnelSetAdapter: members must be an array');
  }
  // Proxy guard: a plain Array prototype is the only accepted shape, so a
  // Proxy-wrapped array (whose traps `Object.keys`, descriptor checks and
  // element reads would otherwise invoke) is refused here.
  const proto = Object.getPrototypeOf(members);
  if (proto !== Array.prototype) {
    throw new TypeError('RunnerTunnelSetAdapter: members must be a plain array');
  }
  if (members.length > MAX_TUNNEL_MEMBERS) {
    throw new TypeError(`RunnerTunnelSetAdapter: more than ${MAX_TUNNEL_MEMBERS} members`);
  }
}

/** The first pass: the slot at `index` holds a real, non-Proxy adapter. */
function assertValidatedMemberElement(members: readonly RunnerTunnelAdapter[], index: number): void {
  if (!(index in members)) {
    throw new TypeError(`RunnerTunnelSetAdapter: hole at index ${index}`);
  }
  const descriptor = Object.getOwnPropertyDescriptor(members, index);
  if (isAccessorDescriptor(descriptor)) {
    throw new TypeError(`RunnerTunnelSetAdapter: accessor at index ${index}`);
  }
  if (types.isProxy(descriptor?.value)) {
    throw new TypeError(`RunnerTunnelSetAdapter: member at index ${index} must not be a Proxy`);
  }
  if (!(descriptor?.value instanceof RunnerTunnelAdapter)) {
    throw new TypeError(`RunnerTunnelSetAdapter: member at index ${index} is not a RunnerTunnelAdapter`);
  }
}

/** The second pass: the copy reads the descriptor again and re-verifies it. */
function readCopiedMemberElement(members: readonly RunnerTunnelAdapter[], index: number): RunnerTunnelAdapter {
  const descriptor = Object.getOwnPropertyDescriptor(members, index);
  if (
    descriptor === undefined ||
    descriptor.get !== undefined ||
    descriptor.set !== undefined ||
    types.isProxy(descriptor.value) ||
    !(descriptor.value instanceof RunnerTunnelAdapter)
  ) {
    throw new TypeError(`RunnerTunnelSetAdapter: member at index ${index} changed during validation`);
  }
  return descriptor.value;
}

/**
 * The constructor's validation: a dense, plain, non-Proxy array of real
 * adapters, copied from its own descriptors.
 */
function validateAndCopyMembers(members: readonly RunnerTunnelAdapter[]): RunnerTunnelAdapter[] {
  try {
    assertPlainMemberArray(members);
    for (let i = 0; i < members.length; i += 1) {
      assertValidatedMemberElement(members, i);
    }
    // Copy from the validated descriptors, never by index read (a Proxy's
    // `get` trap stays uninvoked and cannot substitute an unchecked member).
    const copy: RunnerTunnelAdapter[] = [];
    for (let i = 0; i < members.length; i += 1) {
      copy.push(readCopiedMemberElement(members, i));
    }
    return copy;
  } catch (error: unknown) {
    if (error instanceof TypeError) {
      throw error;
    }
    // A hostile trap (getPrototypeOf, has, getOwnPropertyDescriptor, get)
    // threw: refuse the input as a TypeError instead of letting it escape.
    throw new TypeError('RunnerTunnelSetAdapter: hostile members input');
  }
}

/**
 * Whether every member would bind its own dial port: a broken member (a
 * throwing `resolvedDialPort`) or two members aimed at the same port refuses
 * the whole start before anything spawns.
 */
function hasDistinctMemberDialPorts(members: readonly RunnerTunnelAdapter[]): boolean {
  const seenPorts = new Set<number>();
  for (const member of members) {
    let dial: number | null;
    try {
      dial = member.resolvedDialPort();
    } catch {
      return false;
    }
    if (dial === null) {
      continue;
    }
    if (seenPorts.has(dial)) {
      return false;
    }
    seenPorts.add(dial);
  }
  return true;
}

/**
 * IH1b: an optional member that exits early is dropped from the up-set; a
 * required member never is (its host stays reported as up — `ocm-run`
 * reopens its own forward, exactly like the single adapter).
 */
function createMemberEarlyExitHandler(
  member: RunnerTunnelAdapter,
  up: Set<string>,
  onEarlyExit?: () => void,
): { readonly onEarlyExit: () => void } {
  return {
    onEarlyExit: () => {
      if (member.optional === true && member.hostName !== undefined) {
        up.delete(member.hostName);
      }
      onEarlyExit?.();
    },
  };
}

/** One member's start: a member that throws is a member that failed. */
async function runMemberEnsureTunnel(
  member: RunnerTunnelAdapter,
  memberHandlers: { readonly onEarlyExit: () => void },
): Promise<RunnerTunnelStartOutcome> {
  try {
    return await member.ensureTunnel(memberHandlers);
  } catch {
    return 'failed';
  }
}

/**
 * IH1b: an optional member's failure names its host key once and skips the
 * member; the members already opened keep running. The callback is
 * reporting, never an owner of the start: a throwing report must neither
 * reject the start nor orphan an earlier member's child, so it is caught and
 * the skip proceeds.
 */
function reportOptionalMemberFailure(
  hostName: string | undefined,
  onOptionalFailed?: (hostName: string) => void,
): void {
  if (hostName === undefined) {
    return;
  }
  try {
    onOptionalFailed?.(hostName);
  } catch {
    // Swallowed: the report failed, the skip did not.
  }
}

/** The set's outcome: an opened forward wins over an already-listening one. */
function summarizeSetOutcome(opened: number, listening: number): RunnerTunnelStartOutcome {
  if (opened > 0) {
    return 'opened';
  }
  if (listening > 0) {
    return 'already-listening';
  }
  return 'not-applicable';
}

/**
 * G2: every `ssh` `opencode` `lane-runner` host of a v2 installation gets one
 * `ssh -N -L` forward, not only the selected one. The members arrive already
 * built (each with its own target and injected test seams); this set starts
 * them one after another, refuses before spawning anything when two members
 * would bind the same dial port, and on the first failing member stops every
 * member it already opened so no child is orphaned.
 */
export class RunnerTunnelSetAdapter implements RunnerTunnelPort {
  private readonly members: readonly RunnerTunnelAdapter[];
  /** IH1b: the host names left up by the last `ensureTunnel`; `null` before it ran. */
  private up: Set<string> | null = null;

  constructor(members: readonly RunnerTunnelAdapter[]) {
    // Hostile input, cost O(members.length) capped at 1024: only dense, real
    // (non-Proxy) arrays of real adapters are accepted, and every index is
    // read through its own property descriptor (a getter is never invoked).
    // Any hostile trap the validation touches refuses the input as a
    // TypeError instead of escaping.
    this.members = validateAndCopyMembers(members);
  }

  /** Whether any member currently holds an owned child. */
  get owned(): boolean {
    return this.members.some((member) => member.owned);
  }

  async ensureTunnel(
    handlers: {
      readonly onEarlyExit?: () => void;
      readonly onOptionalFailed?: (hostName: string) => void;
    } = {},
  ): Promise<RunnerTunnelStartOutcome> {
    if (this.members.length === 0) {
      return 'not-applicable';
    }
    // Every dial port is resolved before anything spawns: two members aimed at
    // the same dial port would fight over one bind, so the set refuses first.
    // A broken member must refuse the whole start before anything spawns: its
    // throw is caught and the set answers `failed` immediately.
    if (!hasDistinctMemberDialPorts(this.members)) {
      this.up = new Set();
      return 'failed';
    }
    // The pre-spawn check passed: the up-set starts empty and grows as the
    // members open their forwards (IH1b).
    const up = new Set<string>();
    this.up = up;
    let opened = 0;
    let listening = 0;
    for (const member of this.members) {
      const memberHandlers = createMemberEarlyExitHandler(member, up, handlers.onEarlyExit);
      const outcome = await runMemberEnsureTunnel(member, memberHandlers);
      if (outcome === 'failed') {
        if (member.optional === true) {
          // IH1b: an optional member's failure names its host key once and
          // skips the member; the members already opened keep running.
          reportOptionalMemberFailure(member.hostName, handlers.onOptionalFailed);
          continue;
        }
        // Best-effort cleanup: no earlier member's child may be orphaned.
        up.clear();
        await this.stop().catch(() => undefined);
        return 'failed';
      }
      if (member.hostName !== undefined) {
        up.add(member.hostName);
      }
      if (outcome === 'opened') {
        opened += 1;
      }
      if (outcome === 'already-listening') {
        listening += 1;
      }
    }
    return summarizeSetOutcome(opened, listening);
  }

  /** IH1b: the up-set of the last `ensureTunnel`; `null` before it has run. */
  upHosts(): ReadonlySet<string> | null {
    return this.up;
  }

  async stop(): Promise<void> {
    this.up?.clear();
    await Promise.allSettled(this.members.map((member) => Promise.resolve().then(() => member.stop())));
  }

  async release(): Promise<void> {
    await Promise.allSettled(this.members.map((member) => Promise.resolve().then(() => member.release())));
  }
}
