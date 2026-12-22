// Who sends the driver's spans: the driver's own exporter, which a
// `conductor run --once` pass stops in the moment it gets its marks, or a
// separate `telemetry export --last <minutes>` process. A real loopback HTTP
// server stands in for the collector; the state is a seeded temp directory.
import { mkdtempSync, promises as fs, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ResolvedTelemetryPolicy } from '@fleet/installation';
import {
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  NoopRunTelemetryMarkAdapter,
  type ExportRunTelemetryRequest,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from '../composition.js';
import { composeTelemetry } from '../composition/telemetry.js';
import type { CliIo } from '../index.js';
import { telemetryCommand } from '../telemetry.js';

const RUN_ID = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAV';
/** Half an hour ago on the real clock, which the send deadline runs on. */
const RECORDED_AT = new Date(Date.now() - 30 * 60_000).toISOString();

const POLICY: ResolvedTelemetryPolicy = {
  enabled: true,
  projectName: 'fleet-lanes',
  route: 'collector',
  sampleRatio: 1,
  sendCost: true,
  includeDryRun: true,
  projectAliases: {},
  salt: '0123456789abcdef'.repeat(4),
};

let stateDir: string;
let collector: Server;
let endpoint: string;
/** The span count of each request the collector answered. */
let received: number[];

async function seedRun(): Promise<void> {
  const created = await new LaneRunRepositoryAdapter({ stateDir }).create({
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-example-1',
    tier: 1,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: [],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-rev-1',
  });
  expect(created.outcome).toBe('saved');
  const journal = new LaneRunJournalAdapter({ stateDir });
  const base = {
    version: 1 as const,
    key: `${RUN_ID}/r0/dispatch/0/a1`,
    runId: RUN_ID,
    recordedAtIso: RECORDED_AT,
    mode: null,
    expectedRevision: null,
    reasonCode: null,
    detail: null,
    grantId: null,
    state: null,
  };
  const intent = await journal.append({
    ...base,
    entryId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
    kind: 'intent',
    mintedId: 'att-example-1',
    outcome: null,
  });
  expect(intent.outcome).toBe('appended');
  const result = await journal.append({
    ...base,
    entryId: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
    kind: 'result',
    mintedId: null,
    outcome: 'completed',
  });
  expect(result.outcome).toBe('appended');
}

function compose(env: Readonly<Record<string, string>> = {}) {
  return composeTelemetry({
    stateDir,
    policy: POLICY,
    env: { FLEET_TELEMETRY_ENDPOINT: endpoint, FLEET_TELEMETRY_TOKEN_FILE: join(stateDir, 'token'), ...env },
  }).telemetry;
}

async function exportCli(args: readonly string[], telemetry: unknown = compose(), now?: Date) {
  const out: string[] = [];
  const err: string[] = [];
  const io = { stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text) } as unknown as CliIo;
  const code = await telemetryCommand(['export', ...args], io, { telemetry } as unknown as FleetCliRuntime, {
    ...(now === undefined ? {} : { now: () => now }),
  });
  return { code, out: out.join(''), err: err.join('') };
}

