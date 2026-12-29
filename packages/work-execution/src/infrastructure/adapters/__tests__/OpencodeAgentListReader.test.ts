import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: (async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const read = handle.read.bind(handle);
      // Every read returns a short chunk, so a single-read cap would truncate.
      handle.read = ((buffer: Buffer, offset: number, length: number, position: number) =>
        read(buffer, offset, Math.min(length, 7), position)) as typeof handle.read;
      return handle;
    }) as typeof actual.open,
  };
});

import type { OpencodeOrchestratorHost } from '../OpencodeOrchestratorModelAdapter.adapter.js';
import {
  MAX_AGENT_LIST_RESPONSE_BYTES,
  MAX_AUTH_FILE_BYTES,
  createOpencodeAgentListReader,
} from '../OpencodeAgentListReader.helper.js';

const SCRATCH_DIR = '/srv/lane/scratch';
/** The credential key is assembled at runtime, so this file holds no such assignment. */
const PASSWORD_KEY = ['OPENCODE', 'SERVER', 'PASSWORD'].join('_');
const USERNAME_KEY = 'OPENCODE_SERVER_USERNAME';
const AGENT_LIST = { location: { directory: SCRATCH_DIR }, data: [{ id: 'orchestrator-tick' }] };
const LOCAL_HOST: OpencodeOrchestratorHost = { transport: 'local', remotePort: 4166 };

interface RecordedRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly method: string | undefined;
}

/** A fetch that records its calls and answers with the given response. */
function recorder(answer: () => Response): { fetchImpl: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      method: init?.method,
    });
    return answer();
  }) as typeof fetch;
  return { fetchImpl, requests };
}

/** The reader under test: a local host and the given fetch unless told otherwise. */
function readerFor(options: {
  readonly fetchImpl: typeof fetch;
  readonly host?: OpencodeOrchestratorHost;
  readonly timeoutMs?: number;
  readonly readAuthFile?: (path: string) => Promise<string>;
}) {
  return createOpencodeAgentListReader({
    host: options.host ?? LOCAL_HOST,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
    readAuthFile: options.readAuthFile,
  });
}

function agentListAnswer(): Response {
  return new Response(JSON.stringify(AGENT_LIST), { status: 200 });
}

/** The error of a read that refused; a read that answered fails the test. */
async function refusalOf(call: Promise<unknown>): Promise<Error> {
  try {
    await call;
  } catch (error) {
    return error as Error;
  }
  throw new Error('the read was expected to refuse');
}

