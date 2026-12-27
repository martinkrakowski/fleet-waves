/**
 * The `fleet-v2 tui` CLI boundary: help/usage handling, interactive-terminal
 * refusal, and the shell loop. The Runs and To-do screens read in-process from
 * the local state stores; Questions and Permissions read and submit over /v1
 * only with an explicit confirmation before each write; Watch reads a lane
 * run's redacted output incrementally and never writes or accepts input. A
 * token lives in memory only.
 */
import { createElement } from 'react';
import type { ReactElement } from 'react';
import { render } from 'ink';

import { WATCH_BUFFER_LIMITS } from '@fleet/work-execution';

import type { CliIo } from '../index.js';
import type { FleetCliRuntime } from '../composition.js';
import { TuiApp } from './app.js';
import {
  createTuiApiClient,
  exchangeSessionToken,
  RETRYABLE_EXCHANGE_REASONS,
  type TuiApiClient,
  type TuiApiFailure,
  type TuiWatchResult,
} from './api.js';
import { createTuiDataSource, type TuiWatchRun } from './data.js';
import {
  capturesKeys,
  initialInputState,
  printable,
  reduceInput,
  renderInputLines,
  type TuiInputEffect,
  type TuiInputScreen,
  type TuiInputState,
  type TuiKey,
} from './input.js';
import { createRetrySchedule, formatLastKnownAge } from './offline.js';
import { nextScreenId, type TuiAction, type TuiScreen } from './shell.js';

export const TUI_HELP = `Usage: fleet-v2 tui [--thread-id <id>] [--run-id <id>]

Open the shared fleet-v2 terminal shell. The Runs and To-do screens are read
in-process from the local state stores. The Questions and Permissions screens
read and submit over /v1 HTTP when FLEET_API_URL is configured, with an explicit
confirmation before every write; one-way questions stay read-only. The Watch
screen reads one lane run's redacted output incrementally and is strictly
read-only: it accepts no input and writes nothing.
A screen whose read fails keeps its last known rows, dimmed, with their age and
no actions, and is read again after a delay.

  n   next screen (Runs, Questions, Permissions, To-do, Watch)
  p   previous screen
  r   re-read the current screen's data
  q   quit

Questions and Permissions:
  j/k or arrows   move        Enter   open
  a / x / o       accept, reject, choose an option (questions)
  a / d           allow, deny (permissions)
  y               confirm the write    n or Esc   cancel

Options and environment:
  --thread-id <id>   thread for Permissions
  --run-id <id>      lane run for Watch
  FLEET_API_URL      the /v1 base URL

Writes need a bearer token, or an interactive session secret exchanged once for
one, that the host supplies in memory. A token is never read from disk, never
taken from a flag and never put in a URL.

Exit codes: 0 quit, 1 refused (no interactive terminal), 2 usage error.`;

export interface TuiRendered {
  readonly waitUntilExit: () => Promise<unknown>;
  readonly rerender: (tree: ReactElement) => void;
  readonly unmount: () => void;
}

export interface TuiCommandOptions {
  /** Default: process.stdin.isTTY === true && process.stdout.isTTY === true. */
  readonly interactive?: boolean;
  /** Default: ink's render(). */
  readonly render?: (tree: ReactElement) => TuiRendered;
  /** Default: () => new Date().toISOString(). */
  readonly nowIso?: () => string;
  /** The /v1 base URL; default process.env.FLEET_API_URL. */
  readonly apiUrl?: string;
  /** In-memory bearer token; never read from disk or argv. */
  readonly token?: string;
  /** Interactive session secret, exchanged once in memory for a scoped token. */
  readonly sessionSecret?: string;
  /** Thread for the Permissions screen; `--thread-id` overrides it. */
  readonly threadId?: string;
  /** Lane run for the Watch screen; `--run-id` overrides it. */
  readonly runId?: string;
  /** Read-only watch source; default: the runtime's in-process `watchLaneRun` port. */
  readonly watchRun?: TuiWatchRun;
  /** Default: global fetch. */
  readonly fetchImpl?: typeof fetch;
  /** Request timeout in ms; default 5000. */
  readonly timeoutMs?: number;
  /** Timers for the offline retry; default setTimeout and clearTimeout. */
  readonly retryTimers?: {
    readonly setTimer: (run: () => void, delayMs: number) => unknown;
    readonly clearTimer: (timer: unknown) => void;
  };
}

