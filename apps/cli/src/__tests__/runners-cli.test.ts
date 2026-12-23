/**
 * `fleet-v2 runners list` and `fleet-v2 runners doctor`: the registry file, the
 * heartbeat fetch and the exit-code contract (0 only when every registered
 * runner has a heartbeat age, respectively every non-credential check passes;
 * 1 for refused or unknown; 2 for usage) against a real registry file and an
 * injected fetch.
 */

import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { DoctorLine } from '@fleet/onboarding';

import { formatDoctorLine, runCli, type CliIo } from '../index.js';
import {
  fetchRunnerHeartbeats,
  parseRunnerHeartbeatEnvelope,
  runnersCommand,
  RUNNERS_HELP,
  runnersHelpRequested,
  type RunnersCliOptions,
  type RunnersFetch,
  type RunnersFetchResponse,
} from '../runners.js';

let dir: string;
let registryPath: string;

function entry(runnerId: string): Record<string, unknown> {
  return {
    runnerId,
    host: `host-${runnerId}`,
    leaseScope: 'repo:fleet',
    credentialFile: `/secret/credentials/${runnerId}.token`,
  };
}

function writeRegistry(name: string, content: unknown): string {
  const file = path.join(dir, name);
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'fleet-runners-cli-'));
  registryPath = writeRegistry('registry.json', { schemaVersion: 1, runners: [entry('runner-a'), entry('runner-b')] });
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function capture(): { io: CliIo; out: () => string; err: () => string } {
  let out = '';
  let err = '';
  return {
    io: {
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    },
    out: () => out,
    err: () => err,
  };
}

function reply(body: string, status = 200): RunnersFetchResponse {
  return { status, text: async () => body };
}

function envelope(result: unknown, code = 'OK'): string {
  return JSON.stringify({ operationId: 'op-1', code, result });
}

function fetchReturning(response: RunnersFetchResponse | (() => Promise<RunnersFetchResponse>)): ReturnType<typeof vi.fn> & RunnersFetch {
  return vi.fn(async () => (typeof response === 'function' ? await response() : response)) as unknown as ReturnType<typeof vi.fn> & RunnersFetch;
}

const API = 'http://127.0.0.1:3000';

function options(extra: Partial<RunnersCliOptions> & { env?: Record<string, string | undefined> } = {}): RunnersCliOptions {
  const { env, ...rest } = extra;
  return { env: { FLEET_RUNNER_REGISTRY_PATH: registryPath, FLEET_API_URL: API, ...env }, ...rest };
}

async function run(argv: string[], opts: RunnersCliOptions): Promise<{ code: number; out: string; err: string }> {
  const c = capture();
  const code = await runnersCommand(argv, c.io, opts);
  return { code, out: c.out(), err: c.err() };
}

const ALL_HEARTBEATS = envelope([
  { runnerId: 'runner-a', ageMs: 1200 },
  { runnerId: 'runner-b', ageMs: 30 },
]);

