// Telemetry composition (OT4b-1): telemetry's own read-only receipt read plus
// the export wiring — no-ops unless policy, salt, endpoint and token file
// configure it (plan §3.3, §3.5, §3.9). The reads are its own instances, never
// the evidence context's; the export writes only its own disposition store.
import { createHmac, randomBytes } from 'node:crypto';
import { types } from 'node:util';
import { createRequire } from 'node:module';

import {
  type ApiReviewTelemetryEvent,
  EvidenceAssessmentRepositoryAdapter,
  InspectAcceptanceEvidenceUseCase,
} from '@fleet/evidence-and-acceptance';
import {
  AcceptanceReceiptReadAdapter,
  AttemptRepositoryAdapter,
  ExportRunTelemetryUseCase,
  apiReviewSpan,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  NoopRunTelemetryAdapter,
  NoopRunTelemetryMarkAdapter,
  TelemetryDispositionAdapter,
  WorkOrderRepositoryAdapter,
  createOtlpHttpRunTelemetryAdapter,
  telemetrySaltFingerprint,
  type ExportRunTelemetrySelection,
  type RunTelemetryPort,
  type TelemetryHmac,
  type TelemetryResourceInput,
} from '@fleet/work-execution';
import { TELEMETRY_SALT_MIN_DISTINCT, TELEMETRY_SALT_PATTERN, type ResolvedTelemetryPolicy } from '@fleet/installation';
import { DriverTelemetryExporter } from '../telemetry-exporter.js';

/** The CLI package version, a build-time constant (plan §3.2). */
const SERVICE_VERSION = createRequire(import.meta.url)('../../package.json').version;

export interface ComposeTelemetryOptions {
  /** Directory for file-backed state; every store is in-memory when omitted. */
  readonly stateDir?: string;
  /** The resolved telemetry policy (`resolveTelemetryPolicy`). */
  readonly policy: ResolvedTelemetryPolicy;
  /**
   * Host environment; the call site passes `process.env`. The endpoint and
   * token file come from `FLEET_TELEMETRY_ENDPOINT` and
   * `FLEET_TELEMETRY_TOKEN_FILE` (plan §3.9); neither is ever logged.
   */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The span sender (tests only); production builds the OTLP adapter from the policy and environment. */
  readonly telemetryPort?: RunTelemetryPort;
}

/**
 * What became of one api review span, as a closed word: `sent` (the port took
 * it), `skipped` (no usable salt, telemetry off, or the span stayed pending), `refused` (the span
 * could not be built from the event, or the port refused it) or `failed` (the
 * port threw, rejected or did not answer in time). Never an error text.
 */
export type ApiReviewSpanDelivery = 'sent' | 'skipped' | 'refused' | 'failed';

/** An api review span waits this long for the port; delivery is best-effort. */
const API_REVIEW_SPAN_SEND_MS = 2000;

/** The resolved policy without its salt: what the runtime may expose (the salt never leaves the composer). */
export type TelemetryPolicyView = Omit<ResolvedTelemetryPolicy, 'salt'>;

/** A fixed configuration code; never the endpoint, token or salt. */
export type TelemetryConfiguredState =
  | 'configured'
  | 'disabled'
  | 'no-salt'
  | 'salt-invalid'
  | 'no-endpoint'
  | 'no-token-file'
  | 'endpoint-invalid'
  | 'endpoint-needs-https'
  | 'token-file-unreadable'
  | 'token-empty';

function isValidSalt(salt: string): boolean {
  return TELEMETRY_SALT_PATTERN.test(salt) && salt.length % 2 === 0 && new Set(salt).size >= TELEMETRY_SALT_MIN_DISTINCT;
}

function policyView(policy: ResolvedTelemetryPolicy): TelemetryPolicyView {
  return Object.freeze({
    enabled: policy.enabled,
    projectName: policy.projectName,
    route: policy.route,
    sampleRatio: policy.sampleRatio,
    sendCost: policy.sendCost,
    includeDryRun: policy.includeDryRun,
    projectAliases: policy.projectAliases,
  });
}

/** Bytewise order, the same on every host and locale. */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

function addIfNonEmpty(values: Set<string>, value: string | null | undefined): void {
  if (typeof value === 'string' && value !== '') {
    values.add(value);
  }
}

