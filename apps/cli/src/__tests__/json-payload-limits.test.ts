/**
 * The size limit on the text of a `--json` argument, driven through `runCli`.
 * `coordination request-decision` records what it accepts, so the store shows
 * whether a command ran.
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
