/**
 * The limits on a command's payload, driven through `runCli`: the size of a
 * `--json` text and the key names some commands accept. `coordination
 * request-decision` records what it accepts, so the store shows whether a
 * command ran.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli, type CliIo } from '../index.js';

const LIMIT = 131_072;
const TOO_LARGE = `--json payload is larger than ${LIMIT} bytes\n`;

function decisionRequest(pad: string): string {
  return JSON.stringify({
    requestId: 'req-size',
    projectId: 'proj-size',
    kind: 'action-decision',
    actionScope: 'forge:merge-pr',
    expectedHeadSha: null,
    proposalDigest: 'size check',
    policyRevision: 'policy-1',
    attemptId: 'att-size',
    pad,
  });
}

/** A request padded to exactly `bytes` UTF-8 bytes, mostly two-byte characters. */
function requestOfBytes(bytes: number): string {
  const room = bytes - Buffer.byteLength(decisionRequest(''), 'utf8');
  return decisionRequest('é'.repeat(Math.floor(room / 2)) + 'a'.repeat(room % 2));
}

describe('--json payload size limit', () => {
  let stateDir: string;
  let runtime: FleetCliRuntime;

  beforeEach(() => {
    stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-json-size-'));
    runtime = createFleetCliRuntime({ stateDir });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(stateDir, { recursive: true, force: true });
  });

  const requestDecision = async (
    ...flags: readonly string[]
  ): Promise<{ code: number; stdout: string; stderr: string }> => {
    let stdout = '';
    let stderr = '';
    const io: CliIo = {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    };
    const code = await runCli(['coordination', 'request-decision', ...flags], io, runtime);
    return { code, stdout, stderr };
  };

  it('refuses a --json payload over the size limit without parsing it', async () => {
    const valid = requestOfBytes(LIMIT + 1);
    const invalid = `{${'x'.repeat(LIMIT)}`;
    const parse = vi.spyOn(JSON, 'parse');

    for (const raw of [valid, invalid]) {
      const refused = await requestDecision('--json', raw);
      expect(refused).toEqual({ code: 2, stdout: '', stderr: TOO_LARGE });
      expect(parse.mock.calls.map(([text]) => text)).not.toContain(raw);
    }

    // Nothing was recorded: the same request id is still free for another digest.
    parse.mockRestore();
    const after = await requestDecision(
      '--json',
      decisionRequest('').replace('size check', 'another proposal'),
    );
    expect(after.code).toBe(0);
  });

  it('counts the limit in bytes and accepts a payload at it', async () => {
    const atLimit = requestOfBytes(LIMIT);
    const over = requestOfBytes(LIMIT + 1);
    expect(Buffer.byteLength(atLimit, 'utf8')).toBe(LIMIT);
    expect(over.length).toBeLessThan(LIMIT);

    expect((await requestDecision('--json', over)).stderr).toBe(TOO_LARGE);
    const accepted = await requestDecision('--json', atLimit);
    expect(accepted.stderr).toBe('');
    expect(accepted.code).toBe(0);
    expect(accepted.stdout).toContain('req-size');
  });

  it('checks every --json occurrence', async () => {
    const refused = await requestDecision(
      '--json',
      decisionRequest(''),
      '--json',
      requestOfBytes(LIMIT + 1),
    );
    expect(refused).toEqual({ code: 2, stdout: '', stderr: TOO_LARGE });
  });
});

