import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CliIo } from '../index.js';
import { sentinelCommand } from '../sentinel.js';
import { advisoriesCommand, advisoryCommand } from '../sentinel-advisories.js';

const NOW = '2026-12-18T12:00:00.000Z';
const EARLIER = '2026-12-18T11:00:00.000Z';

let stateDir: string;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'sentinel-unknown-'));
  mkdirSync(join(stateDir, 'sentinel'));
});

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

const storeFile = (): string => join(stateDir, 'sentinel', 'advisories.json');

function usage(io: CliIo): number {
  io.stderr('Invalid sentinel arguments\n');
  return 2;
}

async function output(run: (io: CliIo) => Promise<number>): Promise<{ code: number; text: string }> {
  let text = '';
  const code = await run({ stdout: (t: string) => void (text += t), stderr: (t: string) => void (text += t) });
  return { code, text };
}

const findings = (json = false) => output((io) => sentinelCommand(json ? ['findings', '--json'] : ['findings'], io, { stateDir, now: () => NOW }));
const advisories = (json = false) => output((io) => advisoriesCommand(json ? ['--json'] : [], io, { stateDir }, usage));
const ack = (id: string) => output((io) => advisoryCommand(['ack', id], io, { stateDir, now: () => NOW }, usage));

function row(invariantId: string, recordedAtIso: string, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    invariantId,
    evidenceDigest: 'abcdef0123456789',
    recordedAtIso,
    category: 'stalled-gate',
    confidence: 0.7,
    action: 'DA-resume',
    summary: 'Gating runs have no job.',
    escalated: false,
    reasonCode: null,
    ...over,
  });
}

function writeFindings(rows: readonly string[]): void {
  writeFileSync(join(stateDir, 'sentinel', 'findings.jsonl'), `${rows.join('\n')}\n`);
}

function condition(invariantId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    projectId: 'fleet-v2',
    invariantId,
    state: 'open',
    openedAtIso: EARLIER,
    lastVerdictAtIso: EARLIER,
    lastFailAtIso: EARLIER,
    consecutiveFails: 3,
    consecutiveOk: 0,
    materialSignature: 'aaaaaaaaaaaaaaaa',
    lastAskedAtIso: null,
    lastAskedSignature: null,
    askCount: 0,
    acknowledgedAtIso: null,
    actingAtIso: null,
    lastPlaybookResult: null,
    playbookResultAtIso: null,
    recoveredAtIso: null,
    staleAtIso: null,
    ...over,
  };
}

function writeStore(records: readonly unknown[]): void {
  writeFileSync(storeFile(), JSON.stringify({ schemaVersion: 1, revision: 4, records }));
}

describe('sentinel commands over rows of unknown checks', () => {
  it('sentinel findings shows rows of unknown checks and their number', async () => {
    const claim = { reasonCode: 'diagnosis-pending', escalated: true, action: 'none' };
    writeFindings([row('INV99', EARLIER, claim), row('INV99', NOW), row('INV1', '2026-12-18T11:30:00.000Z')]);
    const text = await findings();
    expect(text.code).toBe(0);
    expect(text.text).toBe(
      `finding ${NOW} INV99 stalled-gate DA-resume confidence=0.7 escalated=false\n` +
        'finding 2026-12-18T11:30:00.000Z INV1 stalled-gate DA-resume confidence=0.7 escalated=false\n' +
        'findings shown=2 hidden-claims=1 unknown-checks=1\n',
    );
    const json = JSON.parse((await findings(true)).text) as { findings: { invariantId: string }[]; unknownChecks: number };
    expect(json.findings.map((f) => f.invariantId)).toEqual(['INV99', 'INV1']);
    expect(json.unknownChecks).toBe(1);
  });

  it('counts listed rows of unknown checks beyond the listing cap', async () => {
    writeFindings(Array.from({ length: 201 }, () => row('INV99', NOW)));
    expect((await findings()).text.endsWith('findings shown=200 hidden-claims=0 unknown-checks=201\n')).toBe(true);
  });

  it('sentinel advisories marks an unknown check and ack refuses it without a write', async () => {
    writeStore([condition('INV1'), condition('INV99', { lastVerdictAtIso: NOW })]);
    const before = readFileSync(storeFile(), 'utf8');
    const listed = await advisories();
    expect(listed.text).toBe(
      `advisory fleet-v2:INV99 open opened=${EARLIER} last=${NOW} fails=3 asked=0 unknown-check\n` +
        `advisory fleet-v2:INV1 open opened=${EARLIER} last=${EARLIER} fails=3 asked=0\n` +
        'advisories shown=2 total=2\n',
    );
    const json = JSON.parse((await advisories(true)).text) as { advisories: Record<string, unknown>[]; total: number };
    expect(json.advisories.map((item) => [item.invariantId, item.unknownCheck])).toEqual([['INV99', true], ['INV1', undefined]]);
    expect(json.total).toBe(2);

    expect(await ack('fleet-v2:INV99')).toEqual({ code: 1, text: 'advisory refused unknown-check\n' });
    expect(await ack('fleet-v2:INV98')).toEqual({ code: 1, text: 'advisory refused not-found\n' });
    expect(readFileSync(storeFile(), 'utf8')).toBe(before);

    expect((await ack('fleet-v2:INV1')).code).toBe(0);
    const stored = JSON.parse(readFileSync(storeFile(), 'utf8')) as { records: Record<string, unknown>[] };
    expect(stored.records.map((r) => [r.invariantId, r.state])).toEqual([['INV1', 'acknowledged'], ['INV99', 'open']]);
  });

  it('both commands print the same as before when every check is known', async () => {
    writeFindings([row('INV1', EARLIER)]);
    writeStore([condition('INV1')]);
    expect((await findings()).text).toBe(
      `finding ${EARLIER} INV1 stalled-gate DA-resume confidence=0.7 escalated=false\nfindings shown=1 hidden-claims=0\n`,
    );
    expect((await findings(true)).text).toBe(
      `{"outcome":"listed","exitCode":0,"findings":[{"kind":"finding","invariantId":"INV1","recordedAtIso":"${EARLIER}","category":"stalled-gate","action":"DA-resume","confidence":0.7,"escalated":false,"reasonCode":null}],"hiddenClaims":0}\n`,
    );
    expect((await advisories()).text).toBe(
      `advisory fleet-v2:INV1 open opened=${EARLIER} last=${EARLIER} fails=3 asked=0\nadvisories shown=1 total=1\n`,
    );
    expect((await advisories(true)).text).toBe(
      `{"outcome":"listed","exitCode":0,"advisories":[{"id":"fleet-v2:INV1","projectId":"fleet-v2","invariantId":"INV1","state":"open","openedAtIso":"${EARLIER}","lastVerdictAtIso":"${EARLIER}","lastFailAtIso":"${EARLIER}","consecutiveFails":3,"consecutiveOk":0,"askCount":0,"lastAskedAtIso":null,"acknowledgedAtIso":null}],"total":1}\n`,
    );
  });
});