const NOT_CONFIGURED_ROWS = ['API not configured (set FLEET_API_URL)'] as const;
const EXCHANGE_SCOPES = ['read', 'message', 'verdict'] as const;

const DEFAULT_RETRY_TIMERS: NonNullable<TuiCommandOptions['retryTimers']> = {
  setTimer: (run, delayMs) => setTimeout(run, delayMs),
  clearTimer: (timer) => {
    clearTimeout(timer as ReturnType<typeof setTimeout>);
  },
};

/** What one read of a screen gave. A `notice` is not a read and not a failure. */
type ScreenRead =
  | { readonly kind: 'notice'; readonly rows: readonly string[] }
  | { readonly kind: 'rows'; readonly rows: readonly string[] }
  | {
      readonly kind: 'list';
      readonly screen: TuiInputScreen;
      readonly items: Parameters<typeof initialInputState>[1];
      readonly truncated: boolean;
    }
  | { readonly kind: 'failed'; readonly reason: string; readonly line: string };

/** The last good read of one screen. */
interface LastKnown {
  readonly lines: readonly string[];
  readonly readAtIso: string;
}

/** The list as a good read gave it, with the cursor marker blanked. */
function keptListLines(screen: TuiInputScreen, items: Parameters<typeof initialInputState>[1]): readonly string[] {
  return renderInputLines(initialInputState(screen, items)).map((line) =>
    line.startsWith('> ') ? `  ${line.slice(2)}` : line,
  );
}

function offlineLine(kept: LastKnown, reason: string, nowIso: string): string {
  const age = formatLastKnownAge(kept.readAtIso, Date.parse(nowIso)) ?? 'at an unknown time';
  return `offline, last known ${age}: ${reason} (actions disabled)`;
}

/** The rows with the outcome of a write, when there is one, above them. */
function underStatus(status: string | null, shown: readonly string[]): readonly string[] {
  return status === null ? shown : [printable(status), ...shown];
}

/** What the shell says about a write that failed. */
function writeFailureLine({ reason, outcomeUnknown }: TuiApiFailure): string {
  return outcomeUnknown === true
    ? `outcome unknown: ${reason}; check the list before you try again`
    : `refused: ${reason}`;
}

type ParsedArgs =
  | { readonly ok: true; readonly threadId: string | null; readonly runId: string | null }
  | { readonly ok: false; readonly message: string };

function parseTuiArgs(argv: readonly string[]): ParsedArgs {
  let threadId: string | null = null;
  let runId: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    let name: '--thread-id' | '--run-id';
    let value: string | undefined;
    if (arg === '--thread-id' || arg.startsWith('--thread-id=')) {
      name = '--thread-id';
      value = arg === '--thread-id' ? argv[i + 1] : arg.slice('--thread-id='.length);
      if (arg === '--thread-id') {
        i += 1;
      }
    } else if (arg === '--run-id' || arg.startsWith('--run-id=')) {
      name = '--run-id';
      value = arg === '--run-id' ? argv[i + 1] : arg.slice('--run-id='.length);
      if (arg === '--run-id') {
        i += 1;
      }
    } else {
      return { ok: false, message: `unknown tui option: ${arg}` };
    }
    if (value === undefined || value.trim().length === 0 || value.startsWith('--')) {
      return { ok: false, message: `${name} needs a value` };
    }
    const trimmed = value.trim();
    if (name === '--thread-id') {
      threadId = trimmed;
    } else {
      runId = trimmed;
    }
  }
  return { ok: true, threadId, runId };
}