describe('payload key names', () => {
  let stateDir: string;
  let runtime: FleetCliRuntime;

  beforeEach(() => {
    stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-json-keys-'));
    runtime = createFleetCliRuntime({ stateDir });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(stateDir, { recursive: true, force: true });
  });

  const run = async (
    ...argv: readonly string[]
  ): Promise<{ code: number; stdout: string; stderr: string }> => {
    let stdout = '';
    let stderr = '';
    const io: CliIo = {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    };
    const code = await runCli(argv, io, runtime);
    return { code, stdout, stderr };
  };

  const spyOnHandlers = () => [
    vi.spyOn(runtime.execution.listHeldWorkOrders, 'listHeldWorkOrders'),
    vi.spyOn(runtime.execution.dropHeldWorkOrder, 'dropHeldWorkOrder'),
    vi.spyOn(runtime.execution.inspectWorkOrder, 'inspectWorkOrder'),
  ];

  const unknown = (subcommand: string) => ({
    code: 2,
    stdout: '',
    stderr: `work-order ${subcommand} was given an option it does not accept\n`,
  });

  /** Each listed command with a payload its handler would act on. */
  const listed: readonly (readonly [string, Readonly<Record<string, unknown>>, readonly string[]])[] = [
    ['held', { nowIso: '2030-01-01T00:00:00.000Z' }, ['--now-iso', '2030-01-01T00:00:00.000Z']],
    ['drop-held', { workOrderId: 'wo-keys', yes: true }, ['--work-order-id', 'wo-keys', '--yes']],
    ['inspect', { workOrderId: 'wo-keys' }, ['--work-order-id', 'wo-keys']],
  ];

  it('refuses an unknown key for a listed command and runs nothing', async () => {
    const handlers = spyOnHandlers();

    for (const [subcommand, payload, flags] of listed) {
      for (const key of ['workOrderld', '', 'constructor', 'prototype']) {
        const json = JSON.stringify({ ...payload, [key]: 'zq-value' });
        expect(await run('work-order', subcommand, '--json', json)).toEqual(unknown(subcommand));
      }
      for (const flag of ['--work-order-ld', '--constructor', '--prototype']) {
        expect(await run('work-order', subcommand, ...flags, flag, 'zq-value')).toEqual(
          unknown(subcommand),
        );
      }
    }
    for (const handler of handlers) expect(handler).not.toHaveBeenCalled();

    // The same payloads without the extra key reach their handlers.
    for (const [subcommand, payload, flags] of listed) {
      expect((await run('work-order', subcommand, '--json', JSON.stringify(payload))).stderr).toBe('');
      expect((await run('work-order', subcommand, ...flags)).stderr).toBe('');
    }
    for (const handler of handlers) expect(handler).toHaveBeenCalledTimes(2);
    // `held` keeps its own answer for a project id.
    expect((await run('work-order', 'held', '--project-id', 'proj-keys')).stderr).toBe(
      'work-order held does not accept --project-id\n',
    );
  });

  it('refuses a prototype key as an unknown key', async () => {
    const handlers = spyOnHandlers();
    const reserved = { code: 2, stdout: '', stderr: 'A reserved option name is not accepted\n' };

    for (const [subcommand, payload, flags] of listed) {
      const json = `${JSON.stringify(payload).slice(0, -1)},"__proto__":{"zq":1}}`;
      expect(await run('work-order', subcommand, '--json', json)).toEqual(unknown(subcommand));
      expect(await run('work-order', subcommand, ...flags, '--__proto__', 'zq-value')).toEqual(reserved);
      expect(await run('work-order', subcommand, ...flags, '--__proto__=zq-value')).toEqual(reserved);
    }
    for (const handler of handlers) expect(handler).not.toHaveBeenCalled();

    // A command without a key list refuses the flag too, and records nothing.
    const flagged = await run(
      'coordination',
      'request-decision',
      '--json',
      decisionRequest(''),
      '--__proto__',
    );
    expect(flagged).toEqual(reserved);
    const after = await run(
      'coordination',
      'request-decision',
      '--json',
      decisionRequest('').replace('size check', 'another proposal'),
    );
    expect(after.code).toBe(0);
  });

  it('leaves a command without a key list as it was', async () => {
    // An inherited member of the same name is not a key list.
    const command = 'coordination request-decision';
    Object.defineProperty(Object.prototype, command, { value: new Set(), configurable: true });
    try {
      const accepted = await run(
        'coordination',
        'request-decision',
        '--json',
        decisionRequest(''),
        '--extra-key',
        'zq-value',
      );
      expect(accepted.stderr).toBe('');
      expect(accepted.code).toBe(0);
      expect(accepted.stdout).toContain('req-size');
    } finally {
      Reflect.deleteProperty(Object.prototype, command);
    }
  });
});
