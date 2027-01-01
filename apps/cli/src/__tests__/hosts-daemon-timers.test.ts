import { describe, expect, it } from 'vitest';

import { containsSecretShape } from '@fleet/shared';

import {
  classifyLegacyTimerUnits,
  type LegacyTimerUnitInput,
} from '../hosts-daemon-timers.js';

const UNMAPPED_SUMMARY = 'Legacy user timer has no mapped daemon job.';
const INVALID = { ok: false, reason: 'invalid-input' };

function serviceContent(script: string, extraLines: readonly string[] = []): string {
  return [
    '[Unit]',
    'Description=Sample legacy timer unit',
    '[Service]',
    `ExecStart=/opt/sample/bin/${script} --sample-flag`,
    ...extraLines,
  ].join('\n');
}

function timingUnit(unitName: string, script: string, extraLines: readonly string[] = []): LegacyTimerUnitInput {
  return { unitName, serviceContent: serviceContent(script, extraLines) };
}

function classified(units: readonly LegacyTimerUnitInput[]) {
  const result = classifyLegacyTimerUnits(units);
  expect(result).toEqual(expect.objectContaining({ ok: true }));
  if (!result.ok) throw new Error('expected a valid inventory');
  return result;
}

function expectInvalid(units: unknown): void {
  expect(classifyLegacyTimerUnits(units as readonly LegacyTimerUnitInput[])).toEqual(INVALID);
}

function fakeCredential(prefix: string, fill: string): string {
  return [prefix, '_', fill.repeat(24)].join('');
}

