import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { LoadResult } from '@fleet/installation';
import {
  AttentionItemRepositoryAdapter,
  OwnerAlertStateFileAdapter,
  initialOwnerAlertStoreState,
  isHeldMergeKey,
  type AttentionItemRecord,
  type AttentionItemRepositoryPort,
  type OwnerNotificationDeliveryOutcome,
  type OwnerNotificationDeliveryPort,
  type StoredAttentionItem,
} from '@fleet/operator-coordination';

import { alertsCommand, attentionSignalReader, combinedSignalReader, type AlertsCliOptions } from '../alerts.js';
import { runCli, type CliIo } from '../index.js';

const NOW = '2026-12-29T14:00:00.000Z';
const PROJECT = 'fleet-v2';
/** Credential-shaped sample assembled at run time from fragments. */
const ENDPOINT = ['https://ntfy.', 'example', '.test/alerts'].join('');
const TOKEN = ['fixture-', 'alert-', 'material'].join('');
const TOKEN_BASENAME = 'alerts-token';

interface RunResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  readonly json: Record<string, unknown> | undefined;
}

class FakeDelivery implements OwnerNotificationDeliveryPort {
  readonly messages: { readonly title: string; readonly body: string }[] = [];
  constructor(private readonly answer: OwnerNotificationDeliveryOutcome = { outcome: 'delivered' }) {}
  async deliverOwnerNotification(message: { readonly title: string; readonly body: string }) {
    this.messages.push(message);
    return this.answer;
  }
}

class FailingAttentionRepo implements AttentionItemRepositoryPort {
  async save(item: AttentionItemRecord, expectedRevision: number): Promise<StoredAttentionItem> {
    return { revision: expectedRevision + 1, item };
  }
  async get(): Promise<StoredAttentionItem | null> {
    return null;
  }
  async findByKey(): Promise<StoredAttentionItem | null> {
    return null;
  }
  async list(): Promise<readonly StoredAttentionItem[]> {
    throw new Error('attention store unavailable');
  }
}

function capture(): { io: CliIo; out: () => string; err: () => string } {
  let out = '';
  let err = '';
  return {
    io: { stdout: (text) => { out += text; }, stderr: (text) => { err += text; } },
    out: () => out,
    err: () => err,
  };
}

function jsonOf(text: string): Record<string, unknown> | undefined {
  return text.trim().startsWith('{') ? JSON.parse(text.trim()) as Record<string, unknown> : undefined;
}

async function runAlerts(argv: readonly string[], options: AlertsCliOptions = {}): Promise<RunResult> {
  const captured = capture();
  const code = await alertsCommand(argv, captured.io, options);
  return { code, out: captured.out(), err: captured.err(), json: jsonOf(captured.out()) };
}

function dirs(): { make: () => string; cleanup: () => void } {
  const made: string[] = [];
  return {
    make: () => {
      const value = mkdtempSync(join(tmpdir(), 'alerts-cli-'));
      made.push(value);
      return value;
    },
    cleanup: () => {
      for (const value of made.splice(0)) rmSync(value, { recursive: true, force: true });
    },
  };
}

function installWithAlerts(enabled: boolean, stateDir: string): LoadResult {
  return {
    status: 'loaded',
    file: join(stateDir, 'fleet.json'),
    installation: { policy: { alerts: { enabled } } },
    model: { schemaVersion: 2, hosts: {}, policy: { alerts: { enabled } } },
    warnings: [],
  } as unknown as LoadResult;
}

function absentInstall(): LoadResult {
  return {
    status: 'absent',
    installation: { policy: { alerts: { enabled: false } } },
    model: { schemaVersion: 2, hosts: {}, policy: { alerts: { enabled: false } } },
    warnings: [],
  } as unknown as LoadResult;
}

function ntfyEnv(stateDir: string, endpoint = ENDPOINT, tokenFile = join(stateDir, TOKEN_BASENAME)) {
  const tokenPath = tokenFile;
  if (tokenPath !== '' && tokenPath.trim() !== '') {
    writeFileSync(tokenPath, `${TOKEN}\n`);
  }
  return {
    FLEET_ALERTS_NTFY_ENDPOINT: endpoint,
    FLEET_ALERTS_NTFY_TOKEN_FILE: tokenPath,
  };
}

function item(over: Partial<AttentionItemRecord> & { readonly itemId: string; readonly kind: string }): AttentionItemRecord {
  return {
    projectId: PROJECT,
    subject: { kind: 'run', ref: 'run-default' },
    workOrderId: null,
    summary: 'A plain notice.',
    state: 'open',
    raisedBy: 'invariant-doctor',
    firstRaisedAtIso: NOW,
    lastRaisedAtIso: NOW,
    raisedCount: 1,
    clearance: null,
    ...over,
  };
}

