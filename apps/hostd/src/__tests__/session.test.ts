import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { encodeFrame, MAX_FRAME_BYTES, type JsonObject } from '@fleet/hostd-protocol';
import { describe, expect, it, vi } from 'vitest';
import { main, parseArgs } from '../bin.js';
import { createAuditLog, createFileAuditSink, type AuditSink } from '../audit-log.js';
import { loadConfig, MAX_CONFIG_FILE_BYTES, type ConfigLoadResult } from '../config.js';
import { createHostProbeHandler } from '../handlers/host-probe.js';
import { runSession, type VerbHandler, type VerbHandlerOutcome } from '../session.js';

const AGENT = '0.1.0';
const CONFIG_OK: ConfigLoadResult = {
  ok: true,
  config: { worktreeRoots: ['/srv/wt'], auditLogPath: '/state/audit.jsonl', gateStateDir: '/state/gate-jobs' },
};
const TMP_ROOT = '/tmp/opencode';

interface HarnessOptions {
  readonly config?: ConfigLoadResult;
  readonly handlers?: Map<string, VerbHandler>;
  readonly audit?: AuditSink;
  readonly maxInFlight?: number;
  readonly hostState?: { highestEpoch: number };
  /** Leave hostState out so the session initialises its own state. */
  readonly omitHostState?: boolean;
}