beforeEach(async () => {
  stateDir = mkdtempSync(join(tmpdir(), 'fleet-v2-telemetry-sender-'));
  writeFileSync(join(stateDir, 'token'), 'example-token');
  received = [];
  collector = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        resourceSpans: { scopeSpans: { spans: unknown[] }[] }[];
      };
      received.push(body.resourceSpans.flatMap((r) => r.scopeSpans).flatMap((s) => s.spans).length);
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(collector.address() as AddressInfo).port}/v1/traces`;
  await seedRun();
});

afterEach(async () => {
  collector.closeAllConnections();
  await new Promise((resolve) => collector.close(resolve));
  await fs.rm(stateDir, { recursive: true, force: true });
});

describe('who sends the spans of a one-pass driver', () => {
  it('the driver exporter that is stopped right after its marks sends nothing and records a timeout', async () => {
    const telemetry = compose();
    telemetry.startExporter!();
    telemetry.mark.mark({ kind: 'run', runId: RUN_ID });
    // The driver has a few awaits between the marks and the stop, so the export has begun.
    await new Promise((resolve) => setImmediate(resolve));
    await telemetry.stopExporter!();

    expect(received).toEqual([]);
    const read = await telemetry.dispositions.read();
    expect(read.outcome === 'read' && read.record.counters.timeout).toBe(1);
    expect(read.outcome === 'read' && read.record.lastExportAtIso).toBeNull();
  });

  it('FLEET_TELEMETRY_SENDER=process leaves the exporter out of the driver and keeps the export', () => {
    const telemetry = compose({ FLEET_TELEMETRY_SENDER: 'process' });
    expect(telemetry.mark).toBeInstanceOf(NoopRunTelemetryMarkAdapter);
    expect(telemetry.startExporter).toBeNull();
    expect(telemetry.stopExporter).toBeNull();
    expect(telemetry.configured).toBe('configured');
    expect(telemetry.exportTelemetry).not.toBeNull();
  });

  it.each(['', 'driver', 'Process'])('FLEET_TELEMETRY_SENDER=%j keeps the driver exporter', (value) => {
    expect(compose({ FLEET_TELEMETRY_SENDER: value }).startExporter).toBeTypeOf('function');
  });

  it('export --last sends the runs of the window once, and a second run sends nothing', async () => {
    const first = await exportCli(['--last', '60']);
    expect(first.code).toBe(0);
    const { counts } = JSON.parse(first.out) as { counts: { exported: number; pending: number } };
    expect(counts.exported).toBeGreaterThan(0);
    expect(counts.pending).toBe(0);
    expect(received).toEqual([counts.exported]);

    const second = await exportCli(['--last', '60']);
    expect(second.code).toBe(0);
    expect(received).toHaveLength(1);
  });

  it('two exports at the same time send every span once, and the second says why it sent nothing', async () => {
    const results = await Promise.all([exportCli(['--last', '60']), exportCli(['--last', '60'], compose())]);
    expect(results.map((result) => result.code).sort()).toEqual([0, 1]);
    const busy = results.find((result) => result.code === 1)!;
    expect(JSON.parse(busy.out)).toMatchObject({ outcome: 'refused', reason: 'sender-busy' });
    expect(received).toHaveLength(1);
  });

  it('export --last leaves out a run whose last entry is older than the window', async () => {
    const result = await exportCli(['--last', '29']);
    expect(JSON.parse(result.out)).toMatchObject({ outcome: 'nothing-selected' });
    expect(received).toEqual([]);
  });
});

describe('telemetry export --last', () => {
  it('builds a window that ends now', async () => {
    const requests: ExportRunTelemetryRequest[] = [];
    const exportTelemetry = {
      execute: async (request: ExportRunTelemetryRequest) => {
        requests.push(request);
        return { outcome: 'nothing-selected', counts: {} };
      },
    };
    await exportCli(['--last=90'], { ...compose(), exportTelemetry }, new Date('2026-10-02T00:30:00.000Z'));
    expect(requests[0]!.selection).toEqual({
      kind: 'window',
      sinceIso: '2026-10-01T23:00:00.000Z',
      untilIso: null,
    });
  });

  it.each(['0', '-5', '1.5', '10081', 'soon'])('refuses %s as a usage error', async (value) => {
    const result = await exportCli([`--last=${value}`]);
    expect(result.code).toBe(2);
    expect(result.err).toBe('--last requires an integer from 1 to 10080\n');
  });

  it.each([
    ['--since', '2026-10-01T00:00:00.000Z'],
    ['--run', RUN_ID],
  ])('cannot be combined with %s', async (flag, value) => {
    const result = await exportCli(['--last', '60', flag, value]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('exactly one of');
  });
});

describe('telemetry export --backlog', () => {
  it('resends what an earlier failed export left pending, and nothing after that', async () => {
    const failed = await exportCli(['--last', '60'], compose({ FLEET_TELEMETRY_ENDPOINT: 'http://127.0.0.1:1/v1/traces' }));
    expect(failed.code).toBe(1);
    const { counts } = JSON.parse(failed.out) as { counts: { pending: number } };
    expect(counts.pending).toBeGreaterThan(0);

    const sent = await exportCli(['--backlog', '500']);
    expect(sent.code).toBe(0);
    expect(JSON.parse(sent.out)).toMatchObject({ counts: { exported: counts.pending }, backlog: { expired: 0, remaining: 0 } });
    expect((await exportCli(['--backlog', '500'])).code).toBe(0);
    expect(received).toEqual([counts.pending]);
  });

  it.each(['0', '2049', 'all'])('refuses %s as a usage error', async (value) => {
    const result = await exportCli([`--backlog=${value}`]);
    expect(result).toMatchObject({ code: 2, err: '--backlog requires an integer from 1 to 2048\n' });
  });

  it.each([['--last', '60'], ['--retry-rejected']])('cannot be combined with %s', async (...flags) => {
    expect((await exportCli(['--backlog', '5', ...flags])).code).toBe(2);
  });
});