async function seed(stateDir: string, rows: readonly AttentionItemRecord[]): Promise<AttentionItemRepositoryAdapter> {
  const repo = new AttentionItemRepositoryAdapter({ stateDir });
  for (const row of rows) await repo.save(row, 0);
  return repo;
}

function minutesAgo(minutes: number, from = NOW): string {
  return new Date(Date.parse(from) - minutes * 60_000).toISOString();
}

function assertSecretFree(text: string, stateDir: string): void {
  expect(text).not.toContain(ENDPOINT);
  expect(text).not.toContain('ntfy.example.test');
  expect(text).not.toContain(join(stateDir, TOKEN_BASENAME));
  expect(text).not.toContain(TOKEN);
  expect(text).not.toContain('fixture-');
}

describe('fleet-v2 alerts commands', () => {
  const state = dirs();

  afterEach(() => state.cleanup());

  it('policy off sends nothing and writes no state file', async () => {
    const dir = state.make();
    const env = ntfyEnv(dir);
    const delivery = new FakeDelivery();
    await seed(dir, [item({ itemId: 'item-1', kind: 'conductor-park', firstRaisedAtIso: minutesAgo(200), lastRaisedAtIso: minutesAgo(200) })]);

    for (const loadInstallation of [() => absentInstall(), () => installWithAlerts(false, dir)]) {
      const result = await runAlerts(['tick', '--json'], { stateDir: dir, env, loadInstallation, delivery, now: () => NOW });
      expect(result.code).toBe(0);
      expect(result.json).toEqual({ outcome: 'disabled' });
      expect(delivery.messages).toHaveLength(0);
      expect(existsSync(join(dir, 'alerts', 'state.json'))).toBe(false);
      assertSecretFree(result.out + result.err, dir);
    }

    const noNtfy = await runAlerts(['tick'], { stateDir: dir, env: {}, loadInstallation: () => absentInstall(), delivery });
    expect(noNtfy.code).toBe(0);
    expect(noNtfy.out).toContain('disabled');
    expect(existsSync(join(dir, 'alerts', 'state.json'))).toBe(false);
  });

  it('refuses a tick and reports status as unknown when the installation file is invalid', async () => {
    const dir = state.make();
    const env = ntfyEnv(dir);
    const delivery = new FakeDelivery();
    const broken: (() => LoadResult)[] = [
      () => ({ status: 'invalid', file: join(dir, 'fleet.json'), errors: ['x'], warnings: [] }) as unknown as LoadResult,
      () => { throw new Error('unreadable'); },
    ];
    for (const loadInstallation of broken) {
      const options = { stateDir: dir, env, loadInstallation, delivery, now: () => NOW };
      const tick = await runAlerts(['tick', '--json'], options);
      expect(tick.code).toBe(1);
      expect(tick.json).toEqual({ outcome: 'refused', reason: 'installation-invalid' });
      const status = await runAlerts(['status', '--json'], options);
      expect(status.code).toBe(1);
      expect(status.json?.alertsEnabled).toBeNull();
      expect((await runAlerts(['status'], options)).out).toContain('enabled=unknown');
    }
    expect(delivery.messages).toHaveLength(0);
    expect(existsSync(join(dir, 'alerts', 'state.json'))).toBe(false);
  });

  it('counts a park and a stall of one run once in runsStopped', async () => {
    const dir = state.make();
    const repo = await seed(dir, [
      item({ itemId: 'park-1', kind: 'conductor-park', subject: { kind: 'run', ref: 'run-1' }, firstRaisedAtIso: minutesAgo(300), lastRaisedAtIso: minutesAgo(120) }),
      item({ itemId: 'stall-1', kind: 'conductor-stall', subject: { kind: 'run', ref: 'run-1' }, firstRaisedAtIso: minutesAgo(400), lastRaisedAtIso: minutesAgo(1) }),
      item({ itemId: 'park-2', kind: 'conductor-park', subject: { kind: 'run', ref: 'run-2' }, firstRaisedAtIso: minutesAgo(95), lastRaisedAtIso: minutesAgo(95) }),
    ]);

    const reading = await attentionSignalReader(repo).readSignals(NOW);
    expect(reading).toEqual({ outcome: 'ok', signals: { runsStopped: { count: 2, oldestAgeMinutes: 120 } } });

    const delivery = new FakeDelivery();
    const tick = await runAlerts(['tick', '--json'], {
      stateDir: dir, env: ntfyEnv(dir), loadInstallation: () => installWithAlerts(true, dir),
      attentionItemRepo: repo, delivery, now: () => NOW,
    });
    expect(tick.code).toBe(0);
    expect(delivery.messages).toHaveLength(1);
    expect(delivery.messages[0].body).toContain('2 runs have stopped');
    assertSecretFree(tick.out + tick.err, dir);
  });

  it('takes the age from the last park and from the first stall', async () => {
    const dir = state.make();
    const parked = await seed(dir, [
      item({ itemId: 'park-a', kind: 'conductor-park', subject: { kind: 'run', ref: 'run-a' }, firstRaisedAtIso: minutesAgo(500), lastRaisedAtIso: minutesAgo(100) }),
      item({ itemId: 'stall-a', kind: 'conductor-stall', subject: { kind: 'run', ref: 'run-a' }, firstRaisedAtIso: minutesAgo(450), lastRaisedAtIso: minutesAgo(1) }),
    ]);
    expect(await attentionSignalReader(parked).readSignals(NOW)).toEqual({
      outcome: 'ok', signals: { runsStopped: { count: 1, oldestAgeMinutes: 100 } },
    });

    const stalled = await seed(join(dir, 'stalled'), [
      item({ itemId: 'stall-b', kind: 'conductor-stall', subject: { kind: 'run', ref: 'run-b' }, firstRaisedAtIso: minutesAgo(240), lastRaisedAtIso: minutesAgo(1) }),
    ]);
    expect(await attentionSignalReader(stalled).readSignals(NOW)).toEqual({
      outcome: 'ok', signals: { runsStopped: { count: 1, oldestAgeMinutes: 240 } },
    });
  });

  it('maps the real premerge wait kind and ignores other kinds', async () => {
    const dir = state.make();
    const repo = await seed(dir, [
      item({ itemId: 'premerge-1', kind: 'conductor-premerge-wait', subject: { kind: 'run', ref: 'run-a' }, firstRaisedAtIso: minutesAgo(90), lastRaisedAtIso: minutesAgo(75) }),
      item({ itemId: 'wrong-kind', kind: 'premerge-wait', subject: { kind: 'run', ref: 'run-b' }, firstRaisedAtIso: minutesAgo(200), lastRaisedAtIso: minutesAgo(200) }),
      item({ itemId: 'archive-1', kind: 'archive-bundle-failed', subject: { kind: 'project', ref: PROJECT } }),
      item({ itemId: 'orphan-1', kind: 'conductor-orphan-pr', subject: { kind: 'project', ref: PROJECT } }),
      item({ itemId: 'gc-1', kind: 'worktree-gc-overdue', subject: { kind: 'project', ref: PROJECT } }),
      item({ itemId: 'credit-1', kind: 'invariant-doctor-inv4', subject: { kind: 'project', ref: PROJECT } }),
      item({ itemId: 'silent-1', kind: 'invariant-doctor-inv25', subject: { kind: 'project', ref: PROJECT } }),
    ]);

    expect(await attentionSignalReader(repo).readSignals(NOW)).toEqual({
      outcome: 'ok',
      signals: {
        signoffWaiting: { count: 1, oldestAgeMinutes: 75 },
        creditLow: true,
        reviewerSilent: true,
      },
    });
  });

  it('names each raise of a held merge, also one later than the tick, and ignores a parked entry', async () => {
    const pull = (number: number) => ({ kind: 'pr' as const, ref: `acme/app#${number}` });
    const held = item({ itemId: 'held-1', kind: 'merge-held', subject: pull(1) });
    const others = [
      item({ itemId: 'held-later', kind: 'merge-held', subject: pull(2), firstRaisedAtIso: minutesAgo(-5), lastRaisedAtIso: minutesAgo(-5) }),
      item({ itemId: 'parked', kind: 'merge-entry', subject: pull(3) }),
      item({ itemId: 'wrong-subject', kind: 'merge-held', subject: { kind: 'run', ref: 'run-1' } }),
    ];
    const keysOf = async (first: AttentionItemRecord) => {
      const read = await attentionSignalReader(await seed(state.make(), [first, ...others])).readSignals(NOW);
      expect(read).toEqual({ outcome: 'ok', signals: { mergesHeld: [expect.any(String), expect.any(String)] } });
      const keys = read.outcome === 'ok' ? read.signals.mergesHeld ?? [] : [];
      expect(keys.every(isHeldMergeKey)).toBe(true);
      return new Set(keys);
    };

    const before = await keysOf(held);
    expect(before.size).toBe(2);
    expect(await keysOf(held)).toEqual(before);
    const raisedAgain = await keysOf({ ...held, raisedCount: 2 });
    expect([...raisedAgain].filter((key) => before.has(key))).toHaveLength(1);
  });

  it('sends one message for each hold, without a name, also while a run is stopped', async () => {
    const dir = state.make();
    const repo = await seed(dir, [
      item({ itemId: 'park-1', kind: 'conductor-park', subject: { kind: 'run', ref: 'run-1' }, firstRaisedAtIso: minutesAgo(200), lastRaisedAtIso: minutesAgo(200) }),
    ]);
    const delivery = new FakeDelivery();
    const tick = async (minute: number) => {
      const answer = await runAlerts(['tick', '--json'], {
        stateDir: dir, env: ntfyEnv(dir), loadInstallation: () => installWithAlerts(true, dir),
        attentionItemRepo: repo, delivery, now: () => minutesAgo(-minute), readLiveness: async () => ({}),
      });
      expect(answer.code).toBe(0);
    };
    const hold = item({
      itemId: 'held-1', kind: 'merge-held', subject: { kind: 'pr', ref: 'acme/app#7' },
      firstRaisedAtIso: minutesAgo(-2), lastRaisedAtIso: minutesAgo(-2),
    });
    await tick(0);
    await repo.save(hold, 0);
    for (const minute of [5, 10, 15]) await tick(minute);
    await repo.save({ ...hold, state: 'cleared', clearance: { reason: 'resolved', via: 'machine', by: 'merge-queue', atIso: minutesAgo(-16) } }, 1);
    await tick(20);
    await repo.save({ ...hold, lastRaisedAtIso: minutesAgo(-22), raisedCount: 2 }, 2);
    for (const minute of [25, 30]) await tick(minute);

    expect(delivery.messages.map(({ body }) => body)).toEqual([
      '1 run has stopped and needs a decision. The oldest has waited 3 hours.',
      '1 merge is held and needs a decision.',
      '1 merge is held and needs a decision.',
    ]);
  });

  it('tells a hold written late once and never as solved while the clock of its writer is ahead', async () => {
    const dir = state.make();
    const repo = await seed(dir, []);
    const delivery = new FakeDelivery();
    const tick = async (minute: number) => runAlerts(['tick', '--json'], {
      stateDir: dir, env: ntfyEnv(dir), loadInstallation: () => installWithAlerts(true, dir),
      attentionItemRepo: repo, delivery, now: () => minutesAgo(-minute), readLiveness: async () => ({}),
    });
    const hold = (number: number, minute: number) => item({
      itemId: `held-${number}`, kind: 'merge-held', subject: { kind: 'pr', ref: `acme/app#${number}` },
      firstRaisedAtIso: minutesAgo(-minute), lastRaisedAtIso: minutesAgo(-minute),
    });
    await repo.save(hold(1, 300), 0);
    await tick(0);
    await repo.save(hold(2, -10), 0);
    for (let minute = 5; minute <= 180; minute += 5) await tick(minute);

    expect(delivery.messages.map(({ body }) => body)).toEqual([
      '1 merge is held and needs a decision.',
      '2 merges are held and need a decision.',
    ]);
  });

  it('takes a low-balance warning for low credit', async () => {
    const repo = await seed(state.make(), [
      item({ itemId: 'warn-1', kind: 'credit-warning-low', subject: { kind: 'project', ref: PROJECT } }),
      item({ itemId: 'warn-2', kind: 'credit-warning-config-invalid', subject: { kind: 'project', ref: PROJECT } }),
    ]);

    expect(await attentionSignalReader(repo).readSignals(NOW)).toEqual({ outcome: 'ok', signals: { creditLow: true } });
  });

  it.each([
    ['credit-floor-halted', '10', 1],
    ['credit-floor-config-invalid', '10', 1],
    ['credit-floor-unreadable', '10', 0],
    ['credit-floor-halted', undefined, 0],
    ['credit-floor-halted', '', 0],
  ])('sends %s at the first tick after it with the warning setting %s: %i message(s)', async (kind, warnUsd, sent) => {
    const dir = state.make();
    const repo = await seed(dir, [
      item({
        itemId: 'halt-1',
        kind,
        subject: { kind: 'project', ref: PROJECT },
        summary:
          'Provider credit balance $14.98 is below the configured floor $15.00; conductor dispatch is halted; running lanes are still stopped at their limits and collected. After a top-up, lift it with: conductor halt --lift',
        raisedBy: 'fleet-v2-conductor',
      }),
    ]);
    const delivery = new FakeDelivery({ outcome: 'delivered' });

    const tick = await runAlerts(['tick', '--json'], {
      stateDir: dir,
      env: { ...ntfyEnv(dir), ...(warnUsd === undefined ? {} : { FLEET_CREDIT_WARN_USD: warnUsd }) },
      loadInstallation: () => installWithAlerts(true, dir),
      attentionItemRepo: repo,
      delivery,
      readLiveness: async () => ({ haltedOnPurpose: true }),
      now: () => NOW,
    });

    expect(tick.json).toMatchObject({ outcome: 'completed', sent });
  });

  it('raises one delivery item after three failed sends and exits 1', async () => {
    const dir = state.make();
    const repo = await seed(dir, [
      item({ itemId: 'park-long', kind: 'conductor-park', subject: { kind: 'run', ref: 'run-1' }, firstRaisedAtIso: minutesAgo(200), lastRaisedAtIso: minutesAgo(200) }),
    ]);
    const delivery = new FakeDelivery({ outcome: 'unavailable', reason: 'unreachable', code: 'unreachable' });
    const opts: AlertsCliOptions = {
      stateDir: dir, env: ntfyEnv(dir), loadInstallation: () => installWithAlerts(true, dir),
      attentionItemRepo: repo, delivery,
    };

    const first = await runAlerts(['tick', '--json'], { ...opts, now: () => NOW });
    expect(first.code).toBe(0);
    expect(first.json?.consecutiveSendFailures).toBe(1);

    const second = await runAlerts(['tick', '--json'], { ...opts, now: () => minutesAgo(-6) });
    expect(second.code).toBe(0);
    expect(second.json?.consecutiveSendFailures).toBe(2);

    const third = await runAlerts(['tick', '--json'], { ...opts, now: () => minutesAgo(-17) });
    expect(third.code).toBe(1);
    expect(third.json?.consecutiveSendFailures).toBe(3);
    assertSecretFree(third.out + third.err, dir);

    const stored = await new OwnerAlertStateFileAdapter({ stateDir: dir }).read();
    expect(stored.outcome).toBe('ok');
    if (stored.outcome === 'ok') {
      expect(stored.state.consecutiveSendFailures).toBe(3);
      expect(stored.state.lastFailureCode).toBe('unreachable');
      expect(stored.state.planState.topics['runs-stopped'].active).toBe(true);
    }

    const attention = (await repo.list({ state: 'open', kind: 'alert-delivery-failing' })).map((row) => row.item);
    expect(attention).toHaveLength(1);
    expect(attention[0].subject).toEqual({ kind: 'project', ref: PROJECT });
    expect(attention[0].summary).toContain('unreachable');
    expect(attention[0].summary).toContain('3');
    assertSecretFree(JSON.stringify(attention), dir);
  });

  it('raises the owner alert for an open item of another project', async () => {
    const dir = state.make();
    const repo = await seed(dir, [
      item({ itemId: 'park-other', projectId: 'project-other', kind: 'conductor-park', subject: { kind: 'run', ref: 'run-1' }, firstRaisedAtIso: minutesAgo(200), lastRaisedAtIso: minutesAgo(200) }),
    ]);
    for (const project of [{}, { FLEET_DOCTOR_PROJECT_ID: 'project-example' }]) {
      const delivery = new FakeDelivery();
      const stateDir = state.make();
      const tick = await runAlerts(['tick', '--json'], {
        stateDir, env: { ...ntfyEnv(stateDir), ...project }, loadInstallation: () => installWithAlerts(true, stateDir),
        attentionItemRepo: repo, delivery, now: () => NOW,
      });
      expect(tick.code).toBe(0);
      expect(delivery.messages).toHaveLength(1);
      expect(delivery.messages[0].body).toContain('1 run has stopped');
    }
  });

  it('refuses enabled tick when ntfy endpoint or token file is missing', async () => {
    const dir = state.make();
    const tokenFile = join(dir, TOKEN_BASENAME);
    writeFileSync(tokenFile, `${TOKEN}\n`);
    const variants: Readonly<Record<string, string | undefined>>[] = [
      { FLEET_ALERTS_NTFY_TOKEN_FILE: tokenFile },
      { FLEET_ALERTS_NTFY_ENDPOINT: ENDPOINT },
      { FLEET_ALERTS_NTFY_ENDPOINT: '   ', FLEET_ALERTS_NTFY_TOKEN_FILE: tokenFile },
      { FLEET_ALERTS_NTFY_ENDPOINT: ENDPOINT, FLEET_ALERTS_NTFY_TOKEN_FILE: '  ' },
      {},
    ];
    for (const env of variants) {
      const delivery = new FakeDelivery();
      const result = await runAlerts(['tick', '--json'], {
        stateDir: dir, env, loadInstallation: () => installWithAlerts(true, dir), delivery, now: () => NOW,
      });
      expect(result.code).toBe(1);
      expect(result.json?.reason ?? result.json?.outcome).toBe('alerts-ntfy-unconfigured');
      expect(delivery.messages).toHaveLength(0);
      assertSecretFree(result.out + result.err, dir);
    }
    expect(existsSync(join(dir, 'alerts', 'state.json'))).toBe(false);
  });

  it('hands every configured liveness source to the reader and an unset one not at all', async () => {
    const dir = state.make();
    const seen: unknown[] = [];
    const base: AlertsCliOptions = {
      stateDir: dir, loadInstallation: () => installWithAlerts(true, dir), delivery: new FakeDelivery(), now: () => NOW,
      readLiveness: async (options) => { seen.push(options); return {}; },
    };
    await runAlerts(['tick'], { ...base, env: ntfyEnv(dir) });
    const env = {
      ...ntfyEnv(dir),
      FLEET_TRAIN_STATE: '/fixture/train',
      FLEET_ALERTS_RELEASE_RESULT_FILE: '/fixture/release.json',
      FLEET_ALERTS_AGY_ACTIVITY_PATH: '/fixture/activity',
      FLEET_ALERTS_AGY_EXPECTED_ON: '1',
    };
    await runAlerts(['tick'], { ...base, env });
    expect(seen).toEqual([
      { stateDir: dir, nowIso: NOW },
      {
        stateDir: dir, nowIso: NOW, trainStateDir: '/fixture/train', releaseResultFile: '/fixture/release.json',
        agyActivityPath: '/fixture/activity', agyExpectedOn: '1',
      },
    ]);

    const status = async (given: Record<string, string>) =>
      (await runAlerts(['status', '--json'], { ...base, env: given })).json?.watched;
    expect(await status({})).toEqual({ train: false, release: false, agy: false });
    expect(await status({ ...env, FLEET_ALERTS_AGY_EXPECTED_ON: '0' })).toEqual({ train: true, release: true, agy: false });
    const text = await runAlerts(['status'], { ...base, env });
    expect(text.out).toContain('watched-train=true watched-release=true watched-agy=true');
    expect(text.out).not.toContain('/fixture');
  });

  it('sends a message for failing releases read from the real result file', async () => {
    const dir = state.make();
    const resultFile = join(dir, 'release-result.json');
    writeFileSync(resultFile, JSON.stringify({ at: minutesAgo(5), outcome: 'failed', consecutiveFailures: 3 }));
    const delivery = new FakeDelivery();
    const options = { stateDir: dir, loadInstallation: () => installWithAlerts(true, dir), delivery, now: () => NOW };
    // Without the setting the file is not read.
    await runAlerts(['tick'], { ...options, env: ntfyEnv(dir) });
    expect(delivery.messages).toEqual([]);
    await runAlerts(['tick'], { ...options, env: { ...ntfyEnv(dir), FLEET_ALERTS_RELEASE_RESULT_FILE: resultFile } });
    expect(delivery.messages).toHaveLength(1);
    expect(`${delivery.messages[0].title} ${delivery.messages[0].body}`).toMatch(/release/i);
  });

  it('keeps the signals of the readable side and names the side that cannot be read', async () => {
    const attention = (result: Awaited<ReturnType<ReturnType<typeof attentionSignalReader>['readSignals']>>) =>
      ({ readSignals: async () => result });
    const items = attention({ outcome: 'ok', signals: { creditLow: true } });
    const lost = attention({ outcome: 'unreadable', unreadableSources: ['attention-items'] });

    expect(await combinedSignalReader(items, async () => ({ releaseConsecutiveFailures: 2 })).readSignals(NOW))
      .toEqual({ outcome: 'ok', signals: { creditLow: true, releaseConsecutiveFailures: 2 } });
    expect(await combinedSignalReader(items, async () => { throw new Error('gone'); }).readSignals(NOW))
      .toEqual({ outcome: 'ok', signals: { creditLow: true, unreadableSources: ['liveness'] } });
    expect(await combinedSignalReader(lost, async () => ({ haltedOnPurpose: true, unreadableSources: ['train-status'] })).readSignals(NOW))
      .toEqual({ outcome: 'ok', signals: { haltedOnPurpose: true, unreadableSources: ['attention-items', 'train-status'] } });
  });

  it('returns unreadable signal source when attention store throws', async () => {
    const reading = await attentionSignalReader(new FailingAttentionRepo()).readSignals(NOW);
    expect(reading).toEqual({ outcome: 'unreadable', unreadableSources: ['attention-items'] });

    const dir = state.make();
    mkdirSync(join(dir, 'alerts'), { recursive: true });
    writeFileSync(join(dir, 'attention-items.json'), '{not json');
    const realRepo = new AttentionItemRepositoryAdapter({ stateDir: dir });
    expect(await attentionSignalReader(realRepo).readSignals(NOW)).toEqual({
      outcome: 'unreadable', unreadableSources: ['attention-items'],
    });
  });

  it('alerts test sends one bland message and refuses when ntfy env is missing', async () => {
    const dir = state.make();
    const delivery = new FakeDelivery();
    const ok = await runAlerts(['test', '--json'], {
      env: ntfyEnv(dir), loadInstallation: () => absentInstall(), delivery,
    });
    expect(ok.code).toBe(0);
    expect(ok.json).toEqual({ outcome: 'delivered' });
    expect(delivery.messages).toEqual([{ title: 'Fleet owner alert test', body: 'Owner alert test message.' }]);
    assertSecretFree(ok.out + ok.err, dir);

    for (const env of [{}, { FLEET_ALERTS_NTFY_ENDPOINT: ENDPOINT }, { FLEET_ALERTS_NTFY_ENDPOINT: ' ', FLEET_ALERTS_NTFY_TOKEN_FILE: join(dir, TOKEN_BASENAME) }]) {
      const denied = await runAlerts(['test', '--json'], { env, delivery });
      expect(denied.code).toBe(1);
      expect(denied.json?.reason ?? denied.json?.outcome).toBe('alerts-ntfy-unconfigured');
      assertSecretFree(denied.out + denied.err, dir);
    }
    expect(delivery.messages).toHaveLength(1);

    const failed = await runAlerts(['test', '--json'], {
      env: ntfyEnv(dir), delivery: new FakeDelivery({ outcome: 'unavailable', reason: 'unauthorized', code: 'unauthorized' }),
    });
    expect(failed.code).toBe(1);
    expect(failed.json?.reason).toBe('unauthorized');
    assertSecretFree(failed.out + failed.err, dir);
  });

  it('alerts status reports configuration booleans and failure state without printing paths or urls', async () => {
    const dir = state.make();
    const env = ntfyEnv(dir);
    const store = new OwnerAlertStateFileAdapter({ stateDir: dir });
    const base = initialOwnerAlertStoreState();
    const topics = { ...base.planState.topics, 'runs-stopped': { ...base.planState.topics['runs-stopped'], active: true } };
    expect((await store.save(0, {
      ...base,
      planState: { ...base.planState, topics },
      consecutiveSendFailures: 3,
      lastFailureCode: 'unreachable',
    })).outcome).toBe('saved');

    const result = await runAlerts(['status', '--json'], {
      stateDir: dir, env, loadInstallation: () => installWithAlerts(true, dir),
    });
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({
      outcome: 'ok',
      alertsEnabled: true,
      ntfyConfigured: true,
      consecutiveSendFailures: 3,
      lastFailureCode: 'unreachable',
      activeTopics: ['runs-stopped'],
    });
    assertSecretFree(result.out + result.err, dir);

    const plain = await runAlerts(['status'], {
      stateDir: dir, env, loadInstallation: () => installWithAlerts(true, dir),
    });
    expect(plain.code).toBe(0);
    expect(plain.out).toContain('consecutive-send-failures=3');
    assertSecretFree(plain.out + plain.err, dir);

    const noDir = await runAlerts(['status', '--json'], { env });
    expect(noDir.code).toBe(1);
    const noDirTick = await runAlerts(['tick', '--json'], { env });
    expect(noDirTick.code).toBe(1);
    assertSecretFree(noDir.out + noDir.err + noDirTick.out + noDirTick.err, dir);
  });

  it('alerts status answers state-unreadable without changing a damaged state file', async () => {
    const dir = state.make();
    const alertsDir = join(dir, 'alerts');
    mkdirSync(alertsDir, { recursive: true });
    const stateFile = join(alertsDir, 'state.json');
    writeFileSync(stateFile, '{damaged');
    const options: AlertsCliOptions = {
      stateDir: dir, env: {}, loadInstallation: () => installWithAlerts(true, dir),
    };

    const json = await runAlerts(['status', '--json'], options);
    const plain = await runAlerts(['status'], options);

    expect(json.code).toBe(1);
    expect(json.json).toEqual({ outcome: 'refused', reason: 'state-unreadable' });
    expect(plain.code).toBe(1);
    expect(plain.out).toContain('state-unreadable');
    expect(readFileSync(stateFile, 'utf8')).toBe('{damaged');
    expect(readdirSync(alertsDir)).toEqual(['state.json']);
    assertSecretFree(json.out + json.err + plain.out + plain.err, dir);
  });

  it('alerts status creates nothing in an empty state directory', async () => {
    const dir = state.make();
    const before = readdirSync(dir);
    const options: AlertsCliOptions = {
      stateDir: dir, env: {}, loadInstallation: () => installWithAlerts(true, dir),
    };

    const json = await runAlerts(['status', '--json'], options);
    const plain = await runAlerts(['status'], options);

    expect(before).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
    expect(json.code).toBe(0);
    expect(json.json?.outcome).toBe('ok');
    expect(plain.code).toBe(0);
    expect(plain.out).toContain('enabled=true');
    assertSecretFree(json.out + json.err + plain.out + plain.err, dir);
  });

  it('alerts status answers refused installation-invalid with exit 1 when the installation file is invalid', async () => {
    const dir = state.make();
    const env: Record<string, string | undefined> = {};
    const broken: (() => LoadResult)[] = [
      () => ({ status: 'invalid', file: join(dir, 'fleet.json'), errors: ['x'], warnings: [] }) as unknown as LoadResult,
      () => { throw new Error('unreadable'); },
    ];
    for (const loadInstallation of broken) {
      const options: AlertsCliOptions = { stateDir: dir, env, loadInstallation };
      const before = readdirSync(dir);

      const status = await runAlerts(['status', '--json'], options);
      const plain = await runAlerts(['status'], options);

      expect(status.code).toBe(1);
      expect(status.json).toEqual({
        outcome: 'refused',
        reason: 'installation-invalid',
        alertsEnabled: null,
        ntfyEndpointConfigured: false,
        ntfyTokenFileConfigured: false,
        ntfyConfigured: false,
        consecutiveSendFailures: 0,
        lastFailureCode: null,
        watched: { train: false, release: false, agy: false },
        activeTopics: [],
      });
      expect(plain.code).toBe(1);
      expect(plain.out).toContain('enabled=unknown');
      expect(readdirSync(dir)).toEqual(before);
      assertSecretFree(status.out + status.err + plain.out + plain.err, dir);
    }
  });

  it('usage errors exit 2 and oversized or non-finite signal input fails closed', async () => {
    const dir = state.make();
    const env = ntfyEnv(dir);
    for (const argv of [
      ['alerts', 'unknown'],
      ['alerts', 'tick', '--bogus'],
      ['alerts', 'status', 'extra'],
      ['alerts', 'test', '--json', '--extra'],
      ['alerts'],
    ]) {
      const captured = capture();
      expect(await runCli(argv, captured.io)).toBe(2);
      assertSecretFree(captured.out() + captured.err(), dir);
    }
    const help = capture();
    expect(await runCli(['alerts', '--help'], help.io)).toBe(0);
    expect(help.out()).toContain('alerts tick');

    const rows = [];
    for (let i = 0; i < 2_001; i += 1) {
      rows.push({
        revision: 1,
        item: item({ itemId: `bulk-${i}`, kind: 'conductor-park', subject: { kind: 'run', ref: `run-${i}` } }),
      });
    }
    mkdirSync(join(dir, 'oversized'), { recursive: true });
    writeFileSync(join(dir, 'oversized', 'attention-items.json'), JSON.stringify(rows));
    expect(await attentionSignalReader(new AttentionItemRepositoryAdapter({ stateDir: join(dir, 'oversized') })).readSignals(NOW)).toEqual({
      outcome: 'unreadable', unreadableSources: ['attention-items'],
    });

    const badTimeDir = join(dir, 'bad-time');
    mkdirSync(badTimeDir, { recursive: true });
    writeFileSync(join(badTimeDir, 'attention-items.json'), JSON.stringify([{
      revision: 1,
      item: { ...item({ itemId: 'bad', kind: 'conductor-park' }), lastRaisedAtIso: 'not-a-time' },
    }]));
    const badTime = new AttentionItemRepositoryAdapter({ stateDir: badTimeDir });
    expect(await attentionSignalReader(badTime).readSignals(NOW)).toEqual({
      outcome: 'unreadable', unreadableSources: ['attention-items'],
    });
    expect(await attentionSignalReader(badTime).readSignals('not-a-time')).toEqual({
      outcome: 'unreadable', unreadableSources: ['attention-items'],
    });

    const delivery = new FakeDelivery();
    const badClock = await runAlerts(['tick', '--json'], {
      stateDir: dir, env, loadInstallation: () => installWithAlerts(true, dir),
      attentionItemRepo: badTime, delivery, now: () => 'not-a-time',
    });
    expect(badClock.code).toBe(1);
    expect(badClock.json?.reason).toBe('invalid-clock');
    expect(delivery.messages).toHaveLength(0);
    assertSecretFree(badClock.out + badClock.err, dir);
  });
});