function harness(options: HarnessOptions = {}) {
  const input = new PassThrough();
  const written: string[] = [];
  const auditLines: string[] = [];
  const config = options.config ?? CONFIG_OK;
  const handlers =
    options.handlers ??
    new Map<string, VerbHandler>([
      [
        'host.probe',
        {
          handle: async (args: unknown): Promise<VerbHandlerOutcome> => ({
            ok: true,
            result: createHostProbeHandler({ agentVersion: AGENT, config }).handle(args),
          }),
        },
      ],
    ]);
  const audit = options.audit ?? {
    append: async (line: string) => {
      auditLines.push(line);
    },
  };
  const done = runSession({
    input,
    output: {
      write: (chunk: Uint8Array) => {
        written.push(Buffer.from(chunk).toString('utf8'));
        return true;
      },
    },
    config,
    handlers,
    audit: createAuditLog(audit),
    agentVersion: AGENT,
    ...(options.omitHostState ? {} : { hostState: options.hostState ?? { highestEpoch: -1 } }),
    ...(options.maxInFlight === undefined ? {} : { maxInFlight: options.maxInFlight }),
  });
  const frames = (): Record<string, unknown>[] =>
    written
      .join('')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const responsesFor = (id: string): Record<string, unknown>[] => frames().filter((frame) => frame['id'] === id);
  const until = async (predicate: () => boolean): Promise<void> => {
    for (let attempt = 0; attempt < 500 && !predicate(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  };
  return {
    input,
    done,
    written,
    auditLines,
    frames,
    responsesFor,
    until,
    send: (frame: unknown): void => {
      input.write(encodeFrame(frame));
    },
    sendRaw: (bytes: Uint8Array): void => {
      input.write(bytes);
    },
  };
}

function request(id: string, verb = 'host.probe', args: JsonObject = {}, overrides: Record<string, unknown> = {}) {
  return { v: 1, id, epoch: 0, verb, args, ...overrides };
}

const probeResult = () => ({ agentVersion: AGENT, protocolVersion: 1, worktreeRoots: ['/srv/wt'] });

function blockingHandler(): { handler: VerbHandler; calls: Array<(value: JsonObject) => void> } {
  const calls: Array<(value: JsonObject) => void> = [];
  const handler: VerbHandler = {
    handle: () =>
      new Promise<JsonObject>((resolve) => {
        calls.push(resolve);
      }).then((result): VerbHandlerOutcome => ({ ok: true, result })),
  };
  return { handler, calls };
}

const FLEET_TEST_SESSION_KEY = createHash('sha256').update('session-key').digest('hex');
const GATE_START_ARGS: JsonObject = {
  repository: 'repo',
  worktree: '/srv/wt/a',
  command: 'build',
  jobRef: 'abcdef0123456789abcdef01-c1',
  runId: 'run-1',
  timeoutSeconds: 60,
  key: FLEET_TEST_SESSION_KEY,
};
const GATE_RESULT: JsonObject = { state: 'RUNNING', start: 1, deadline: 2, code: null, ended: null, mac: null };

function gateHandlers(calls: { count: number }): Map<string, VerbHandler> {
  return new Map<string, VerbHandler>([
    [
      'host.probe',
      {
        handle: async (args: unknown): Promise<VerbHandlerOutcome> => ({
          ok: true,
          result: createHostProbeHandler({ agentVersion: AGENT, config: CONFIG_OK }).handle(args),
        }),
      },
    ],
    [
      'gate.start',
      {
        handle: async (): Promise<VerbHandlerOutcome> => {
          calls.count += 1;
          return { ok: true, result: GATE_RESULT };
        },
      },
    ],
  ]);
}

describe('hostd stdio session', () => {
  it('the first frame is a hello carrying protocol 1 and only the handled verbs', async () => {
    const h = harness();
    await h.until(() => h.frames().length >= 1);
    expect(h.frames()[0]).toEqual({ hello: 'fleet-hostd', protocol: 1, agent: AGENT, verbs: ['host.probe'] });
    h.input.end();
    expect(await h.done).toBe(0);
  });

  it('nothing but frames is written to stdout', async () => {
    const h = harness();
    h.send(request('p1'));
    h.send(request('p2', 'nope'));
    h.send(request('p3', 'host.probe', { extra: 1 }));
    await h.until(() => h.responsesFor('p3').length === 1);
    h.input.end();
    expect(await h.done).toBe(0);
    for (const chunk of h.written) {
      expect(chunk.endsWith('\n')).toBe(true);
      const frame = JSON.parse(chunk) as Record<string, unknown>;
      expect(typeof frame).toBe('object');
    }
  });

  it('host.probe returns the agent version, protocol version and configured worktree roots', async () => {
    const h = harness();
    h.send(request('p1'));
    await h.until(() => h.responsesFor('p1').length === 1);
    expect(h.responsesFor('p1')[0]).toEqual({
      v: 1,
      id: 'p1',
      ok: true,
      result: { agentVersion: AGENT, protocolVersion: 1, worktreeRoots: ['/srv/wt'] },
    });
    h.input.end();
    await h.done;
  });

  it('two interleaved requests are each answered once, by id', async () => {
    const { handler, calls } = blockingHandler();
    const h = harness({ handlers: new Map([['host.probe', handler]]) });
    h.send(request('a'));
    h.send(request('b'));
    await h.until(() => calls.length === 2);
    calls[1](probeResult());
    await h.until(() => h.responsesFor('b').length === 1);
    expect(h.responsesFor('a')).toHaveLength(0);
    calls[0](probeResult());
    await h.until(() => h.responsesFor('a').length === 1);
    h.input.end();
    await h.done;
    expect(h.responsesFor('a')).toHaveLength(1);
    expect(h.responsesFor('b')).toHaveLength(1);
    expect(h.responsesFor('a')[0]).toMatchObject({ ok: true });
    expect(h.responsesFor('b')[0]).toMatchObject({ ok: true });
  });

  it('the audit log records request id, verb, epoch, an argument digest and the outcome, and no argument value', async () => {
    const args = { worktree: '/srv/wt/a', existsPaths: ['package.json'] };
    const handlers = new Map<string, VerbHandler>([
      [
        'worktree.inspect',
        { handle: () => ({ ok: true, result: { head: 'abc123', status: { bytes: 0, b64: '' }, exists: [true] } as JsonObject }) },
      ],
    ]);
    const local = harness({ handlers });
    local.send(request('w1', 'worktree.inspect', args, { epoch: 7 }));
    await local.until(() => local.responsesFor('w1').length === 1);
    local.input.end();
    await local.done;
    expect(local.auditLines).toHaveLength(1);
    const line = local.auditLines[0];
    const digest = createHash('sha256')
      .update('{"existsPaths":["package.json"],"worktree":"/srv/wt/a"}', 'utf8')
      .digest('hex');
    expect(JSON.parse(line)).toEqual({ id: 'w1', verb: 'worktree.inspect', epoch: 7, argsDigest: digest, outcome: 'ok' });
    expect(line).not.toContain('/srv/wt/a');
    expect(line).not.toContain('package.json');
  });

  it('a malformed frame ends the session with a non-zero exit and no further output', async () => {
    const cases: Array<[string, Uint8Array]> = [
      ['empty line', Buffer.from('\n')],
      ['invalid utf-8', Buffer.from([0xff, 0xfe, 0x0a])],
      ['invalid json', Buffer.from('{not json\n')],
      ['array', Buffer.from('[]\n')],
      ['null', Buffer.from('null\n')],
      ['oversized', Buffer.concat([Buffer.alloc(MAX_FRAME_BYTES + 1, 0x61), Buffer.from('\n')])],
    ];
    for (const [, bytes] of cases) {
      const h = harness();
      await h.until(() => h.frames().length >= 1);
      h.sendRaw(bytes);
      expect(await h.done).toBe(1);
      expect(h.written).toHaveLength(1);
    }
  });

  it('a request without a usable string id ends the session with a non-zero exit', async () => {
    const h = harness();
    await h.until(() => h.frames().length >= 1);
    h.send({ v: 1, epoch: 0, verb: 'host.probe', args: {} });
    expect(await h.done).toBe(1);
    expect(h.written).toHaveLength(1);
  });

  it('a request with protocol version 2 is answered unsupported-version', async () => {
    const h = harness();
    h.send(request('v2', 'host.probe', {}, { v: 2 }));
    await h.until(() => h.responsesFor('v2').length === 1);
    expect(h.responsesFor('v2')[0]).toEqual({ v: 1, id: 'v2', ok: false, error: { code: 'unsupported-version' } });
    h.send(request('after'));
    await h.until(() => h.responsesFor('after').length === 1);
    expect(h.responsesFor('after')[0]).toMatchObject({ ok: true });
    h.input.end();
    expect(await h.done).toBe(0);
  });

  it('a malformed request envelope with a valid id is answered invalid-args and the session continues', async () => {
    const h = harness();
    h.send(request('extra', 'host.probe', {}, { surplus: true }));
    h.send(request('epoch', 'host.probe', {}, { epoch: -1 }));
    await h.until(() => h.responsesFor('epoch').length === 1);
    expect(h.responsesFor('extra')[0]).toEqual({ v: 1, id: 'extra', ok: false, error: { code: 'invalid-args' } });
    expect(h.responsesFor('epoch')[0]).toEqual({ v: 1, id: 'epoch', ok: false, error: { code: 'invalid-args' } });
    h.send(request('p'));
    await h.until(() => h.responsesFor('p').length === 1);
    expect(h.responsesFor('p')[0]).toMatchObject({ ok: true });
    h.input.end();
    await h.done;
  });

  it('a request naming an unregistered or unhandled verb is answered unknown-verb and the session continues', async () => {
    const h = harness();
    h.send(request('unregistered', 'no.such.verb'));
    h.send(request('unhandled', 'gate.poll'));
    await h.until(() => h.responsesFor('unhandled').length === 1);
    expect(h.responsesFor('unregistered')[0]).toEqual({
      v: 1,
      id: 'unregistered',
      ok: false,
      error: { code: 'unknown-verb' },
    });
    expect(h.responsesFor('unhandled')[0]).toEqual({ v: 1, id: 'unhandled', ok: false, error: { code: 'unknown-verb' } });
    h.send(request('p'));
    await h.until(() => h.responsesFor('p').length === 1);
    h.input.end();
    await h.done;
  });

  it('invalid verb arguments are answered invalid-args and the session continues', async () => {
    const h = harness();
    h.send(request('args', 'host.probe', { unexpected: 1 }));
    await h.until(() => h.responsesFor('args').length === 1);
    expect(h.responsesFor('args')[0]).toEqual({ v: 1, id: 'args', ok: false, error: { code: 'invalid-args' } });
    h.send(request('p'));
    await h.until(() => h.responsesFor('p').length === 1);
    expect(h.responsesFor('p')[0]).toMatchObject({ ok: true });
    h.input.end();
    await h.done;
  });

  it('deeply nested invalid verb arguments are audited and answered invalid-args without overflowing', async () => {
    let args: JsonObject = { unexpected: 1 };
    for (let i = 0; i < 2_000; i += 1) args = { nested: args };
    const h = harness();
    h.send(request('deep', 'host.probe', args));
    await h.until(() => h.responsesFor('deep').length === 1);
    expect(h.responsesFor('deep')[0]).toEqual({ v: 1, id: 'deep', ok: false, error: { code: 'invalid-args' } });
    expect(h.auditLines).toHaveLength(1);
    h.input.end();
    await h.done;
  });

  it('a duplicate in-flight request id is refused without disturbing the active request', async () => {
    const { handler, calls } = blockingHandler();
    const h = harness({ handlers: new Map([['host.probe', handler]]) });
    h.send(request('a'));
    await h.until(() => calls.length === 1);
    h.send(request('a'));
    await h.until(() => h.responsesFor('a').length === 1);
    expect(h.responsesFor('a')[0]).toEqual({ v: 1, id: 'a', ok: false, error: { code: 'invalid-args' } });
    calls[0](probeResult());
    await h.until(() => h.responsesFor('a').length === 2);
    expect(h.responsesFor('a')[1]).toMatchObject({ ok: true });
    h.input.end();
    expect(await h.done).toBe(0);
  });

  it('a request arriving at the concurrency cap is answered busy', async () => {
    const { handler, calls } = blockingHandler();
    const h = harness({ handlers: new Map([['host.probe', handler]]), maxInFlight: 1 });
    h.send(request('a'));
    await h.until(() => calls.length === 1);
    h.send(request('b'));
    await h.until(() => h.responsesFor('b').length === 1);
    expect(h.responsesFor('b')[0]).toEqual({ v: 1, id: 'b', ok: false, error: { code: 'busy' } });
    calls[0](probeResult());
    await h.until(() => h.responsesFor('a').length === 1);
    expect(h.responsesFor('a')[0]).toMatchObject({ ok: true });
    h.input.end();
    await h.done;
  });

  it('still audits a refusal under the limit', async () => {
    const calls = { count: 0 };
    const hostState = { highestEpoch: 5 };
    const h = harness({ handlers: gateHandlers(calls), hostState, maxInFlight: 1 });
    h.send(request('stale', 'gate.start', GATE_START_ARGS, { epoch: 3 }));
    await h.until(() => h.responsesFor('stale').length === 1);
    expect(h.responsesFor('stale')[0]).toEqual({ v: 1, id: 'stale', ok: false, error: { code: 'stale-epoch' } });
    expect(h.auditLines).toHaveLength(1);
    expect(JSON.parse(h.auditLines[0])).toMatchObject({ id: 'stale', outcome: 'stale-epoch' });
    h.send(request('fresh', 'gate.start', GATE_START_ARGS, { epoch: 5 }));
    await h.until(() => h.responsesFor('fresh').length === 1);
    expect(h.responsesFor('fresh')[0]).toMatchObject({ ok: true });
    expect(calls.count).toBe(1);
    h.input.end();
    expect(await h.done).toBe(0);
  });

  it('answers busy once pending refusal audits reach the limit', async () => {
    const calls = { count: 0 };
    const hostState = { highestEpoch: 5 };
    const pending: Array<() => void> = [];
    const h = harness({
      handlers: gateHandlers(calls),
      hostState,
      maxInFlight: 3,
      audit: {
        append: () =>
          new Promise<void>((resolve) => {
            pending.push(resolve);
          }),
      },
    });
    h.send(request('stale', 'gate.start', GATE_START_ARGS, { epoch: 3 }));
    h.send(request('bad', 'gate.start', { ...GATE_START_ARGS, timeoutSeconds: 0 }, { epoch: 6 }));
    await h.until(() => pending.length === 2);
    hostState.highestEpoch = Number.NaN;
    h.send(request('w', 'gate.start', GATE_START_ARGS, { epoch: 6 }));
    await h.until(() => pending.length === 3);
    expect(calls.count).toBe(0);
    h.send(request('over', 'gate.start', GATE_START_ARGS, { epoch: 6 }));
    await h.until(() => h.responsesFor('over').length === 1);
    expect(h.responsesFor('over')[0]).toEqual({ v: 1, id: 'over', ok: false, error: { code: 'busy' } });
    expect(pending).toHaveLength(3);
    for (const resolve of pending) resolve();
    await h.until(() => h.responsesFor('stale').length === 1 && h.responsesFor('bad').length === 1 && h.responsesFor('w').length === 1);
    expect(h.responsesFor('stale')[0]).toMatchObject({ ok: false, error: { code: 'stale-epoch' } });
    expect(h.responsesFor('bad')[0]).toMatchObject({ ok: false, error: { code: 'invalid-args' } });
    expect(h.responsesFor('w')[0]).toMatchObject({ ok: false, error: { code: 'internal' } });
    h.input.end();
    expect(await h.done).toBe(0);
  });

  it('releases the slot when an audit fails', async () => {
    const calls = { count: 0 };
    let failedOnce = false;
    const auditLines: string[] = [];
    const h = harness({
      handlers: gateHandlers(calls),
      hostState: { highestEpoch: 5 },
      maxInFlight: 1,
      audit: {
        append: async (line: string) => {
          if (!failedOnce) {
            failedOnce = true;
            throw new Error('disk full');
          }
          auditLines.push(line);
        },
      },
    });
    h.send(request('stale', 'gate.start', GATE_START_ARGS, { epoch: 3 }));
    await h.until(() => h.responsesFor('stale').length === 1);
    expect(h.responsesFor('stale')[0]).toEqual({ v: 1, id: 'stale', ok: false, error: { code: 'internal' } });
    h.send(request('fresh', 'gate.start', GATE_START_ARGS, { epoch: 5 }));
    await h.until(() => h.responsesFor('fresh').length === 1);
    expect(h.responsesFor('fresh')[0]).not.toMatchObject({ error: { code: 'busy' } });
    expect(h.responsesFor('fresh')[0]).toMatchObject({ ok: true });
    expect(calls.count).toBe(1);
    expect(auditLines).toHaveLength(1);
    expect(JSON.parse(auditLines[0])).toMatchObject({ id: 'fresh', outcome: 'ok' });
    h.input.end();
    expect(await h.done).toBe(0);
  });

  it('a missing or malformed configuration file refuses every verb but host.probe with not-registered', async () => {
    const reasons: Array<'missing' | 'unreadable' | 'malformed'> = ['missing', 'unreadable', 'malformed'];
    for (const reason of reasons) {
      const h = harness({ config: { ok: false, reason } });
      h.send(request('w', 'worktree.inspect', { worktree: '/srv/wt/a', existsPaths: [] }));
      await h.until(() => h.responsesFor('w').length === 1);
      expect(h.responsesFor('w')[0]).toEqual({ v: 1, id: 'w', ok: false, error: { code: 'not-registered' } });
      h.send(request('p'));
      await h.until(() => h.responsesFor('p').length === 1);
      expect(h.responsesFor('p')[0]).toEqual({
        v: 1,
        id: 'p',
        ok: true,
        result: { agentVersion: AGENT, protocolVersion: 1, worktreeRoots: [] },
      });
      h.input.end();
      await h.done;
    }
  });

  it('config refuses relative worktreeRoots, more than 64 worktreeRoots, or auditLogPath outside stateDir or inside a worktree', async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    const dir = await mkdtemp(path.join(TMP_ROOT, 'hostd-config-'));
    const stateDir = path.join(dir, 'state');
    const cases: Array<[string, unknown, boolean]> = [
      ['relative root', { worktreeRoots: ['srv/wt'] }, false],
      ['empty root', { worktreeRoots: [''] }, false],
      ['non-array roots', { worktreeRoots: '/srv/wt' }, false],
      ['null document', null, false],
      ['array document', [], false],
      ['sixty-five roots', { worktreeRoots: Array.from({ length: 65 }, (_, i) => `/srv/wt${i}`) }, false],
      ['sixty-four roots', { worktreeRoots: Array.from({ length: 64 }, (_, i) => `/srv/wt${i}`) }, true],
      ['audit log escaping stateDir', { worktreeRoots: ['/srv/wt'], auditLogPath: '../escape.jsonl' }, false],
      ['empty audit log path', { worktreeRoots: ['/srv/wt'], auditLogPath: '' }, false],
      [
        'audit log inside a worktree',
        { worktreeRoots: [path.join(stateDir, 'wt')], auditLogPath: 'wt/audit.jsonl' },
        false,
      ],
      ['default audit log', { worktreeRoots: ['/srv/wt'] }, true],
    ];
    for (const [name, document, valid] of cases) {
      const configPath = path.join(dir, `${name.replace(/\W+/g, '-')}.json`);
      await writeFile(configPath, JSON.stringify(document));
      const result = await loadConfig(configPath, stateDir);
      expect(result.ok, name).toBe(valid);
      if (valid && result.ok) {
        expect(result.config.auditLogPath).toBe(path.join(stateDir, 'audit.jsonl'));
      }
    }
    expect(await loadConfig(path.join(dir, 'absent.json'), stateDir)).toEqual({ ok: false, reason: 'missing' });
  });

  it('config refuses an audit log whose path escapes stateDir through a symlink', async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    const dir = await mkdtemp(path.join(TMP_ROOT, 'hostd-config-symlink-'));
    const stateDir = path.join(dir, 'state');
    await mkdir(path.join(stateDir, 'logs'), { recursive: true });
    const outsideDir = path.join(dir, 'outside');
    await mkdir(outsideDir, { recursive: true });
    await symlink(outsideDir, path.join(stateDir, 'logs', 'escape'));
    const configPath = path.join(dir, 'symlinked.json');
    await writeFile(configPath, JSON.stringify({ worktreeRoots: ['/srv/wt'], auditLogPath: 'logs/escape/audit.jsonl' }));
    expect(await loadConfig(configPath, stateDir)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('config refuses an audit log whose path runs through a dangling symlink in stateDir', async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    const dir = await mkdtemp(path.join(TMP_ROOT, 'hostd-config-dangling-'));
    const stateDir = path.join(dir, 'state');
    await mkdir(stateDir, { recursive: true });
    const missingOutside = path.join(dir, 'outside', 'not-yet');
    await symlink(missingOutside, path.join(stateDir, 'logs'));
    const configPath = path.join(dir, 'dangling.json');
    await writeFile(configPath, JSON.stringify({ worktreeRoots: ['/srv/wt'], auditLogPath: 'logs/audit.jsonl' }));
    expect(await loadConfig(configPath, stateDir)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('config accepts every key it documents, the rendered repositories included, and refuses any other top-level key', async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    const dir = await mkdtemp(path.join(TMP_ROOT, 'hostd-config-keys-'));
    const stateDir = path.join(dir, 'state');
    const configPath = path.join(dir, 'config.json');
    const load = async (text: string): Promise<ConfigLoadResult> => {
      await writeFile(configPath, text);
      return loadConfig(configPath, stateDir);
    };
    const complete = {
      worktreeRoots: ['/srv/wt'],
      auditLogPath: 'audit.jsonl',
      gateStateDir: path.join(dir, 'gate-jobs'),
      gateCommands: { 'owner/repo': { test: ['/usr/bin/true'] } },
      repositories: ['owner/repo'],
    };
    expect((await load(JSON.stringify(complete))).ok).toBe(true);
    // What `fleet-v2 hostd render-config` prints, unchanged.
    expect((await load(`${JSON.stringify({ worktreeRoots: ['/srv/wt'], repositories: [] }, null, 2)}\n`)).ok).toBe(true);
    const malformed = { ok: false, reason: 'malformed' };
    expect(await load(JSON.stringify({ ...complete, gateCommand: {} }))).toEqual(malformed);
    expect(await load('{"worktreeRoots":["/srv/wt"],"__proto__":{}}')).toEqual(malformed);
    expect(await load('{"worktreeRoots":["/srv/wt"],"constructor":{}}')).toEqual(malformed);
    expect(await load(JSON.stringify({ ...complete, repositories: 'owner/repo' }))).toEqual(malformed);
    expect(await load(JSON.stringify({ ...complete, repositories: [1] }))).toEqual(malformed);
  });

  it('config reads a file of exactly the size limit and refuses one byte more', async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    const dir = await mkdtemp(path.join(TMP_ROOT, 'hostd-config-size-'));
    const stateDir = path.join(dir, 'state');
    const configPath = path.join(dir, 'config.json');
    const text = JSON.stringify({ worktreeRoots: ['/srv/wt'] });
    await writeFile(configPath, text.padEnd(MAX_CONFIG_FILE_BYTES, ' '));
    expect((await loadConfig(configPath, stateDir)).ok).toBe(true);
    await writeFile(configPath, text.padEnd(MAX_CONFIG_FILE_BYTES + 1, ' '));
    expect(await loadConfig(configPath, stateDir)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('config refuses anything but a regular file without waiting for it, and follows a link to one', async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    const dir = await mkdtemp(path.join(TMP_ROOT, 'hostd-config-type-'));
    const stateDir = path.join(dir, 'state');
    const fifo = path.join(dir, 'fifo');
    execFileSync('mkfifo', [fifo]);
    expect(await loadConfig(fifo, stateDir)).toEqual({ ok: false, reason: 'unreadable' });
    expect(await loadConfig(dir, stateDir)).toEqual({ ok: false, reason: 'unreadable' });
    expect(await loadConfig('/dev/zero', stateDir)).toEqual({ ok: false, reason: 'unreadable' });
    await writeFile(path.join(dir, 'real.json'), JSON.stringify({ worktreeRoots: ['/srv/wt'] }));
    await symlink(path.join(dir, 'real.json'), path.join(dir, 'config.json'));
    expect((await loadConfig(path.join(dir, 'config.json'), stateDir)).ok).toBe(true);
  });

  it('an audit log write failure fails closed and refuses the request with internal', async () => {
    const h = harness({
      audit: {
        append: async () => {
          throw new Error('disk full');
        },
      },
    });
    h.send(request('p'));
    await h.until(() => h.responsesFor('p').length === 1);
    expect(h.responsesFor('p')[0]).toEqual({ v: 1, id: 'p', ok: false, error: { code: 'internal' } });
    h.input.end();
    await h.done;
  });

  it('a handler failure returns internal error without corrupting stdout', async () => {
    const handlers = new Map<string, VerbHandler>([
      ['host.probe', { handle: () => ({ ok: true, result: { broken: 1n as unknown as number } }) }],
    ]);
    const h = harness({ handlers });
    h.send(request('bad'));
    await h.until(() => h.responsesFor('bad').length === 1);
    expect(h.responsesFor('bad')[0]).toEqual({ v: 1, id: 'bad', ok: false, error: { code: 'internal' } });
    h.input.end();
    expect(await h.done).toBe(0);
    for (const chunk of h.written) {
      expect(chunk.endsWith('\n')).toBe(true);
      expect(() => JSON.parse(chunk)).not.toThrow();
    }
  });

  it('a typed handler error outcome is answered with its code and audited as that outcome', async () => {
    const codes: Array<VerbHandlerOutcome & { ok: false }> = [
      { ok: false, code: 'path-refused' },
      { ok: false, code: 'invalid-args' },
      { ok: false, code: 'internal' },
    ];
    for (const outcome of codes) {
      const handlers = new Map<string, VerbHandler>([['worktree.inspect', { handle: () => outcome }]]);
      const h = harness({ handlers });
      h.send(request('r1', 'worktree.inspect', { worktree: '/srv/wt/a', existsPaths: [] }));
      await h.until(() => h.responsesFor('r1').length === 1);
      expect(h.responsesFor('r1')[0]).toEqual({ v: 1, id: 'r1', ok: false, error: { code: outcome.code } });
      expect(h.auditLines).toHaveLength(1);
      expect(JSON.parse(h.auditLines[0])).toMatchObject({ id: 'r1', verb: 'worktree.inspect', outcome: outcome.code });
      h.input.end();
      expect(await h.done).toBe(0);
    }
  });

  it('a handler error outcome leaves the session usable for a later success', async () => {
    let refuse = true;
    const handlers = new Map<string, VerbHandler>([
      ['worktree.inspect', { handle: async () => (refuse ? { ok: false, code: 'path-refused' as const } : { ok: true, result: { head: 'abc', status: { bytes: 0, b64: '' }, exists: [] } }) }],
    ]);
    const h = harness({ handlers });
    h.send(request('r1', 'worktree.inspect', { worktree: '/srv/wt/a', existsPaths: [] }));
    await h.until(() => h.responsesFor('r1').length === 1);
    expect(h.responsesFor('r1')[0]).toMatchObject({ ok: false, error: { code: 'path-refused' } });
    refuse = false;
    h.send(request('r2', 'worktree.inspect', { worktree: '/srv/wt/a', existsPaths: [] }));
    await h.until(() => h.responsesFor('r2').length === 1);
    expect(h.responsesFor('r2')[0]).toMatchObject({ ok: true });
    h.input.end();
    expect(await h.done).toBe(0);
  });

  it('a write verb with an epoch below the highest seen is refused stale-epoch and does not invoke the handler', async () => {
    const calls = { count: 0 };
    const h = harness({ handlers: gateHandlers(calls) });
    h.send(request('probe', 'host.probe', {}, { epoch: 5 }));
    await h.until(() => h.responsesFor('probe').length === 1);
    h.send(request('stale', 'gate.start', GATE_START_ARGS, { epoch: 3 }));
    await h.until(() => h.responsesFor('stale').length === 1);
    expect(h.responsesFor('stale')[0]).toEqual({ v: 1, id: 'stale', ok: false, error: { code: 'stale-epoch' } });
    expect(calls.count).toBe(0);
    expect(JSON.parse(h.auditLines[1])).toMatchObject({ id: 'stale', outcome: 'stale-epoch' });
    h.send(request('fresh', 'gate.start', GATE_START_ARGS, { epoch: 5 }));
    await h.until(() => h.responsesFor('fresh').length === 1);
    expect(h.responsesFor('fresh')[0]).toMatchObject({ ok: true });
    expect(calls.count).toBe(1);
    h.input.end();
    expect(await h.done).toBe(0);
  });

  it('a read verb with a lower epoch is still answered, and shared hostState propagates across sessions', async () => {
    const hostState = { highestEpoch: -1 };
    const calls = { count: 0 };
    const first = harness({ handlers: gateHandlers(calls), hostState });
    first.send(request('g1', 'gate.start', GATE_START_ARGS, { epoch: 9 }));
    await first.until(() => first.responsesFor('g1').length === 1);
    expect(first.responsesFor('g1')[0]).toMatchObject({ ok: true });
    first.send(request('p1', 'host.probe', {}, { epoch: 1 }));
    await first.until(() => first.responsesFor('p1').length === 1);
    expect(first.responsesFor('p1')[0]).toMatchObject({ ok: true });
    first.input.end();
    expect(await first.done).toBe(0);
    const second = harness({ handlers: gateHandlers(calls), hostState });
    second.send(request('g2', 'gate.start', GATE_START_ARGS, { epoch: 1 }));
    await second.until(() => second.responsesFor('g2').length === 1);
    expect(second.responsesFor('g2')[0]).toEqual({ v: 1, id: 'g2', ok: false, error: { code: 'stale-epoch' } });
    expect(calls.count).toBe(1);
    second.input.end();
    expect(await second.done).toBe(0);
  });

  it('an invalid-args request does not raise the highest epoch', async () => {
    const hostState = { highestEpoch: -1 };
    const calls = { count: 0 };
    const h = harness({ handlers: gateHandlers(calls), hostState });
    h.send(request('bad', 'gate.start', { ...GATE_START_ARGS, timeoutSeconds: 0 }, { epoch: 50 }));
    await h.until(() => h.responsesFor('bad').length === 1);
    expect(h.responsesFor('bad')[0]).toEqual({ v: 1, id: 'bad', ok: false, error: { code: 'invalid-args' } });
    h.send(request('ok', 'gate.start', GATE_START_ARGS, { epoch: 1 }));
    await h.until(() => h.responsesFor('ok').length === 1);
    expect(h.responsesFor('ok')[0]).toMatchObject({ ok: true });
    expect(calls.count).toBe(1);
    h.input.end();
    expect(await h.done).toBe(0);
  });

  it('a corrupt hostState refuses write verbs with internal and still answers read verbs', async () => {
    for (const highestEpoch of [Number.NaN, -2, 1.5, Number.POSITIVE_INFINITY]) {
      const calls = { count: 0 };
      const h = harness({ handlers: gateHandlers(calls), hostState: { highestEpoch } });
      h.send(request('w', 'gate.start', GATE_START_ARGS, { epoch: 0 }));
      await h.until(() => h.responsesFor('w').length === 1);
      expect(h.responsesFor('w')[0]).toEqual({ v: 1, id: 'w', ok: false, error: { code: 'internal' } });
      expect(calls.count).toBe(0);
      h.send(request('p', 'host.probe', {}, { epoch: 0 }));
      await h.until(() => h.responsesFor('p').length === 1);
      expect(h.responsesFor('p')[0]).toMatchObject({ ok: true });
      h.input.end();
      expect(await h.done).toBe(0);
    }
  });

  it('the per-job key is absent from argv, environment, every file under state dir and the audit log, including invalid-args', async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    const dir = await mkdtemp(path.join(TMP_ROOT, 'hostd-key-'));
    const calls = { count: 0 };
    const h = harness({ handlers: gateHandlers(calls), audit: createFileAuditSink(path.join(dir, 'audit.jsonl')) });
    h.send(request('ok', 'gate.start', GATE_START_ARGS, { epoch: 0 }));
    await h.until(() => h.responsesFor('ok').length === 1);
    h.send(request('bad', 'gate.start', { ...GATE_START_ARGS, timeoutSeconds: 0 }, { epoch: 0 }));
    await h.until(() => h.responsesFor('bad').length === 1);
    h.input.end();
    expect(await h.done).toBe(0);
    expect(h.responsesFor('ok')[0]).toMatchObject({ ok: true });
    expect(h.responsesFor('bad')[0]).toEqual({ v: 1, id: 'bad', ok: false, error: { code: 'invalid-args' } });
    const audit = (await readFile(path.join(dir, 'audit.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(audit.map((entry) => entry['outcome'])).toEqual(['ok', 'invalid-args']);
    // The argv, environment and file assertions would also pass for a stub that never leaks:
    // they guard the session layer only. The digest equality below is the assertion that fails without the fix.
    for (const name of await readdir(dir, { recursive: true })) {
      const full = path.join(dir, name);
      if ((await stat(full)).isFile()) expect(await readFile(full, 'utf8'), name).not.toContain(FLEET_TEST_SESSION_KEY);
    }
    expect(process.argv.join(' ')).not.toContain(FLEET_TEST_SESSION_KEY);
    expect(JSON.stringify(process.env)).not.toContain(FLEET_TEST_SESSION_KEY);
    const canonicalBad = '{"command":"build","jobRef":"abcdef0123456789abcdef01-c1","repository":"repo","runId":"run-1","timeoutSeconds":0,"worktree":"/srv/wt/a"}';
    expect(audit[1]['argsDigest']).toBe(createHash('sha256').update(canonicalBad, 'utf8').digest('hex'));
  });

  it('sessions without an explicit hostState each start their own highest epoch', async () => {
    const calls = { count: 0 };
    const first = harness({ handlers: gateHandlers(calls), omitHostState: true });
    first.send(request('high', 'gate.start', GATE_START_ARGS, { epoch: 7 }));
    await first.until(() => first.responsesFor('high').length === 1);
    first.input.end();
    expect(await first.done).toBe(0);
    expect(first.responsesFor('high')[0]).toMatchObject({ ok: true });

    const second = harness({ handlers: gateHandlers(calls), omitHostState: true });
    second.send(request('low', 'gate.start', GATE_START_ARGS, { epoch: 3 }));
    await second.until(() => second.responsesFor('low').length === 1);
    second.input.end();
    expect(await second.done).toBe(0);
    expect(second.responsesFor('low')[0]).toMatchObject({ ok: true });
    expect(calls.count).toBe(2);
  });

  it('exits 2 on unknown or missing cli arguments and writes nothing to stdout', async () => {
    const bad: string[][] = [
      [],
      ['--bogus'],
      ['--version', '--stdio'],
      ['--stdio'],
      ['--stdio', '--config', '/c.json'],
      ['--stdio', '--state-dir', '/s'],
      ['--stdio', '--config', '', '--state-dir', '/s'],
      ['--stdio', '--config', '/c.json', '--state-dir'],
      ['--stdio', '--config', '/a', '--config', '/b', '--state-dir', '/s'],
      ['--stdio', '--config', '/c.json', '--state-dir', '/s', '--state-dir', '/t'],
      ['--stdio', '--config', '/c.json', '--state-dir', '/s', 'extra'],
    ];
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      for (const argv of bad) {
        expect(parseArgs(argv), argv.join(' ')).toBeUndefined();
        expect(await main(argv), argv.join(' ')).toBe(2);
      }
      expect(stdout).not.toHaveBeenCalled();
      expect(parseArgs(['--stdio', '--state-dir', '/s', '--config', '/c.json'])).toEqual({
        mode: 'stdio',
        configPath: '/c.json',
        stateDir: '/s',
      });
      expect(await main(['--version'])).toBe(0);
      expect(stdout).toHaveBeenCalledTimes(1);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });
});