/** An attempt's operator ids and free-text paths (never a run id). */
function addAttemptCanaries(
  values: Set<string>,
  attempt: {
    readonly id: string;
    readonly workOrderId: string;
    readonly priorAttemptId?: string | null;
    readonly worktreePath?: string | null;
    readonly briefPackagePath?: string | null;
    readonly sessionId?: string | null;
  },
): void {
  addIfNonEmpty(values, attempt.id);
  addIfNonEmpty(values, attempt.workOrderId);
  addIfNonEmpty(values, attempt.priorAttemptId);
  addIfNonEmpty(values, attempt.worktreePath);
  addIfNonEmpty(values, attempt.briefPackagePath);
  addIfNonEmpty(values, attempt.sessionId);
}

/** The step remainder of each journal key (the run id prefix goes out raw by plan). */
function addJournalKeyCanaries(
  values: Set<string>,
  runId: string,
  entries: readonly { readonly key: string | null }[],
): void {
  for (const entry of entries) {
    if (entry.key === null) {
      continue;
    }
    const stripped = entry.key.startsWith(`${runId}/`) ? entry.key.slice(runId.length + 1) : entry.key;
    if (stripped.length >= 4) {
      values.add(stripped);
    }
  }
}

/** A work order's identity, project and owned-path fields. */
function addWorkOrderCanaries(
  values: Set<string>,
  workOrder: {
    readonly id: string;
    readonly projectId: string;
    readonly taskId: string;
    readonly laneId: string;
    readonly repository: string;
    readonly ownedPaths: readonly string[];
  } | null,
): void {
  if (workOrder === null) {
    return;
  }
  addIfNonEmpty(values, workOrder.id);
  addIfNonEmpty(values, workOrder.projectId);
  addIfNonEmpty(values, workOrder.taskId);
  addIfNonEmpty(values, workOrder.laneId);
  addIfNonEmpty(values, workOrder.repository);
  for (const owned of workOrder.ownedPaths) {
    addIfNonEmpty(values, owned);
  }
}

/** The store reads `computeCanaryValues` needs, so a test can fake them without a filesystem. */
export interface CanaryValuePorts {
  readonly attempts: { listAllAttempts(): Promise<unknown> };
  readonly runs: { list(): Promise<unknown> };
  readonly workOrders: { listWorkOrdersByProject(): Promise<unknown> };
  readonly journal: {
    listForRuns?(runIds: readonly string[]): Promise<unknown>;
    listAll?(): Promise<unknown>;
  };
}

interface CanaryRun {
  readonly runId: string;
  readonly workOrderId: string;
}

interface CanaryJournalEntry {
  readonly runId: string;
  readonly key: string | null;
  readonly recordedAtIso: string;
}

/** One journal read per command: a second read of either shape fails closed. */
export function budgetedJournalReaderForTest(journal: CanaryValuePorts['journal']) {
  return budgetedJournalReader(journal);
}

function budgetedJournalReader(journal: CanaryValuePorts['journal']) {
  let reads = 0;
  const spend = (): void => {
    if (reads >= 1) {
      throw new TypeError('journal-read-budget-exceeded');
    }
    reads += 1;
  };
  return {
    async grouped(runIds: readonly string[]): Promise<unknown> {
      spend();
      if (typeof journal.listForRuns !== 'function') {
        throw new TypeError('journal-unreadable');
      }
      return journal.listForRuns(runIds);
    },
    async all(): Promise<unknown> {
      spend();
      if (typeof journal.listAll !== 'function') {
        throw new TypeError('journal-unreadable');
      }
      return journal.listAll();
    },
    hasGrouped: typeof journal.listForRuns === 'function',
    hasAll: typeof journal.listAll === 'function',
  };
}

async function boundedRead(read: () => Promise<unknown>, code: string): Promise<unknown[]> {
  let result: unknown;
  try {
    result = await read();
  } catch {
    throw new TypeError(code);
  }
  if (!Array.isArray(result)) {
    throw new TypeError(code);
  }
  return result;
}

/** Read each field once into locals; any throw or invalid field is the fixed refusal. */
function snapshotEntry(entry: unknown): CanaryJournalEntry {
  try {
    if (typeof entry !== 'object' || entry === null) {
      throw new TypeError('journal-unreadable');
    }
    const record = entry as { runId?: unknown; key?: unknown; recordedAtIso?: unknown };
    const runId = record.runId;
    const key = record.key;
    const recordedAtIso = record.recordedAtIso;
    if (
      typeof runId !== 'string' ||
      !(key === null || typeof key === 'string') ||
      typeof recordedAtIso !== 'string' ||
      Number.isNaN(Date.parse(recordedAtIso))
    ) {
      throw new TypeError('journal-unreadable');
    }
    return { runId, key, recordedAtIso };
  } catch {
    throw new TypeError('journal-unreadable');
  }
}