function nonEmpty(value: string | undefined): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export async function tuiCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options?: TuiCommandOptions,
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    io.stdout(`${TUI_HELP}\n`);
    return 0;
  }
  const parsed = parseTuiArgs(argv);
  if (!parsed.ok) {
    io.stderr(`${parsed.message}\n${TUI_HELP}\n`);
    return 2;
  }
  const interactive =
    options?.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  if (!interactive) {
    io.stderr('tui needs an interactive terminal\n');
    return 1;
  }

  const nowIso = options?.nowIso ?? (() => new Date().toISOString());
  const renderTree = options?.render ?? render;
  const apiUrl = nonEmpty(options?.apiUrl ?? process.env.FLEET_API_URL);
  const threadId = parsed.threadId ?? nonEmpty(options?.threadId);
  const runId = parsed.runId ?? nonEmpty(options?.runId);
  const sessionSecret = nonEmpty(options?.sessionSecret);
  let token = nonEmpty(options?.token);
  const watchPort = runtime.conductor?.watchLaneRun;
  const dataSource = createTuiDataSource(
    (readIso) => runtime.conductor.listLaneRuns.listLaneRuns({ nowIso: readIso }),
    (readIso) => runtime.execution.readOwnerTodo.readOwnerTodo({ nowIso: readIso }),
    watchPort === undefined ? undefined : (request) => watchPort.watchLaneRun(request),
  );
  const watchRun: TuiWatchRun = options?.watchRun ?? dataSource.watchRun;
  const screens: readonly TuiScreen[] = [
    { id: 'runs', title: 'Runs', rows: [] },
    { id: 'questions', title: 'Questions', rows: [] },
    { id: 'permissions', title: 'Permissions', rows: [] },
    { id: 'todo', title: 'To-do', rows: [] },
    { id: 'watch', title: 'Watch', rows: [] },
  ];

  let currentId = 'runs';
  let rows: readonly string[] = [];
  let readAtIso = nowIso();
  let inputState: TuiInputState | null = null;
  const watchLines: string[] = [];
  let watchCursor: number | undefined;
  let busy = false;
  let stale = false;
  let closed = false;
  // Every read, screen change and quit takes a number; only the latest read is applied.
  let latestRead = 0;
  let writeStatus: string | null = null;
  const lastKnown = new Map<string, LastKnown>();
  const timers = options?.retryTimers ?? DEFAULT_RETRY_TIMERS;
  const retries = createRetrySchedule(timers.setTimer, timers.clearTimer);
  let rendered: TuiRendered | null = null;
  let exchangeRefused = false;
  // Reads that overlap wait for the same exchange.
  let exchanging: Promise<TuiApiFailure | null> | null = null;

  const requestOptions = {
    ...(options?.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  };

  /** One exchange; the failure when it may be tried again, otherwise `null`. */
  async function exchange(url: string, secret: string): Promise<TuiApiFailure | null> {
    const exchanged = await exchangeSessionToken(url, secret, EXCHANGE_SCOPES, requestOptions);
    if (exchanged.ok) {
      token = exchanged.token;
      return null;
    }
    if (RETRYABLE_EXCHANGE_REASONS.includes(exchanged.reason)) {
      return exchanged;
    }
    exchangeRefused = true;
    return null;
  }

  /** The API client, or why there is no token for it yet. */
  async function client(): Promise<TuiApiClient | TuiApiFailure> {
    if (token === null && sessionSecret !== null && apiUrl !== null && !exchangeRefused) {
      exchanging ??= exchange(apiUrl, sessionSecret).finally(() => {
        exchanging = null;
      });
      const failure = await exchanging;
      if (failure !== null) {
        return failure;
      }
    }
    return createTuiApiClient({
      baseUrl: apiUrl ?? '',
      ...(token === null ? {} : { token }),
      ...requestOptions,
    });
  }

  async function readScreen(screenId: string, readIso: string): Promise<ScreenRead> {
    if (screenId === 'runs') {
      const runs = await dataSource.listRuns(readIso);
      // The runs listing words its own failure, so that line is also the reason.
      return runs.ok ? { kind: 'rows', rows: runs.rows } : { kind: 'failed', reason: runs.rows.join(' '), line: runs.rows.join(' ') };
    }
    if (screenId === 'todo') {
      const todo = await dataSource.listTodo(readIso);
      return todo.ok
        ? { kind: 'rows', rows: todo.rows }
        : { kind: 'failed', reason: todo.rows.join(' '), line: todo.rows.join(' ') };
    }
    if (apiUrl === null) {
      return { kind: 'notice', rows: NOT_CONFIGURED_ROWS };
    }
    if (screenId !== 'questions' && threadId === null) {
      return { kind: 'notice', rows: ['thread id not set (pass --thread-id <id>)'] };
    }
    const api = await client();
    if ('ok' in api) {
      return { kind: 'failed', reason: api.reason, line: `${screenId} not read: ${api.reason}` };
    }
    if (screenId === 'questions') {
      const result = await api.listOpenQuestions();
      return result.ok
        ? { kind: 'list', screen: 'questions', items: { questions: result.questions }, truncated: result.truncated }
        : { kind: 'failed', reason: result.reason, line: `questions not read: ${result.reason}` };
    }
    const result = await api.listPendingPermissions(threadId ?? '');
    return result.ok
      ? { kind: 'list', screen: 'permissions', items: { permissions: result.requests }, truncated: result.truncated }
      : { kind: 'failed', reason: result.reason, line: `permissions not read: ${result.reason}` };
  }

  /** One incremental read of the Watch screen; never writes, throws or sends input. */
  async function readWatch(): Promise<TuiWatchResult> {
    if (runId === null) {
      return { ok: false, reason: 'run-id-not-set' };
    }
    try {
      if (apiUrl !== null) {
        // Watch never exchanges a session secret: even authentication is a POST,
        // and this screen must send no POST at all.
        const api = createTuiApiClient({
          baseUrl: apiUrl,
          ...(token === null ? {} : { token }),
          ...requestOptions,
        });
        return await api.watchRun(runId, watchCursor);
      }
      return await watchRun(runId, watchCursor);
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  }

  /** Applies one Watch read to the bounded display buffer and its status row. */
  function applyWatch(result: TuiWatchResult, status: string | null): void {
    if (runId === null) {
      rows = underStatus(status, ['run id not set (pass --run-id <id>)']);
      retries.cancel();
      retries.opened();
      return;
    }
    if (!result.ok) {
      if (result.reason === 'cursor-expired') {
        watchCursor = result.earliestCursor;
        rows = underStatus(status, [
          ...watchLines,
          `[cursor expired, re-sync from ${result.earliestCursor ?? 'start'} on next reload]`,
        ]);
      } else {
        rows = underStatus(status, [...watchLines, `watch unavailable: ${printable(result.reason)}`]);
      }
      retries.failed(retry);
      return;
    }
    for (const line of result.lines) {
      watchLines.push(printable(line));
    }
    if (watchLines.length > WATCH_BUFFER_LIMITS.maxLines) {
      watchLines.splice(0, watchLines.length - WATCH_BUFFER_LIMITS.maxLines);
    }
    watchCursor = result.nextCursor;
    const statusRow = result.eof
      ? '[eof]'
      : watchLines.length === 0
        ? '[no output yet]'
        : `[cursor ${result.nextCursor}]`;
    rows = underStatus(status, [...watchLines, statusRow]);
    retries.cancel();
    retries.opened();
  }

  function showFailure(screenId: string, reason: string, line: string, status: string | null): void {
    const kept = lastKnown.get(screenId);
    const shown = kept === undefined ? [line] : [offlineLine(kept, reason, nowIso()), ...kept.lines];
    rows = underStatus(status, shown);
    stale = kept !== undefined;
    retries.failed(retry);
  }

  function applyRead(screenId: string, read: ScreenRead, readIso: string, status: string | null): void {
    readAtIso = readIso;
    stale = false;
    if (read.kind === 'failed') {
      showFailure(screenId, read.reason, read.line, status);
      return;
    }
    retries.cancel();
    retries.opened();
    if (read.kind === 'list') {
      inputState = initialInputState(read.screen, read.items, status ?? (read.truncated ? 'list truncated' : null));
      lastKnown.set(screenId, { lines: keptListLines(read.screen, read.items), readAtIso: readIso });
      return;
    }
    rows = underStatus(status, read.rows);
    if (read.kind === 'rows') {
      lastKnown.set(screenId, { lines: read.rows, readAtIso: readIso });
    }
  }

  /** Reads the current screen; false when the result was overtaken and dropped. */
  async function loadScreen(): Promise<boolean> {
    latestRead += 1;
    const readNumber = latestRead;
    const screenId = currentId;
    const readIso = nowIso();
    // Watch stays strictly read-only: no input state, no key capture.
    inputState = null;
    const outcome:
      | { readonly kind: 'watch'; readonly result: TuiWatchResult }
      | { readonly kind: 'screen'; readonly read: ScreenRead } =
      screenId === 'watch'
        ? { kind: 'watch', result: await readWatch() }
        : { kind: 'screen', read: await readScreen(screenId, readIso) };
    if (closed || readNumber !== latestRead) {
      return false;
    }
    const status = writeStatus;
    writeStatus = null;
    if (outcome.kind === 'watch') {
      readAtIso = readIso;
      stale = false;
      applyWatch(outcome.result, status);
    } else {
      applyRead(screenId, outcome.read, readIso, status);
    }
    return true;
  }

  async function reloadAndDraw(): Promise<void> {
    try {
      if (await loadScreen()) {
        draw();
      }
    } catch {
      // A failed read shows the not-read rows; it never exits the shell.
    }
  }

  function retry(): void {
    // While a write runs, the read that ends it decides what comes next.
    if (!closed && !busy) {
      void reloadAndDraw();
    }
  }

  function close(): void {
    closed = true;
    latestRead += 1;
    retries.cancel();
  }

  function draw(): void {
    const screen = screens.find((entry) => entry.id === currentId);
    if (closed || screen === undefined || rendered === null) {
      return;
    }
    const state = inputState;
    rendered.rerender(
      createElement(TuiApp, {
        title: screen.title,
        rows,
        readAtIso,
        onAction: (action) => {
          void handleAction(action);
        },
        ...(stale ? { stale } : {}),
        ...(state === null || currentId === 'watch'
          ? {}
          : {
              inputLines: renderInputLines(state),
              capturing: capturesKeys(state),
              onRawInput: (key: TuiKey) => {
                void handleKey(key);
              },
            }),
      }),
    );
  }

  async function submit(effect: TuiInputEffect): Promise<string> {
    const api = await client();
    if ('ok' in api) {
      return `refused: ${api.reason}`;
    }
    if (effect.kind === 'answer') {
      const result = await api.answerQuestion(effect.input);
      if (!result.ok) {
        return writeFailureLine(result);
      }
      return result.replayed ? 'answer was already recorded' : 'answer recorded';
    }
    if (threadId === null) {
      return 'refused: thread id not set';
    }
    const result = await api.givePermissionVerdict(threadId, effect.requestId, effect.decision);
    if (!result.ok) {
      return writeFailureLine(result);
    }
    return result.conflict ? `a different verdict was recorded first: ${result.decision}` : `verdict recorded: ${result.decision}`;
  }

  async function handleKey(key: TuiKey): Promise<void> {
    if (busy || inputState === null) {
      return;
    }
    try {
      const stepped = reduceInput(inputState, key);
      inputState = stepped.state;
      draw();
      if (stepped.effect !== null) {
        busy = true;
        let applied = false;
        try {
          writeStatus = await submit(stepped.effect);
          applied = await loadScreen();
        } finally {
          busy = false;
        }
        if (applied) {
          draw();
        }
      }
    } catch {
      // A failed write shows nothing as sent; it never exits the shell.
    }
  }

  async function handleAction(action: TuiAction): Promise<void> {
    if (action === 'quit') {
      close();
      rendered?.unmount();
      return;
    }
    if (action === 'next' || action === 'prev') {
      latestRead += 1;
      retries.cancel();
      currentId = nextScreenId(screens, currentId, action);
    }
    if (action !== 'none') {
      await reloadAndDraw();
    }
  }

  await loadScreen();
  rendered = renderTree(
    createElement(TuiApp, {
      title: 'Runs',
      rows,
      readAtIso,
      onAction: (action) => {
        void handleAction(action);
      },
    }),
  );

  try {
    await rendered.waitUntilExit();
  } finally {
    close();
  }
  return 0;
}
