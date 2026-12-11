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
    if (host === '' || !isUsableSshHost(host)) {
      return 'failed';
    }
    // An already-listening dial port is somebody else's tunnel: open nothing
    // and take no ownership.
    try {
      if (await this.isPortListening(dial)) {
        return 'already-listening';
      }
    } catch {
      // Nothing is spawned yet, so a throwing probe is simply a start failure.
      return 'failed';
    }
    const remote = this.dialPortOverride !== undefined ? dial - 1 : (this.remotePort as number);
    const sshBinary = resolveSshBinary(this.sshCandidates, this.isExecutable);
    if (sshBinary === undefined) {
      return 'failed';
    }
    let child: TunnelChild;
    try {
      child = this.spawner([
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
      ]);
    } catch {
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
      const deadline = Date.now() + this.waitMs;
      while (Date.now() < deadline) {
        if (exited) {
          // Our child lost the bind (ExitOnForwardFailure): another driver may
          // have opened the same forward a moment earlier. Use it, unowned.
          return (await this.answersQuietly(dial)) ? 'already-listening' : 'failed';
        }
        if (await this.isPortListening(dial)) {
          // The child may have died while the probe ran, and that probe may have
          // reached the child itself: probe again; a port still answering is
          // someone else's forward, used without ownership.
          if (exited) {
            return (await this.answersQuietly(dial)) ? 'already-listening' : 'failed';
          }
          opened = true;
          return 'opened';
        }
        await this.sleep(this.pollMs);
      }
      return 'failed';
    } catch {
      // A throwing probe or sleep must not leave the child running.
      return 'failed';
    } finally {
      // An opened tunnel keeps its child; only the failure paths clean up.
      if (!opened && this.child === child) {
        this.child = null;
        if (!exited) {
          child.stop();
          await child.exited;
        }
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
    // `types.isProxy` is checked before anything else: it never runs a trap and
    // answers true for a revoked Proxy, whose `Array.isArray` would throw. A
    // Proxy can also lie through `getPrototypeOf`, so it is refused outright.
    if (types.isProxy(members)) {
      throw new TypeError('RunnerTunnelSetAdapter: members must not be a Proxy');
    }
    if (!Array.isArray(members)) {
      throw new TypeError('RunnerTunnelSetAdapter: members must be an array');
    }
    try {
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
      for (let i = 0; i < members.length; i += 1) {
        if (!(i in members)) {
          throw new TypeError(`RunnerTunnelSetAdapter: hole at index ${i}`);
        }
        const descriptor = Object.getOwnPropertyDescriptor(members, i);
        if (descriptor !== undefined && (descriptor.get !== undefined || descriptor.set !== undefined)) {
          throw new TypeError(`RunnerTunnelSetAdapter: accessor at index ${i}`);
        }
        if (types.isProxy(descriptor?.value)) {
          throw new TypeError(`RunnerTunnelSetAdapter: member at index ${i} must not be a Proxy`);
        }
        if (!(descriptor?.value instanceof RunnerTunnelAdapter)) {
          throw new TypeError(`RunnerTunnelSetAdapter: member at index ${i} is not a RunnerTunnelAdapter`);
        }
      }
      // Copy from the validated descriptors, never by index read (a Proxy's
      // `get` trap stays uninvoked and cannot substitute an unchecked member).
      const copy: RunnerTunnelAdapter[] = [];
      for (let i = 0; i < members.length; i += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(members, i);
        if (
          descriptor === undefined ||
          descriptor.get !== undefined ||
          descriptor.set !== undefined ||
          types.isProxy(descriptor.value) ||
          !(descriptor.value instanceof RunnerTunnelAdapter)
        ) {
          throw new TypeError(`RunnerTunnelSetAdapter: member at index ${i} changed during validation`);
        }
        copy.push(descriptor.value);
      }
      this.members = copy;
    } catch (error: unknown) {
      if (error instanceof TypeError) {
        throw error;
      }
      // A hostile trap (getPrototypeOf, has, getOwnPropertyDescriptor, get)
      // threw: refuse the input as a TypeError instead of letting it escape.
      throw new TypeError('RunnerTunnelSetAdapter: hostile members input');
    }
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
    const seenPorts = new Set<number>();
    for (const member of this.members) {
      // A broken member must refuse the whole start before anything spawns:
      // its throw is caught and the set answers `failed` immediately.
      let dial: number | null;
      try {
        dial = member.resolvedDialPort();
      } catch {
        this.up = new Set();
        return 'failed';
      }
      if (dial === null) {
        continue;
      }
      if (seenPorts.has(dial)) {
        this.up = new Set();
        return 'failed';
      }
      seenPorts.add(dial);
    }
    // The pre-spawn check passed: the up-set starts empty and grows as the
    // members open their forwards (IH1b).
    const up = new Set<string>();
    this.up = up;
    let opened = 0;
    let listening = 0;
    for (const member of this.members) {
      // IH1b: an optional member that exits early is dropped from the up-set;
      // a required member never is (its host stays reported as up — `ocm-run`
      // reopens its own forward, exactly like the single adapter).
      const memberHandlers = {
        onEarlyExit: () => {
          if (member.optional === true && member.hostName !== undefined) {
            up.delete(member.hostName);
          }
          handlers.onEarlyExit?.();
        },
      };
      let outcome: RunnerTunnelStartOutcome;
      try {
        outcome = await member.ensureTunnel(memberHandlers);
      } catch {
        outcome = 'failed';
      }
      if (outcome === 'failed') {
        if (member.optional === true) {
          // IH1b: an optional member's failure names its host key once and
          // skips the member; the members already opened keep running. The
          // callback is reporting, never an owner of the start: a throwing
          // report must neither reject the start nor orphan an earlier
          // member's child, so it is caught and the skip proceeds.
          if (member.hostName !== undefined) {
            try {
              handlers.onOptionalFailed?.(member.hostName);
            } catch {
              // Swallowed: the report failed, the skip did not.
            }
          }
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
    if (opened > 0) {
      return 'opened';
    }
    if (listening > 0) {
      return 'already-listening';
    }
    return 'not-applicable';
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