function isCanaryRun(run: unknown): run is CanaryRun {
  if (typeof run !== 'object' || run === null) {
    return false;
  }
  const record = run as { runId?: unknown; workOrderId?: unknown };
  return typeof record.runId === 'string' && typeof record.workOrderId === 'string';
}

function windowBounds(selection: { sinceIso: unknown; untilIso: unknown }, nowIso: string): [number, number] {
  const since = typeof selection.sinceIso === 'string' ? Date.parse(selection.sinceIso) : Number.NaN;
  const until = Date.parse(typeof selection.untilIso === 'string' ? selection.untilIso : nowIso);
  if (Number.isNaN(since) || Number.isNaN(until)) {
    throw new TypeError('canary-selection-invalid');
  }
  return [since, until];
}

/**
 * The redaction canary values for one selection, reading the run journal
 * exactly once. Any invalid read or selection throws one fixed TypeError; the
 * command maps that to `canary-unreadable`.
 */
export async function computeCanaryValues(
  ports: CanaryValuePorts,
  selection: ExportRunTelemetrySelection,
  nowIso: string,
): Promise<readonly string[]> {
  if (typeof selection !== 'object' || selection === null) {
    throw new TypeError('canary-selection-invalid');
  }
  const kind = (selection as { kind?: unknown }).kind;
  if (kind !== 'run' && kind !== 'work-order' && kind !== 'window') {
    throw new TypeError('canary-selection-invalid');
  }
  if (kind === 'run' && typeof (selection as { runId?: unknown }).runId !== 'string') {
    throw new TypeError('canary-selection-invalid');
  }
  if (kind === 'work-order' && typeof (selection as { workOrderId?: unknown }).workOrderId !== 'string') {
    throw new TypeError('canary-selection-invalid');
  }
  const bounds = kind === 'window' ? windowBounds(selection as never, nowIso) : null;

  const [attempts, runs, workOrders] = await Promise.all([
    boundedRead(() => ports.attempts.listAllAttempts(), 'attempts-unreadable'),
    boundedRead(() => ports.runs.list(), 'canary-selection-invalid'),
    boundedRead(() => ports.workOrders.listWorkOrdersByProject(), 'work-orders-unreadable'),
  ]);

  const values = new Set<string>();
  const workOrderIds = new Set<string>();
  for (const attempt of attempts) {
    if (typeof attempt !== 'object' || attempt === null) {
      throw new TypeError('attempts-unreadable');
    }
    try {
      const record = attempt as Parameters<typeof addAttemptCanaries>[1];
      const workOrderId = record.workOrderId;
      addAttemptCanaries(values, record);
      workOrderIds.add(workOrderId);
    } catch {
      throw new TypeError('attempts-unreadable');
    }
  }

  const reader = budgetedJournalReader(ports.journal);
  const allRuns: CanaryRun[] = [];
  for (const run of runs) {
    if (!isCanaryRun(run)) {
      throw new TypeError('canary-selection-invalid');
    }
    allRuns.push(run);
  }

  // Runs and their entries, selected from the selection only (never "all" on an unknown one).
  const selected: Array<{ run: CanaryRun; entries: readonly CanaryJournalEntry[] }> = [];
  if (kind === 'window') {
    if (!reader.hasAll) {
      throw new TypeError('journal-unreadable');
    }
    const [since, until] = bounds as [number, number];
    const everything = await reader.all();
    if (!Array.isArray(everything)) {
      throw new TypeError('journal-unreadable');
    }
    const byRun = new Map<string, CanaryJournalEntry[]>();
    for (const raw of everything) {
      const entry = snapshotEntry(raw);
      const list = byRun.get(entry.runId) ?? [];
      list.push(entry);
      byRun.set(entry.runId, list);
    }
    for (const run of allRuns) {
      const entries = byRun.get(run.runId) ?? [];
      const inWindow = entries.some((entry) => {
        const at = Date.parse(entry.recordedAtIso);
        return !Number.isNaN(at) && at >= since && at <= until;
      });
      if (inWindow) {
        selected.push({ run, entries });
      }
    }
  } else {
    if (!reader.hasGrouped) {
      throw new TypeError('journal-unreadable');
    }
    const chosen = allRuns.filter((run) =>
      kind === 'run'
        ? run.runId === (selection as { runId: string }).runId
        : run.workOrderId === (selection as { workOrderId: string }).workOrderId,
    );
    if (kind === 'run' && chosen.length === 0) {
      throw new TypeError('canary-selection-invalid');
    }
    const grouped = await reader.grouped(chosen.map((run) => run.runId));
    if (!(grouped instanceof Map)) {
      throw new TypeError('journal-unreadable');
    }
    for (const run of chosen) {
      const entries: unknown = grouped.get(run.runId);
      if (!Array.isArray(entries)) {
        throw new TypeError('journal-unreadable');
      }
      selected.push({ run, entries: entries.map(snapshotEntry) });
    }
  }

  for (const { run, entries } of selected) {
    addIfNonEmpty(values, run.workOrderId);
    workOrderIds.add(run.workOrderId);
    addJournalKeyCanaries(values, run.runId, entries);
  }
  // One read of the work-order store, filtered to the collected ids.
  for (const workOrder of workOrders) {
    const record = workOrder as (Parameters<typeof addWorkOrderCanaries>[1]) ;
    if (record !== null && workOrderIds.has(record.id)) {
      addWorkOrderCanaries(values, record);
    }
  }
  // Receipt ids are never collected: the receipt port exposes them only as
  // opaque `TelemetryHashInput` tokens that are only ever hashed.
  return [...values].sort(compareCodeUnits);
}