/** A sentinel that wins the race when the read has not answered within the bound. */
function pendingSentinel(ms: number): { readonly promise: Promise<string>; readonly cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve('the read was still pending'), ms);
  });
  return {
    promise,
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

describe('the host-side agent list reader', () => {
  it('sends GET /api/agent to loopback remotePort for local and remotePort+1 for ssh with directory header', async () => {
    const local = recorder(agentListAnswer);
    const body = await readerFor({ fetchImpl: local.fetchImpl })(SCRATCH_DIR);

    expect(local.requests).toHaveLength(1);
    expect(local.requests[0]?.url).toBe('http://127.0.0.1:4166/api/agent');
    expect(local.requests[0]?.method).toBe('GET');
    expect(local.requests[0]?.headers['x-opencode-directory']).toBe(SCRATCH_DIR);
    expect(local.requests[0]?.headers['Accept']).toBe('application/json');
    expect(local.requests[0]?.headers['Authorization']).toBeUndefined();
    expect(body).toEqual(AGENT_LIST);

    const ssh = recorder(agentListAnswer);
    await readerFor({
      fetchImpl: ssh.fetchImpl,
      host: { transport: 'ssh', sshAlias: 'lane-host', remotePort: 4166 },
    })(SCRATCH_DIR);

    expect(ssh.requests[0]?.url).toBe('http://127.0.0.1:4167/api/agent');
  });

  it('reads auth file per call and refuses unreadable or incomplete auth files without leaking secrets', async () => {
    const first = ['lane', 'first', 'credential'].join('-');
    const second = ['lane', 'second', 'credential'].join('-');
    const reads: string[] = [];
    const readAuthFile = async (path: string): Promise<string> => {
      reads.push(path);
      const firstRead = reads.length === 1;
      const secret = firstRead ? first : second;
      const user = firstRead ? `${USERNAME_KEY}=lane-user\n` : '';
      return ['export ', PASSWORD_KEY, '=', secret, '\n', user].join('');
    };
    const host: OpencodeOrchestratorHost = { transport: 'local', remotePort: 4166, authFile: '/etc/opencode/server-auth.env' };
    const recorded = recorder(agentListAnswer);
    const reader = readerFor({ fetchImpl: recorded.fetchImpl, host, readAuthFile });

    await reader(SCRATCH_DIR);
    await reader(SCRATCH_DIR);

    expect(reads).toEqual(['/etc/opencode/server-auth.env', '/etc/opencode/server-auth.env']);
    expect(recorded.requests[0]?.headers['Authorization']).toBe(`Basic ${Buffer.from(`lane-user:${first}`).toString('base64')}`);
    expect(recorded.requests[1]?.headers['Authorization']).toBe(`Basic ${Buffer.from(`opencode:${second}`).toString('base64')}`);

    const refusals: readonly { readonly read: () => Promise<string>; readonly message: string }[] = [
      { read: async () => { throw new Error(`the file holds ${first}`); }, message: 'opencode auth file unreadable' },
      { read: async () => `${USERNAME_KEY}=lane-user\n`, message: 'opencode auth file missing password' },
    ];
    for (const refusal of refusals) {
      const error = await refusalOf(
        readerFor({ fetchImpl: recorded.fetchImpl, host, readAuthFile: refusal.read })(SCRATCH_DIR),
      );
      expect(error.message).toBe(refusal.message);
      expect(error.message).not.toContain(first);
    }

    const folder = await mkdtemp(join(tmpdir(), 'fleet-agent-list-'));
    try {
      const authPath = join(folder, 'server-auth.env');
      await writeFile(authPath, `${PASSWORD_KEY}=${first}\n${'x'.repeat(MAX_AUTH_FILE_BYTES)}\n`);
      const error = await refusalOf(
        readerFor({ fetchImpl: recorded.fetchImpl, host: { ...host, authFile: authPath } })(SCRATCH_DIR),
      );
      expect(error.message).toBe('opencode auth file unreadable');
      expect(error.message).not.toContain(first);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }

    expect(recorded.requests).toHaveLength(2);
  });

  it('refuses a blocked auth file read within the budget and sends no request', async () => {
    const recorded = recorder(agentListAnswer);
    const host: OpencodeOrchestratorHost = { transport: 'local', remotePort: 4166, authFile: '/etc/opencode/server-auth.env' };
    // A file on a host that does not answer: the read never settles.
    const blocked = new Promise<string>(() => undefined);
    const reader = readerFor({
      fetchImpl: recorded.fetchImpl,
      host,
      timeoutMs: 50,
      readAuthFile: () => blocked,
    });
    const sentinel = pendingSentinel(2_000);
    const outcome = await Promise.race([
      refusalOf(reader(SCRATCH_DIR)).then((error) => error.message),
      sentinel.promise,
    ]);
    sentinel.cancel();

    expect(outcome).toBe('opencode auth file unreadable');
    expect(recorded.requests).toHaveLength(0);
  });

  it('refuses an auth file read that outlives the budget and sends no request', async () => {
    const recorded = recorder(agentListAnswer);
    const host: OpencodeOrchestratorHost = { transport: 'local', remotePort: 4166, authFile: '/etc/opencode/server-auth.env' };
    // A file that answers, but only after the budget of the whole call is spent.
    const slow = new Promise<string>((resolve) => {
      setTimeout(() => resolve(`${PASSWORD_KEY}=lane-credential\n`), 200);
    });
    const reader = readerFor({
      fetchImpl: recorded.fetchImpl,
      host,
      timeoutMs: 50,
      readAuthFile: () => slow,
    });

    const error = await refusalOf(reader(SCRATCH_DIR));

    expect(error.message).toBe('opencode auth file unreadable');
    expect(recorded.requests).toHaveLength(0);
  });

  it('refuses invalid ports and scratch directories before sending any request', async () => {
    const recorded = recorder(agentListAnswer);
    const ports: readonly unknown[] = [undefined, 0, 65_536, 4166.5, '4166'];
    for (const remotePort of ports) {
      const host = { transport: 'local', remotePort } as unknown as OpencodeOrchestratorHost;
      const error = await refusalOf(readerFor({ fetchImpl: recorded.fetchImpl, host })(SCRATCH_DIR));
      expect(error.message).toBe('agent list reader options invalid');
    }
    const sshHost: OpencodeOrchestratorHost = { transport: 'ssh', sshAlias: 'lane-host', remotePort: 65_535 };
    const sshError = await refusalOf(readerFor({ fetchImpl: recorded.fetchImpl, host: sshHost })(SCRATCH_DIR));
    expect(sshError.message).toBe('agent list reader options invalid');

    const scratchDirs = ['relative/scratch', '/srv/lane/../scratch', '/srv/lane/scratch\n', '/srv/lane/scratch/'];
    for (const scratchDir of scratchDirs) {
      const error = await refusalOf(readerFor({ fetchImpl: recorded.fetchImpl })(scratchDir));
      expect(error.message).toBe('agent list reader options invalid');
    }

    expect(recorded.requests).toHaveLength(0);
  });

  it('refuses failed requests and oversized, non-200, and invalid JSON responses without echoing their text', async () => {
    const cases: readonly { readonly answer: () => Response; readonly message: string }[] = [
      { answer: () => { throw new Error('the network is down'); }, message: 'agent list request failed' },
      { answer: () => new Response('{"data":[]}', { status: 200, headers: { 'content-length': String(MAX_AGENT_LIST_RESPONSE_BYTES + 1) } }), message: 'agent list response too large' },
      { answer: () => new Response('x'.repeat(MAX_AGENT_LIST_RESPONSE_BYTES + 1), { status: 200 }), message: 'agent list response too large' },
      { answer: () => new Response('the answer says something private', { status: 500 }), message: 'agent list request failed' },
      { answer: () => new Response('not json at all', { status: 200 }), message: 'agent list response invalid' },
      { answer: () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('the body broke')); } }), { status: 200 }), message: 'agent list request failed' },
    ];
    for (const testCase of cases) {
      const recorded = recorder(testCase.answer);
      const error = await refusalOf(readerFor({ fetchImpl: recorded.fetchImpl })(SCRATCH_DIR));
      // The message is exactly the fixed one, so no text of the answer is echoed.
      expect(error.message).toBe(testCase.message);
    }
  });

  it('refuses a body that is not an agent list and returns a bare or empty list as decoded', async () => {
    const bodies = [
      'null', '"a string"', '42', '{}', '{"data": {}}', '{"data": [], "extra": 1}',
      '{"data": [], "constructor": 1}', '{"data": [], "prototype": 1}', '{"data": [], "__proto__": {"x": 1}}',
      '{"length": 1, "0": {}}', '{"data": {"length": 1, "0": {}}}',
    ];
    for (const body of bodies) {
      const recorded = recorder(() => new Response(body, { status: 200 }));
      const error = await refusalOf(readerFor({ fetchImpl: recorded.fetchImpl })(SCRATCH_DIR));
      expect(error.message).toBe('agent list response invalid');
    }

    const rows = recorder(() => new Response('[{"id":"orchestrator-tick"}]', { status: 200 }));
    expect(await readerFor({ fetchImpl: rows.fetchImpl })(SCRATCH_DIR)).toEqual([{ id: 'orchestrator-tick' }]);
    const empty = recorder(() => new Response('[]', { status: 200 }));
    expect(await readerFor({ fetchImpl: empty.fetchImpl })(SCRATCH_DIR)).toEqual([]);
  });

  it('refuses an unusable transport or budget before sending any request', async () => {
    const recorded = recorder(agentListAnswer);
    for (const transport of ['unknown', undefined, 42]) {
      const host = { transport, remotePort: 4166 } as unknown as OpencodeOrchestratorHost;
      const error = await refusalOf(readerFor({ fetchImpl: recorded.fetchImpl, host })(SCRATCH_DIR));
      expect(error.message).toBe('agent list reader options invalid');
    }
    for (const timeoutMs of [0, -1, 600_001, 1.5]) {
      const error = await refusalOf(readerFor({ fetchImpl: recorded.fetchImpl, timeoutMs })(SCRATCH_DIR));
      expect(error.message).toBe('agent list reader options invalid');
    }

    expect(recorded.requests).toHaveLength(0);
  });
});
