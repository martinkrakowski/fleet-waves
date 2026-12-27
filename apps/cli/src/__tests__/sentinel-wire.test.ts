import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AdvisoryStoreAdapter, type AdvisoryCondition } from '@fleet/work-execution';

import { runCli } from '../index.js';
import { ADVISORIES_HELP_LINES } from '../sentinel-advisories.js';

const NOW = '2026-12-18T12:00:00.000Z';

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) }, out, err };
}

function condition(over: Partial<AdvisoryCondition> = {}): AdvisoryCondition {
  return {
    projectId: 'fleet-v2',
    invariantId: 'INV1',
    state: 'open',
    openedAtIso: NOW,
    lastVerdictAtIso: NOW,
    lastFailAtIso: NOW,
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

function storeFile(stateDir: string): string {
  return join(stateDir, 'sentinel', 'advisories.json');
}

describe('fleet-v2 sentinel advisory subcommand routing', () => {
  const dirs: string[] = [];

  function dir(): string {
    const value = mkdtempSync(join(tmpdir(), 'sentinel-wire-'));
    dirs.push(value);
    return value;
  }

  afterEach(() => {
    for (const value of dirs.splice(0)) rmSync(value, { recursive: true, force: true });
  });

  it('advisories and advisory ack are reachable through runCli including help', async () => {
    const stateDir = dir();
    expect(await new AdvisoryStoreAdapter({ stateDir }).save([condition()], 'absent')).toEqual({ outcome: 'saved', revision: 1 });

    const listed = capture();
    expect(await runCli(['sentinel', 'advisories', '--state-dir', stateDir], listed.io)).toBe(0);
    expect(listed.out.join('')).toContain('advisory fleet-v2:INV1 open');
    expect(listed.out.join('')).toContain('advisories shown=1 total=1');
    expect(listed.err.join('')).toBe('');

    const acked = capture();
    expect(await runCli(['sentinel', 'advisory', 'ack', 'fleet-v2:INV1', '--state-dir', stateDir], acked.io)).toBe(0);
    expect(acked.out.join('')).toBe('advisory acknowledged fleet-v2:INV1\n');
    expect(acked.err.join('')).toBe('');

    for (const argv of [
      ['sentinel', 'advisories', '--help'],
      ['sentinel', 'advisories', '-h'],
      ['sentinel', 'advisory', '--help'],
      ['sentinel', 'advisory', '-h'],
    ]) {
      const help = capture();
      expect(await runCli(argv, help.io)).toBe(0);
      for (const line of ADVISORIES_HELP_LINES) expect(help.out.join('')).toContain(line);
      expect(help.err.join('')).toBe('');
    }
  });

  it('an unknown subcommand gives exit 2 and no echo', async () => {
    const c = capture();
    expect(await runCli(['sentinel', 'SECRETWORD'], c.io)).toBe(2);
    expect(c.err.join('')).toContain('Invalid sentinel arguments');
    expect(c.err.join('') + c.out.join('')).not.toContain('SECRETWORD');
  });

  it('an unreadable advisory store is reported and not listed as empty', async () => {
    const stateDir = dir();
    mkdirSync(join(stateDir, 'sentinel'));
    writeFileSync(storeFile(stateDir), '{not json');
    const c = capture();
    expect(await runCli(['sentinel', 'advisories', '--state-dir', stateDir], c.io)).toBe(1);
    expect(c.out.join('')).toBe('advisories unreadable malformed-json\n');
    expect(c.out.join('')).not.toContain('shown=0');
    expect(c.err.join('')).toBe('');
  });

  it('the invariants and findings forms and their help are unchanged', async () => {
    const help = capture();
    expect(await runCli(['sentinel', '--help'], help.io)).toBe(0);
    const text = help.out.join('');
    expect(text).toContain('sentinel invariants [--json]');
    expect(text).toContain('sentinel findings [--json]');
    for (const line of ADVISORIES_HELP_LINES) expect(text).toContain(line);
    const lines = text.trimEnd().split('\n');
    expect(lines.findIndex((line) => line.startsWith('Exit codes:'))).toBeGreaterThan(lines.findIndex((line) => line.includes('sentinel advisories')));

    const invariantsHelp = capture();
    expect(await runCli(['sentinel', 'invariants', '--help'], invariantsHelp.io)).toBe(0);
    expect(invariantsHelp.out.join('')).toContain('sentinel invariants [--json]');

    const stateDir = dir();
    const findings = capture();
    expect(await runCli(['sentinel', 'findings', '--state-dir', stateDir], findings.io)).toBe(0);
    expect(findings.out.join('')).toBe('findings shown=0 hidden-claims=0\n');
    expect(findings.err.join('')).toBe('');

    const unknownInvariants = capture();
    expect(await runCli(['sentinel', 'invariants', '--nope'], unknownInvariants.io)).toBe(2);
    expect(unknownInvariants.err.join('')).toContain('Invalid sentinel arguments');
  });
});