export function composeTelemetry({ stateDir, policy, env, telemetryPort: injectedPort }: ComposeTelemetryOptions) {
  const repository = new EvidenceAssessmentRepositoryAdapter({ stateDir, readOnly: true });
  const inspector = new InspectAcceptanceEvidenceUseCase({ repo: repository });
  const acceptanceReceiptRead = new AcceptanceReceiptReadAdapter({ inspector });

  // Read-only stores (plan §3.3): the export writes only its disposition store.
  const attemptRepo = new AttemptRepositoryAdapter({ stateDir, readOnly: true });
  const journal = new LaneRunJournalAdapter({ stateDir, readOnly: true });
  const runRepo = new LaneRunRepositoryAdapter({ stateDir, readOnly: true });
  const workOrderRepo = new WorkOrderRepositoryAdapter({ stateDir, readOnly: true });
  const dispositions = new TelemetryDispositionAdapter({ stateDir });

  // The installation validator's own salt rule (lowercase hex, whole bytes, not a
  // placeholder), re-checked here so a direct caller can never key an HMAC or
  // build a sender with an invalid salt.
  const saltSet = typeof policy.salt === 'string' && policy.salt !== '';
  const salt = saltSet && isValidSalt(policy.salt as string) ? (policy.salt as string) : null;
  const hmac: TelemetryHmac | null =
    salt === null
      ? null
      : (message) =>
          new Uint8Array(
            createHmac('sha256', Buffer.from(salt, 'hex')).update(message, 'utf8').digest(),
          );
  const saltFingerprint = hmac === null ? null : telemetrySaltFingerprint(hmac);

  const endpoint = env.FLEET_TELEMETRY_ENDPOINT;
  const tokenFile = env.FLEET_TELEMETRY_TOKEN_FILE;

  // The driver's one stop controller (OT5): its signal is wired to the OTLP
  // adapter and to the background exporter, so the exporter's stop aborts an
  // in-flight HTTP send and the driver's exit obeys the 2 s stop race.
  const stopController = new AbortController();

  let telemetryPort: RunTelemetryPort = new NoopRunTelemetryAdapter();
  let configured: TelemetryConfiguredState;
  if (!policy.enabled) {
    configured = 'disabled';
  } else if (salt === null) {
    configured = saltSet ? 'salt-invalid' : 'no-salt';
  } else if (injectedPort !== undefined) {
    telemetryPort = injectedPort;
    configured = 'configured';
  } else if (typeof endpoint !== 'string' || endpoint.trim() === '') {
    configured = 'no-endpoint';
  } else if (typeof tokenFile !== 'string' || tokenFile.trim() === '') {
    configured = 'no-token-file';
  } else {
    const built = createOtlpHttpRunTelemetryAdapter({
      endpoint,
      tokenFile,
      route: policy.route,
      resource: { serviceVersion: SERVICE_VERSION, projectName: policy.projectName },
      stopSignal: stopController.signal,
    });
    if (built.ok) {
      telemetryPort = built.adapter;
      configured = 'configured';
    } else {
      configured = built.reason;
    }
  }

  const exportTelemetry =
    hmac === null
      ? null
      : new ExportRunTelemetryUseCase({
          runRepo,
          journal,
          attemptRepo,
          workOrderRepo,
          receipts: acceptanceReceiptRead,
          dispositions,
          telemetry: telemetryPort,
          hmac,
        });

  // The live driver's background exporter (OT5): it marks advances and drains
  // them in the background, off the lane's critical path. Only a valid salt
  // builds it; the no-op mark adapter is the default. A `conductor run --once`
  // driver marks its runs and stops in the same moment, so its exporter reads
  // the state and then has its request aborted: FLEET_TELEMETRY_SENDER=process
  // leaves the exporter out, and `fleet-v2 telemetry export --last <minutes>`,
  // run on a timer as its own process, sends the spans instead. Any other
  // value keeps the exporter.
  const exporter =
    hmac === null || exportTelemetry === null || env.FLEET_TELEMETRY_SENDER === 'process'
      ? null
      : new DriverTelemetryExporter({
          exportTelemetry,
          policy: policyView(policy),
          stopSignal: stopController.signal,
        });

  /**
   * The OTLP resource input for dry-run encoding (plan §3.2): the CLI package
   * version and the policy's project name, frozen.
   */
  const resource: TelemetryResourceInput = Object.freeze({
    serviceVersion: SERVICE_VERSION,
    projectName: policy.projectName,
  });

  /**
   * The redaction canary values of the real state directory's records (plan
   * §3.8): every free-text value and raw operator id that must never reach the
   * encoded payload — attempt identity fields, work order identity, project and
   * owned-path fields, run work order ids and the step remainder of each run
   * journal key. Run ids and journal entry ids go out raw by plan and are never
   * collected. A store read that throws rejects the whole call; the command
   * catches that and reports `canary-unreadable`.
   */
  const canaryValues = (selection: ExportRunTelemetrySelection, nowIso: string): Promise<readonly string[]> =>
    computeCanaryValues({ attempts: attemptRepo, runs: runRepo, workOrders: workOrderRepo, journal }, selection, nowIso);

  /**
   * Records one api review call as a closed `review` span. Delivery is
   * best-effort: the command line force-exits a bounded command shortly after
   * it finishes, so a span still in flight then is lost. Never throws, never
   * rejects, and the review never waits on it beyond the transport's own
   * fire-and-forget hand-off. Spans go to the attempt trace (no run id).
   */
  const recordApiReviewSpan = async (event: ApiReviewTelemetryEvent): Promise<ApiReviewSpanDelivery> => {
    try {
      if (hmac === null || !policy.enabled) {
        return 'skipped';
      }
      const span = apiReviewSpan(
        hmac,
        {
          callId: randomBytes(16).toString('hex'),
          attemptId: event.attemptId,
          runId: null,
          model: event.model,
          provider: null,
          outcome: event.outcome,
          kind: event.kind ?? null,
          result: event.result ?? null,
          inputTokens: event.inputTokens ?? null,
          outputTokens: event.outputTokens ?? null,
          wallSeconds: event.wallSeconds,
          nowIso: event.nowIso,
        },
        types.isProxy,
      );
      if (span === null) {
        return 'refused';
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), API_REVIEW_SPAN_SEND_MS);
        timer.unref();
      });
      try {
        const sent = await Promise.race([
          telemetryPort.send([span], { atMs: Date.now() + API_REVIEW_SPAN_SEND_MS }),
          timeout,
        ]);
        if (sent === 'timeout') {
          return 'failed';
        }
        if (sent.errorKind !== null) {
          // A network, timeout or other send error: the port tried and failed.
          return 'failed';
        }
        if (sent.dispositions.some((d) => d.disposition.state === 'rejected')) {
          return 'refused';
        }
        // Only an exported span counts as sent; pending (no endpoint, no-op port) is not delivery.
        return sent.dispositions.length > 0 && sent.dispositions.every((d) => d.disposition.state === 'exported')
          ? 'sent'
          : 'skipped';
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return 'failed';
    }
  };

  return {
    telemetry: {
      recordApiReviewSpan,
      acceptanceReceiptRead,
      dispositions,
      exportTelemetry,
      configured,
      saltFingerprint: saltFingerprint,
      policy: policyView(policy),
      resource,
      canaryValues,
      // OT5: the driver's mark port and the background exporter's lifetime. The
      // no-op mark is the default; `startExporter`/`stopExporter` are null
      // without a salt, and `stopExporter` aborts the stop controller before
      // awaiting the exporter's `stop()` so an in-flight HTTP send ends.
      mark: exporter ?? new NoopRunTelemetryMarkAdapter(),
      startExporter: exporter === null ? null : () => exporter.start(),
      stopExporter:
        exporter === null
          ? null
          : () => {
              stopController.abort();
              return exporter.stop();
            },
    },
  };
}