describe('classifyLegacyTimerUnits', () => {
  it('maps known legacy timer units to their command class and daemon job', () => {
    const units = [
      timingUnit('sample-stop.timer', 'stop-after-merge.sh'),
      timingUnit('sample-tick.timer', 'tick.sh', ['# ExecStart=/opt/sample/bin/sentinel.sh']),
      timingUnit('sample-retry.timer', 'retry-dispatch.sh'),
      timingUnit('sample-sentinel.timer', 'sentinel.sh'),
      timingUnit('sample-watchdog.timer', 'train-watchdog.sh'),
    ];
    expect(classifyLegacyTimerUnits(units)).toEqual({
      ok: true,
      entries: [
        { unitName: 'sample-retry.timer', commandClass: 'retry-dispatch', daemonJob: 'unmapped' },
        { unitName: 'sample-sentinel.timer', commandClass: 'sentinel', daemonJob: 'unmapped' },
        { unitName: 'sample-stop.timer', commandClass: 'stop-after-merge', daemonJob: 'unmapped' },
        { unitName: 'sample-tick.timer', commandClass: 'train-tick', daemonJob: 'merge-pass' },
        { unitName: 'sample-watchdog.timer', commandClass: 'train-watchdog', daemonJob: 'unmapped' },
      ],
      unmappedAttention: [
        {
          key: 'legacy-timer-unmapped:sample-retry.timer',
          unitName: 'sample-retry.timer',
          summary: UNMAPPED_SUMMARY,
        },
        {
          key: 'legacy-timer-unmapped:sample-sentinel.timer',
          unitName: 'sample-sentinel.timer',
          summary: UNMAPPED_SUMMARY,
        },
        {
          key: 'legacy-timer-unmapped:sample-stop.timer',
          unitName: 'sample-stop.timer',
          summary: UNMAPPED_SUMMARY,
        },
        {
          key: 'legacy-timer-unmapped:sample-watchdog.timer',
          unitName: 'sample-watchdog.timer',
          summary: UNMAPPED_SUMMARY,
        },
      ],
    });
  });

  it('maps unknown units to unmapped and emits one bland attention descriptor', () => {
    const result = classified([
      timingUnit('sample-unknown.timer', 'unlisted-job.sh', ['Environment=SAMPLE_MODE=hidden']),
      timingUnit('sample-tick.timer', 'tick.sh'),
    ]);
    expect(result.entries).toEqual([
      { unitName: 'sample-tick.timer', commandClass: 'train-tick', daemonJob: 'merge-pass' },
      { unitName: 'sample-unknown.timer', commandClass: 'unknown', daemonJob: 'unmapped' },
    ]);
    expect(result.unmappedAttention).toEqual([
      {
        key: 'legacy-timer-unmapped:sample-unknown.timer',
        unitName: 'sample-unknown.timer',
        summary: UNMAPPED_SUMMARY,
      },
    ]);
    const rendered = JSON.stringify(result);
    expect(rendered).not.toContain('unlisted-job');
    expect(rendered).not.toContain('/opt/sample');
    expect(rendered).not.toContain('--sample-flag');
    expect(rendered).not.toContain('SAMPLE_MODE');
  });

  it('never includes environment file paths or values in the inventory', () => {
    const environmentPath = '/sample/private/legacy-timer.env';
    const secretValue = fakeCredential('ghp', 'B');
    const content = [
      '[Unit]',
      'Description=Sample legacy timer unit',
      '[Service]',
      `EnvironmentFile=${environmentPath}`,
      `Environment=SAMPLE_TOKEN=${secretValue}`,
      'Environment="SAMPLE_LINE=ExecStart=/opt/sample/fake/sentinel.sh"',
      'ExecStart=/opt/sample/bin/tick.sh --sample-flag',
    ].join('\n');
    const result = classified([{ unitName: 'sample-env.timer', serviceContent: content }]);
    expect(result).toEqual({
      ok: true,
      entries: [{ unitName: 'sample-env.timer', commandClass: 'train-tick', daemonJob: 'merge-pass' }],
      unmappedAttention: [],
    });
    const rendered = JSON.stringify(result);
    expect(rendered).not.toContain(environmentPath);
    expect(rendered).not.toContain(secretValue);
    expect(rendered).not.toContain('Environment');
    expect(rendered).not.toContain('ExecStart');
    expect(rendered).not.toContain('/opt/sample');
    expect(rendered).not.toContain('--sample-flag');
    expect(containsSecretShape(rendered)).toBe(false);
  });

  it('refuses an oversized, misnamed or malformed unit', () => {
    const good = timingUnit('sample-good.timer', 'tick.sh');
    expect(classifyLegacyTimerUnits([good])).toEqual({
      ok: true,
      entries: [{ unitName: 'sample-good.timer', commandClass: 'train-tick', daemonJob: 'merge-pass' }],
      unmappedAttention: [],
    });

    expectInvalid([
      good,
      { unitName: 'sample-large.timer', serviceContent: `${serviceContent('tick.sh')}\n#${'x'.repeat(64 * 1024)}` },
    ]);
    const base = `${serviceContent('tick.sh')}\n#`;
    const multibyte = base + 'é'.repeat(Math.ceil((64 * 1024 - Buffer.byteLength(base, 'utf8')) / 2) + 1);
    expect(Buffer.byteLength(multibyte, 'utf8')).toBeGreaterThan(64 * 1024);
    expect(multibyte.length).toBeLessThan(64 * 1024);
    expectInvalid([good, { unitName: 'sample-multibyte.timer', serviceContent: multibyte }]);

    const tooMany = Array.from({ length: 257 }, (_, index) => ({
      unitName: `sample-${String(index).padStart(3, '0')}.timer`,
      serviceContent: serviceContent('tick.sh'),
    }));
    expectInvalid(tooMany);

    for (const badName of [
      '',
      'sample/name.timer',
      'sample name.timer',
      'sample:name.timer',
      'sample-é.timer',
      'a'.repeat(129),
      `${fakeCredential('ghp', 'C')}.timer`,
    ]) {
      expectInvalid([good, { unitName: badName, serviceContent: serviceContent('tick.sh') }]);
    }
    expectInvalid([good, { ...good }]);

    const invalidItems: readonly unknown[] = [
      null,
      'sample-text',
      ['sample-array.timer', serviceContent('tick.sh')],
      { unitName: 'sample-missing.timer' },
      { serviceContent: serviceContent('tick.sh') },
      { unitName: null, serviceContent: serviceContent('tick.sh') },
      { unitName: 'sample-null.timer', serviceContent: null },
      { unitName: 7, serviceContent: serviceContent('tick.sh') },
      { unitName: 'sample-number.timer', serviceContent: 7 },
      { unitName: 'sample-extra.timer', serviceContent: serviceContent('tick.sh'), extra: 'x' },
      { unitName: 'sample-surrogate.timer', serviceContent: `${serviceContent('tick.sh')}\uD800` },
    ];
    for (const bad of invalidItems) expectInvalid([good, bad]);

    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const withReservedKey: Record<string, unknown> = {
        unitName: 'sample-reserved-key.timer',
        serviceContent: serviceContent('tick.sh'),
      };
      Object.defineProperty(withReservedKey, key, { value: 'x', enumerable: true, configurable: true, writable: true });
      expectInvalid([good, withReservedKey]);
    }

    for (const badTop of [
      null,
      'sample-text',
      { 0: good, length: 1 },
      { unitName: 'sample-good.timer', serviceContent: serviceContent('tick.sh') },
    ]) {
      expectInvalid(badTop);
    }
  });

  it('reports an unclear command line as unknown', () => {
    const units = [
      {
        unitName: 'sample-unclear-none.timer',
        serviceContent: '[Unit]\nDescription=No command line\n[Service]\nType=oneshot',
      },
      timingUnit('sample-unclear-many.timer', 'tick.sh', [
        'ExecStart=/opt/sample/bin/sentinel.sh --sample-flag',
      ]),
      {
        unitName: 'sample-unclear-continued.timer',
        serviceContent: [
          '[Unit]',
          'Description=Continued command line',
          '[Service]',
          'ExecStart=/opt/sample/bin/tick.sh \\',
          '  --sample-flag',
        ].join('\n'),
      },
      {
        unitName: 'sample-unclear-empty.timer',
        serviceContent: '[Service]\nExecStart=\n',
      },
      {
        unitName: 'sample-unclear-reset.timer',
        serviceContent: '[Service]\nExecStart=\nExecStart=/opt/sample/bin/tick.sh\n',
      },
      {
        unitName: 'sample-unclear-plain.timer',
        serviceContent: '[Service]\nExecStart=/usr/bin/env sample-runner --sample-flag\n',
      },
      timingUnit('sample-tick.timer', 'tick.sh'),
    ];
    expect(classified(units)).toEqual({
      ok: true,
      entries: [
        { unitName: 'sample-tick.timer', commandClass: 'train-tick', daemonJob: 'merge-pass' },
        { unitName: 'sample-unclear-continued.timer', commandClass: 'unknown', daemonJob: 'unmapped' },
        { unitName: 'sample-unclear-empty.timer', commandClass: 'unknown', daemonJob: 'unmapped' },
        { unitName: 'sample-unclear-many.timer', commandClass: 'unknown', daemonJob: 'unmapped' },
        { unitName: 'sample-unclear-none.timer', commandClass: 'unknown', daemonJob: 'unmapped' },
        { unitName: 'sample-unclear-plain.timer', commandClass: 'unknown', daemonJob: 'unmapped' },
        { unitName: 'sample-unclear-reset.timer', commandClass: 'unknown', daemonJob: 'unmapped' },
      ],
      unmappedAttention: [
        {
          key: 'legacy-timer-unmapped:sample-unclear-continued.timer',
          unitName: 'sample-unclear-continued.timer',
          summary: UNMAPPED_SUMMARY,
        },
        {
          key: 'legacy-timer-unmapped:sample-unclear-empty.timer',
          unitName: 'sample-unclear-empty.timer',
          summary: UNMAPPED_SUMMARY,
        },
        {
          key: 'legacy-timer-unmapped:sample-unclear-many.timer',
          unitName: 'sample-unclear-many.timer',
          summary: UNMAPPED_SUMMARY,
        },
        {
          key: 'legacy-timer-unmapped:sample-unclear-none.timer',
          unitName: 'sample-unclear-none.timer',
          summary: UNMAPPED_SUMMARY,
        },
        {
          key: 'legacy-timer-unmapped:sample-unclear-plain.timer',
          unitName: 'sample-unclear-plain.timer',
          summary: UNMAPPED_SUMMARY,
        },
        {
          key: 'legacy-timer-unmapped:sample-unclear-reset.timer',
          unitName: 'sample-unclear-reset.timer',
          summary: UNMAPPED_SUMMARY,
        },
      ],
    });
  });

  it('treats lines continued after an environment directive as environment data', () => {
    const units = [
      {
        unitName: 'sample-env-continued-directive.timer',
        serviceContent: [
          '[Service]',
          'Environment=SAMPLE_MODE=\\',
          'ExecStart=/opt/sample/bin/tick.sh',
        ].join('\n'),
      },
      {
        unitName: 'sample-env-continued-value.timer',
        serviceContent: [
          '[Service]',
          'Environment="SAMPLE_VALUE=\\',
          'ExecStart=/opt/sample/bin/tick.sh --sample-flag"',
        ].join('\n'),
      },
      {
        unitName: 'sample-env-then-command.timer',
        serviceContent: [
          '[Service]',
          'Environment=SAMPLE_MODE=\\',
          'data-without-continuation',
          'ExecStart=/opt/sample/bin/tick.sh',
        ].join('\n'),
      },
    ];
    expect(classified(units)).toEqual({
      ok: true,
      entries: [
        {
          unitName: 'sample-env-continued-directive.timer',
          commandClass: 'unknown',
          daemonJob: 'unmapped',
        },
        {
          unitName: 'sample-env-continued-value.timer',
          commandClass: 'unknown',
          daemonJob: 'unmapped',
        },
        {
          unitName: 'sample-env-then-command.timer',
          commandClass: 'train-tick',
          daemonJob: 'merge-pass',
        },
      ],
      unmappedAttention: [
        {
          key: 'legacy-timer-unmapped:sample-env-continued-directive.timer',
          unitName: 'sample-env-continued-directive.timer',
          summary: UNMAPPED_SUMMARY,
        },
        {
          key: 'legacy-timer-unmapped:sample-env-continued-value.timer',
          unitName: 'sample-env-continued-value.timer',
          summary: UNMAPPED_SUMMARY,
        },
      ],
    });
  });

  it('reads the command line of a unit whose other directive is continued', () => {
    const units = [
      {
        unitName: 'sample-continued-description.timer',
        serviceContent: [
          '[Service]',
          'Description=A legacy timer \\',
          '  with a continued description',
          'ExecStart=/opt/sample/bin/tick.sh --sample-flag',
        ].join('\n'),
      },
      {
        unitName: 'sample-continued-description-hides-command.timer',
        serviceContent: [
          '[Service]',
          'Description=A legacy timer \\',
          'ExecStart=/opt/sample/bin/tick.sh',
        ].join('\n'),
      },
      {
        unitName: 'sample-continued-command.timer',
        serviceContent: [
          '[Service]',
          'ExecStart=/opt/sample/bin/tick.sh \\',
          '  --sample-flag',
        ].join('\n'),
      },
    ];
    expect(classified(units)).toEqual({
      ok: true,
      entries: [
        { unitName: 'sample-continued-command.timer', commandClass: 'unknown', daemonJob: 'unmapped' },
        {
          unitName: 'sample-continued-description-hides-command.timer',
          commandClass: 'unknown',
          daemonJob: 'unmapped',
        },
        { unitName: 'sample-continued-description.timer', commandClass: 'train-tick', daemonJob: 'merge-pass' },
      ],
      unmappedAttention: [
        {
          key: 'legacy-timer-unmapped:sample-continued-command.timer',
          unitName: 'sample-continued-command.timer',
          summary: UNMAPPED_SUMMARY,
        },
        {
          key: 'legacy-timer-unmapped:sample-continued-description-hides-command.timer',
          unitName: 'sample-continued-description-hides-command.timer',
          summary: UNMAPPED_SUMMARY,
        },
      ],
    });
  });

  it('treats a reserved script name as an unknown command rather than a table entry', () => {
    const units = [
      ...['__proto__', 'constructor', 'prototype'].map((name, index) =>
        timingUnit(`sample-reserved-${String(index)}.timer`, `${name}.sh`),
      ),
      timingUnit('sample-tick.timer', 'tick.sh'),
    ];
    const result = classified(units);
    expect(result.entries.map((entry) => [entry.unitName, entry.commandClass, entry.daemonJob])).toEqual([
      ['sample-reserved-0.timer', 'unknown', 'unmapped'],
      ['sample-reserved-1.timer', 'unknown', 'unmapped'],
      ['sample-reserved-2.timer', 'unknown', 'unmapped'],
      ['sample-tick.timer', 'train-tick', 'merge-pass'],
    ]);
    expect(result.unmappedAttention).toHaveLength(3);
  });

  it('sorts entries and attention items by unit name by code unit', () => {
    const result = classified([
      timingUnit('alpha_b.timer', 'tick.sh'),
      timingUnit('alpha@b.timer', 'sentinel.sh'),
      timingUnit('alpha-b.timer', 'tick.sh'),
      timingUnit('Alpha.timer', 'unlisted-job.sh'),
    ]);
    expect(result.entries.map((entry) => entry.unitName)).toEqual([
      'Alpha.timer',
      'alpha-b.timer',
      'alpha@b.timer',
      'alpha_b.timer',
    ]);
    expect(result.unmappedAttention.map((item) => item.unitName)).toEqual(['Alpha.timer', 'alpha@b.timer']);
  });

  it('accepts a unit at the byte limit and a list at the count limit', () => {
    const base = `${serviceContent('tick.sh')}\n#`;
    const exact = base + 'x'.repeat(64 * 1024 - Buffer.byteLength(base, 'utf8'));
    expect(Buffer.byteLength(exact, 'utf8')).toBe(64 * 1024);
    expect(classifyLegacyTimerUnits([{ unitName: 'sample-exact.timer', serviceContent: exact }])).toEqual({
      ok: true,
      entries: [{ unitName: 'sample-exact.timer', commandClass: 'train-tick', daemonJob: 'merge-pass' }],
      unmappedAttention: [],
    });

    const many = Array.from({ length: 256 }, (_, index) => ({
      unitName: `sample-${String(index).padStart(3, '0')}.timer`,
      serviceContent: serviceContent('tick.sh'),
    }));
    const result = classified(many);
    expect(result.entries).toHaveLength(256);
    expect(result.entries[0]?.unitName).toBe('sample-000.timer');
    expect(result.entries[255]?.unitName).toBe('sample-255.timer');
    expect(result.unmappedAttention).toEqual([]);
  });
});