describe('runners list', () => {
  it('lists every registered runner with its heartbeat age and exits 0', async () => {
    const fetchImpl = fetchReturning(reply(ALL_HEARTBEATS));
    const result = await run(['list', '--json'], options({ fetchImpl }));
    expect(result.code).toBe(0);
    const doc = JSON.parse(result.out) as { outcome: string; runners: Array<Record<string, unknown>> };
    expect(doc.outcome).toBe('ok');
    expect(doc.runners.map((r) => [r.runnerId, r.heartbeatAgeMs])).toEqual([
      ['runner-a', 1200],
      ['runner-b', 30],
    ]);
    expect(result.out).not.toContain('/secret/credentials');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, { headers: Record<string, string>; redirect: string }];
    expect(url).toBe('http://127.0.0.1:3000/v1/runners');
    expect(init.headers.authorization).toBeUndefined();
    expect(init.redirect).toBe('error');
  });

  it('prints formatted lines without --json and ignores extra runners in the response', async () => {
    const fetchImpl = fetchReturning(
      reply(envelope([{ runnerId: 'runner-a', ageMs: 5 }, { runnerId: 'runner-b', ageMs: 6 }, { runnerId: 'other', ageMs: 7 }])),
    );
    const result = await run(['list'], options({ fetchImpl }));
    expect(result.code).toBe(0);
    expect(result.out).toContain('outcome: ok');
    expect(result.out).toContain('runner-a host=host-runner-a scope=repo:fleet heartbeat=5ms');
    expect(result.out).not.toContain('other');
  });

  it('sends the bearer token over loopback http and over https', async () => {
    const loopback = fetchReturning(reply(ALL_HEARTBEATS));
    expect((await run(['list'], options({ fetchImpl: loopback, token: 'tok-1' }))).code).toBe(0);
    expect((loopback.mock.calls[0] as [string, { headers: Record<string, string> }])[1].headers.authorization).toBe('Bearer tok-1');
    const remote = fetchReturning(reply(ALL_HEARTBEATS));
    const result = await run(
      ['list'],
      options({ fetchImpl: remote, token: 'tok-2', env: { FLEET_API_URL: 'https://fleet.example.test/base/' } }),
    );
    expect(result.code).toBe(0);
    expect((remote.mock.calls[0] as [string])[0]).toBe('https://fleet.example.test/base/v1/runners');
  });

  it('refuses when FLEET_RUNNER_REGISTRY_PATH is missing or blank', async () => {
    for (const value of [undefined, '', '   ']) {
      const fetchImpl = fetchReturning(reply(ALL_HEARTBEATS));
      const result = await run(['list', '--json'], options({ fetchImpl, env: { FLEET_RUNNER_REGISTRY_PATH: value } }));
      expect(result.code).toBe(1);
      expect(JSON.parse(result.out)).toEqual({ outcome: 'refused', reason: 'registry-path-missing', runners: [] });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('refuses when registry file is unreadable or malformed', async () => {
    const cases: Array<[string, string]> = [
      [path.join(dir, 'absent.json'), 'missing'],
      [writeRegistry('bad-json.json', '{not json'), 'invalid-json'],
      [writeRegistry('bad-shape.json', { runners: [] }), 'invalid-shape'],
      [writeRegistry('bad-version.json', { schemaVersion: 2, runners: [] }), 'unknown-version'],
      [writeRegistry('dup.json', { schemaVersion: 1, runners: [entry('runner-a'), entry('runner-a')] }), 'duplicate-runner'],
      [writeRegistry('bad-entry.json', { schemaVersion: 1, runners: [{ runnerId: 'x' }] }), 'invalid-entry'],
      [writeRegistry('big.json', ' '.repeat(262_145)), 'too-large'],
      [
        writeRegistry('many.json', {
          schemaVersion: 1,
          runners: Array.from({ length: 257 }, (_unused, i) => entry(`runner-${i}`)),
        }),
        'too-many-runners',
      ],
      [writeRegistry('hostile.json', { schemaVersion: 1, runners: [{ ...entry('runner-a'), host: 'h'.repeat(5000) }] }), 'hostile-input'],
      [dir, 'unreadable'],
    ];
    for (const [file, reason] of cases) {
      const fetchImpl = fetchReturning(reply(ALL_HEARTBEATS));
      const result = await run(['list', '--json'], options({ fetchImpl, env: { FLEET_RUNNER_REGISTRY_PATH: file } }));
      expect(result.code).toBe(1);
      expect(JSON.parse(result.out)).toEqual({ outcome: 'refused', reason, runners: [] });
      expect(result.out).not.toContain(dir);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('reports unknown and exits 1 when FLEET_API_URL is missing or invalid', async () => {
    const cases: Array<[string | undefined, string]> = [
      [undefined, 'api-url-missing'],
      ['  ', 'api-url-missing'],
      ['not a url', 'api-url-invalid'],
      ['ftp://127.0.0.1/x', 'api-url-invalid'],
      ['http://user:pw@127.0.0.1:3000', 'api-url-invalid'],
    ];
    for (const [url, reason] of cases) {
      const fetchImpl = fetchReturning(reply(ALL_HEARTBEATS));
      const result = await run(['list', '--json'], options({ fetchImpl, env: { FLEET_API_URL: url } }));
      expect(result.code).toBe(1);
      const doc = JSON.parse(result.out) as { outcome: string; reason: string; runners: Array<{ heartbeatAgeMs: unknown }> };
      expect(doc.outcome).toBe('unknown');
      expect(doc.reason).toBe(reason);
      expect(doc.runners.map((r) => r.heartbeatAgeMs)).toEqual([null, null]);
      expect(result.out).not.toContain('pw');
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('refuses to send bearer token over non-loopback http FLEET_API_URL', async () => {
    const fetchImpl = fetchReturning(reply(ALL_HEARTBEATS));
    const result = await run(
      ['list', '--json'],
      options({ fetchImpl, token: 'secret-token', env: { FLEET_API_URL: 'http://fleet.example.test' } }),
    );
    expect(result.code).toBe(1);
    const doc = JSON.parse(result.out) as { outcome: string; reason: string; runners: Array<{ heartbeatAgeMs: unknown }> };
    expect(doc).toMatchObject({ outcome: 'unknown', reason: 'api-url-invalid' });
    expect(doc.runners.map((r) => r.heartbeatAgeMs)).toEqual([null, null]);
    expect(result.out).not.toContain('secret-token');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sends the token of the configured file, and nothing when that file is not usable', async () => {
    const token = 'r'.repeat(43);
    const file = path.join(realpathSync(dir), 'read-token');
    const env = { FLEET_SHADOW_PULL_READ_TOKEN_FILE: file };
    writeFileSync(file, `${token}\n`);
    chmodSync(file, 0o600);
    for (const command of ['list', 'doctor']) {
      const fetchImpl = fetchReturning(reply(ALL_HEARTBEATS));
      const result = await run([command], options({ fetchImpl, env }));
      const [, init] = fetchImpl.mock.calls[0] as [string, { headers: Record<string, string> }];
      expect([result.code, init.headers.authorization]).toEqual([0, `Bearer ${token}`]);
      expect(result.out + result.err).not.toContain(token);
    }
    chmodSync(file, 0o644);
    const fetchImpl = fetchReturning(reply(ALL_HEARTBEATS));
    const listed = await run(['list'], options({ fetchImpl, env }));
    expect([listed.code, listed.out.split('\n')[0]]).toEqual([1, 'outcome: unknown (token-unavailable)']);
    expect((await run(['doctor'], options({ fetchImpl, env }))).code).toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('treats 127.0.0.256 as non-loopback when a bearer token is present', async () => {
    const fetchImpl = fetchReturning(reply(ALL_HEARTBEATS));
    const result = await run(
      ['list', '--json'],
      options({ fetchImpl, token: 'secret-token', env: { FLEET_API_URL: 'http://127.0.0.256:3000' } }),
    );
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toMatchObject({ outcome: 'unknown', reason: 'api-url-invalid' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reports unknown with reason unreachable when fetch fails or times out', async () => {
    const rejecting = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED 10.1.2.3:3000 secret');
    }) as unknown as RunnersFetch;
    const failed = await run(['list', '--json'], options({ fetchImpl: rejecting }));
    expect(failed.code).toBe(1);
    expect(JSON.parse(failed.out)).toMatchObject({ outcome: 'unknown', reason: 'unreachable' });
    expect(failed.out).not.toContain('ECONNREFUSED');

    const hanging: RunnersFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const timedOut = await run(['list', '--json'], options({ fetchImpl: hanging, timeoutMs: 20 }));
    expect(timedOut.code).toBe(1);
    expect(JSON.parse(timedOut.out)).toMatchObject({ outcome: 'unknown', reason: 'unreachable' });

    const ignoresSignal: RunnersFetch = () => new Promise(() => undefined);
    const stuck = await fetchRunnerHeartbeats(API, { fetchImpl: ignoresSignal, timeoutMs: 20 });
    expect(stuck).toEqual({ ok: false, reason: 'unreachable' });
  });

  it('reports http-error for a non-2xx status', async () => {
    const result = await run(['list', '--json'], options({ fetchImpl: fetchReturning(reply('{}', 503)) }));
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toMatchObject({ outcome: 'unknown', reason: 'http-error' });
  });

  it('returns unreachable when response body read fails', async () => {
    const rejectingText: RunnersFetchResponse = {
      status: 200,
      text: async () => {
        throw new Error('stream reset');
      },
    };
    expect(await fetchRunnerHeartbeats(API, { fetchImpl: fetchReturning(rejectingText) })).toEqual({ ok: false, reason: 'unreachable' });
    const throwingText: RunnersFetchResponse = {
      status: 200,
      text: () => {
        throw new Error('sync failure');
      },
    };
    expect(await fetchRunnerHeartbeats(API, { fetchImpl: fetchReturning(throwingText) })).toEqual({ ok: false, reason: 'unreachable' });
    const result = await run(['list', '--json'], options({ fetchImpl: fetchReturning(rejectingText) }));
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toMatchObject({ outcome: 'unknown', reason: 'unreachable' });
  });

  it('reports unknown with invalid-response on non-array result, null, or throwing getter', async () => {
    const bodies = [
      envelope(null),
      envelope({ not: 'an array' }),
      envelope([{ runnerId: 'runner-a' }]),
      envelope([{ runnerId: 'runner-a', ageMs: -1 }]),
      envelope([{ runnerId: 'runner-a', ageMs: 1 }, { runnerId: 'runner-a', ageMs: 2 }]),
      envelope([], 'NOT_IMPLEMENTED'),
      '[]',
      'null',
      'not json',
      '',
    ];
    for (const body of bodies) {
      const result = await run(['list', '--json'], options({ fetchImpl: fetchReturning(reply(body)) }));
      expect(result.code).toBe(1);
      expect(JSON.parse(result.out)).toMatchObject({ outcome: 'unknown', reason: 'invalid-response' });
    }
    const getter = {
      code: 'OK',
      get result(): unknown {
        throw new Error('getter ran');
      },
    };
    expect(parseRunnerHeartbeatEnvelope(getter)).toEqual({ ok: false, reason: 'invalid-response' });
    let touched = false;
    const itemGetter = {
      code: 'OK',
      result: [
        {
          runnerId: 'runner-a',
          get ageMs(): number {
            touched = true;
            return 1;
          },
        },
      ],
    };
    expect(parseRunnerHeartbeatEnvelope(itemGetter)).toEqual({ ok: false, reason: 'invalid-response' });
    expect(touched).toBe(false);
    const proxied = new Proxy({ code: 'OK', result: [] }, {});
    expect(parseRunnerHeartbeatEnvelope(proxied)).toEqual({ ok: false, reason: 'invalid-response' });
    const proxiedList = { code: 'OK', result: new Proxy([], {}) };
    expect(parseRunnerHeartbeatEnvelope(proxiedList)).toEqual({ ok: false, reason: 'invalid-response' });
    expect(parseRunnerHeartbeatEnvelope({ code: 'OK', result: [] })).toEqual({ ok: true, heartbeats: [] });
  });

  it('reports unknown with invalid-response on an oversized response body', async () => {
    const huge = envelope([{ runnerId: 'runner-a', ageMs: 1 }]).padEnd(262_145, ' ');
    const byBody = await fetchRunnerHeartbeats(API, { fetchImpl: fetchReturning(reply(huge)) });
    expect(byBody).toEqual({ ok: false, reason: 'invalid-response' });
    const text = vi.fn(async () => huge);
    const byHeader = await fetchRunnerHeartbeats(API, {
      fetchImpl: fetchReturning({ status: 200, headers: new Headers({ 'content-length': '999999' }), text }),
    });
    expect(byHeader).toEqual({ ok: false, reason: 'invalid-response' });
    expect(text).not.toHaveBeenCalled();
    const streamed = await fetchRunnerHeartbeats(API, {
      fetchImpl: fetchReturning(new Response(huge, { status: 200 }) as unknown as RunnersFetchResponse),
    });
    expect(streamed).toEqual({ ok: false, reason: 'invalid-response' });
    const streamedOk = await fetchRunnerHeartbeats(API, {
      fetchImpl: fetchReturning(new Response(ALL_HEARTBEATS, { status: 200 }) as unknown as RunnersFetchResponse),
    });
    expect(streamedOk).toEqual({
      ok: true,
      heartbeats: [
        { runnerId: 'runner-a', ageMs: 1200 },
        { runnerId: 'runner-b', ageMs: 30 },
      ],
    });
  });

  it('reports unknown when timeout budget is exhausted or invalid', async () => {
    for (const timeoutMs of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const fetchImpl = fetchReturning(reply(ALL_HEARTBEATS));
      expect(await fetchRunnerHeartbeats(API, { fetchImpl, timeoutMs })).toEqual({ ok: false, reason: 'unreachable' });
      const result = await run(['list', '--json'], options({ fetchImpl, timeoutMs }));
      expect(result.code).toBe(1);
      expect(JSON.parse(result.out)).toMatchObject({ outcome: 'unknown', reason: 'unreachable' });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('reports unknown and exits 1 when heartbeat response omits a registered runner', async () => {
    const fetchImpl = fetchReturning(reply(envelope([{ runnerId: 'runner-a', ageMs: 10 }])));
    const result = await run(['list', '--json'], options({ fetchImpl }));
    expect(result.code).toBe(1);
    const doc = JSON.parse(result.out) as { outcome: string; reason: string; runners: Array<{ runnerId: string; heartbeatAgeMs: number | null }> };
    expect(doc.outcome).toBe('unknown');
    expect(doc.reason).toBe('incomplete-heartbeats');
    expect(doc.runners.map((r) => [r.runnerId, r.heartbeatAgeMs])).toEqual([
      ['runner-a', 10],
      ['runner-b', null],
    ]);
    const text = await run(['list'], options({ fetchImpl: fetchReturning(reply(envelope([]))) }));
    expect(text.code).toBe(1);
    expect(text.out).toContain('outcome: unknown (incomplete-heartbeats)');
    expect(text.out).toContain('heartbeat=unknown');
  });
});

describe('runners doctor', () => {
  it('doctor: missing registry file reports unknown and exits 1', async () => {
    const fetchImpl = fetchReturning(reply(ALL_HEARTBEATS));
    const absent = await run(
      ['doctor'],
      options({ fetchImpl, env: { FLEET_RUNNER_REGISTRY_PATH: path.join(dir, 'absent.json') } }),
    );
    expect(absent.code).toBe(1);
    expect(absent.out).toContain('UNKNOWN installation runner-registry runner-registry — runner registry unreadable: missing');
    for (const blank of [undefined, '', '   ']) {
      const result = await run(['doctor'], options({ fetchImpl, env: { FLEET_RUNNER_REGISTRY_PATH: blank } }));
      expect(result.code).toBe(1);
      expect(result.out).toContain('runner registry unreadable: missing');
    }
    expect(absent.out).not.toContain('PASS');
  });

  it('doctor: malformed registry file is refused and exits 1', async () => {
    const fetchImpl = fetchReturning(reply(ALL_HEARTBEATS));
    const result = await run(
      ['doctor'],
      options({ fetchImpl, env: { FLEET_RUNNER_REGISTRY_PATH: writeRegistry('doctor-bad.json', '{not json') } }),
    );
    expect(result.code).toBe(1);
    expect(result.out).toContain('UNKNOWN installation runner-registry runner-registry — runner registry unreadable: invalid-json');
    expect(result.out).not.toContain('PASS');
  });

  it('doctor: stale heartbeat reports failed and exits 1', async () => {
    const fetchImpl = fetchReturning(
      reply(envelope([
        { runnerId: 'runner-a', ageMs: 300_000 },
        { runnerId: 'runner-b', ageMs: 30 },
      ])),
    );
    const result = await run(['doctor'], options({ fetchImpl }));
    expect(result.code).toBe(1);
    expect(result.out).toContain('FAIL host runner-a heartbeat-age');
    expect(result.out).toContain('PASS host runner-b heartbeat-age');
    expect(result.out).not.toContain('UNKNOWN host');
  });

  it('doctor: unreachable API reports unknown, never ok, and exits 1', async () => {
    const rejecting = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED 10.1.2.3:3000 secret');
    }) as unknown as RunnersFetch;
    for (const env of [{ FLEET_API_URL: API }, { FLEET_API_URL: undefined }]) {
      const result = await run(['doctor'], options({ fetchImpl: rejecting, env }));
      expect(result.code).toBe(1);
      expect(result.out).toContain('UNKNOWN host runner-a heartbeat-age');
      expect(result.out).toContain('UNKNOWN host runner-b heartbeat-age');
      expect(result.out).not.toContain('PASS host runner-a heartbeat-age');
      expect(result.out).not.toContain('PASS host runner-b heartbeat-age');
      expect(result.out).not.toContain('ECONNREFUSED');
    }
  });

  it('doctor: a runner omitted from the heartbeat response reports unknown and exits 1', async () => {
    const fetchImpl = fetchReturning(reply(envelope([{ runnerId: 'runner-a', ageMs: 10 }])));
    const result = await run(['doctor'], options({ fetchImpl }));
    expect(result.code).toBe(1);
    expect(result.out).toContain('PASS host runner-a heartbeat-age');
    expect(result.out).toContain('UNKNOWN host runner-b heartbeat-age');
  });

  it('doctor: exits 0 on a healthy registry with valid heartbeats although the credential line is UNKNOWN', async () => {
    const fetchImpl = fetchReturning(reply(ALL_HEARTBEATS));
    const result = await run(['doctor'], options({ fetchImpl }));
    expect(result.code).toBe(0);
    expect(result.out).toContain('PASS host runner-a heartbeat-age');
    expect(result.out).toContain('PASS host runner-b heartbeat-age');
    expect(result.out).toContain('UNKNOWN credential runner-a credential-mode');
    expect(result.out).toContain('UNKNOWN credential runner-b credential-mode');
  });

  it('doctor: no credential path or token appears in any output, text or json', async () => {
    for (const argv of [['doctor'], ['doctor', '--json']]) {
      const fetchImpl = fetchReturning(reply(ALL_HEARTBEATS));
      const result = await run(argv, options({ fetchImpl, token: 'tok-doctor' }));
      expect(result.out).not.toContain('/secret/credentials');
      expect(result.out).not.toContain('.token');
      expect(result.out).not.toContain('tok-doctor');
      expect(result.err).not.toContain('/secret/credentials');
      expect(result.err).not.toContain('tok-doctor');
    }
  });

  it('doctor --json prints one JSON document per line with the credential subject replaced by the runner id', async () => {
    const fetchImpl = fetchReturning(reply(ALL_HEARTBEATS));
    const result = await run(['doctor', '--json'], options({ fetchImpl }));
    expect(result.code).toBe(0);
    const lines = result.out
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as DoctorLine);
    expect(lines).toHaveLength(6);
    for (const line of lines) {
      expect(Object.keys(line).sort()).toEqual(['check', 'detail', 'scope', 'status', 'subject']);
    }
    const credentials = lines.filter((line) => line.scope === 'credential');
    expect(credentials.map((line) => [line.subject, line.check, line.status])).toEqual([
      ['runner-a', 'credential-mode', 'UNKNOWN'],
      ['runner-b', 'credential-mode', 'UNKNOWN'],
    ]);
    expect(result.out).not.toContain('/secret/credentials');
    expect(result.out).toBe(
      `${lines
        .map((line) => JSON.stringify(line))
        .join('\n')}\n`,
    );
    const text = await run(['doctor'], options({ fetchImpl: fetchReturning(reply(ALL_HEARTBEATS)) }));
    expect(text.out).toBe(`${lines.map((line) => formatDoctorLine(line)).join('\n')}\n`);
  });

  it('doctor: exits 2 on an unknown flag or a duplicate --json', async () => {
    for (const argv of [['doctor', 'extra'], ['doctor', '--yes'], ['doctor', '--json', '--json'], ['doctor', '--json', '-h']]) {
      const fetchImpl = fetchReturning(reply(ALL_HEARTBEATS));
      const result = await run(argv, options({ fetchImpl }));
      expect(result.code).toBe(2);
      expect(result.out).toBe('');
      expect(result.err).toContain('Invalid runners arguments');
      expect(result.err).toContain(RUNNERS_HELP);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });
});

describe('runners help and usage', () => {
  it('answers help tokens with exit 0 on stdout', async () => {
    for (const argv of [['help'], ['--help'], ['-h'], ['list', '--help'], ['list', '-h'], ['doctor', '--help'], ['doctor', '-h']]) {
      expect(runnersHelpRequested(argv)).toBe(true);
      const result = await run(argv, {});
      expect(result.code).toBe(0);
      expect(result.out).toBe(`${RUNNERS_HELP}\n`);
      expect(result.err).toBe('');
    }
    expect(runnersHelpRequested(['list'])).toBe(false);
    expect(runnersHelpRequested(['list', '--json', '-h'])).toBe(false);
  });

  it('exits 2 on unknown subcommands or invalid flags', async () => {
    const cases = [[], ['bogus'], ['doctor', 'extra'], ['list', 'extra'], ['list', '--json', '--json'], ['list', '--yes'], ['list', '--json', 'x'], ['--json']];
    for (const argv of cases) {
      const fetchImpl = fetchReturning(reply(ALL_HEARTBEATS));
      const result = await run(argv, options({ fetchImpl }));
      expect(result.code).toBe(2);
      expect(result.out).toBe('');
      expect(result.err).toContain('Invalid runners arguments');
      expect(result.err).toContain(RUNNERS_HELP);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });
});

describe('runners through runCli', () => {
  it('dispatches before the installation is loaded and answers help', async () => {
    const help = capture();
    expect(await runCli(['runners', '--help'], help.io)).toBe(0);
    expect(help.out()).toBe(`${RUNNERS_HELP}\n`);

    const c = capture();
    const fetchImpl = fetchReturning(reply(ALL_HEARTBEATS));
    const code = await runCli(
      ['runners', 'list', '--json'],
      c.io,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      options({ fetchImpl }),
    );
    expect(code).toBe(0);
    expect(JSON.parse(c.out())).toMatchObject({ outcome: 'ok' });

    const usage = capture();
    expect(await runCli(['runners', 'bogus'], usage.io)).toBe(2);
  });
});
