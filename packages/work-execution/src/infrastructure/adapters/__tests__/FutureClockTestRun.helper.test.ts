import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { CommandExecutorPort, CommandRunOptions, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { buildClockShiftPreloadSource, FUTURE_CLOCK_OFFSETS, MAX_FUTURE_CLOCK_TEST_FILES, planFutureClockTestGroups, runFutureClockTests } from '../FutureClockTestRun.helper.js';

const BASE_COMMIT = 'a1b2c3d4e5a1b2c3d4e5a1b2c3d4e5a1b2c3d4e5';
const HEAD_COMMIT = 'b2c3d4e5f6b2c3d4e5f6b2c3d4e5f6b2c3d4e5f6';
const WORKTREE = '/tmp/fleet-future-clock-worktree';
const TEST_FILE = 'packages/sample/src/clock.test.ts';
const SUITE_NAME = `${WORKTREE}/${TEST_FILE}`;
const EXPLICIT_TIMESTAMP = 1_767_225_600_000;
const REPOSITORY_NODE_MODULES = fileURLToPath(new URL('../../../../../../node_modules', import.meta.url));
const WORKTREE_CLEAN: CommandRunResult = { exitCode: 0, signal: null, stdout: `# branch.oid ${HEAD_COMMIT}\0# branch.head main\0`, stderr: '' };
const WORKTREE_DIRTY: CommandRunResult = {
  exitCode: 0, signal: null, stdout: `# branch.oid ${HEAD_COMMIT}\0# branch.head main\0? packages/sample/src/extra.test.ts\0`, stderr: '',
};
class ScriptedExecutor implements CommandExecutorPort {
  public readonly calls: { readonly argv: readonly string[]; readonly options?: CommandRunOptions }[] = [];
  private resultCalls = 0;
  private statusCalls = 0;
  public constructor(
    private readonly results: readonly CommandRunResult[],
    private readonly statusResults: readonly CommandRunResult[] = [WORKTREE_CLEAN],
  ) {}
  public async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.calls.push({ argv, options });
    if (argv[0] !== 'git' || argv[4] !== 'status') {
      const result = this.results[this.resultCalls];
      this.resultCalls += 1;
      if (result === undefined) throw new Error('the scripted executor has no result left');
      return result;
    }
    const status = this.statusResults[Math.min(this.statusCalls, this.statusResults.length - 1)] ?? WORKTREE_CLEAN;
    this.statusCalls += 1;
    return status;
  }
}
const changedNames = (paths: readonly string[]): CommandRunResult => ({ exitCode: 0, signal: null, stdout: `${paths.join('\0')}\0`, stderr: '' });
const reportOf = (testResults: unknown, exitCode = 1): CommandRunResult => ({
  exitCode, signal: null, stdout: JSON.stringify({ numTotalTests: 1, testResults }), stderr: '',
});
const suiteOf = (status: string, assertions: unknown): unknown => ({
  name: SUITE_NAME, status, message: '', startTime: 0, endTime: 1, assertionResults: assertions,
});
const assertionOf = (title: unknown, status: string): unknown => ({
  ancestorTitles: [], fullName: 'clock', title, status, duration: 1, failureMessages: [], meta: {}, tags: [],
});
describe('runFutureClockTests', () => {
  it('groups eligible changed workspace test files, skips self-skipping e2e tests, and enforces the 40-file cap', () => {
    const plan = planFutureClockTestGroups([
      'packages/sample/src/one.test.ts', 'packages/sample/src/two.spec.tsx', 'packages/sample/src/one.test.ts',
      'apps/web/src/three.test.tsx', 'apps/cli/src/__tests__/e2e/self-skipping.test.ts',
      'packages/sample/src/not-a-test.ts', 'tests/outside.test.sh', 'scripts/run.ts', 'README.md',
    ]);
    expect(plan.groups).toEqual([
      { workspace: 'packages/sample', files: ['packages/sample/src/one.test.ts', 'packages/sample/src/two.spec.tsx'] },
      { workspace: 'apps/web', files: ['apps/web/src/three.test.tsx'] },
    ]);
    expect(plan.eligibleCount).toBe(3);
    expect(plan.overCap).toBe(false);
    const files = (count: number): string[] => Array.from({ length: count }, (_, i) => `packages/sample/src/file-${i}.test.ts`);
    expect(planFutureClockTestGroups(files(MAX_FUTURE_CLOCK_TEST_FILES))).toMatchObject({
      eligibleCount: MAX_FUTURE_CLOCK_TEST_FILES, overCap: false,
    });
    expect(planFutureClockTestGroups(files(MAX_FUTURE_CLOCK_TEST_FILES + 1)).overCap).toBe(true);
  });
  it('returns disabled without calling the executor when enabled is omitted or false', async () => {
    const executor = new ScriptedExecutor([]);
    const options = { executor, worktreePath: WORKTREE, baseCommit: BASE_COMMIT, headCommit: HEAD_COMMIT } as const;
    expect(await runFutureClockTests(options)).toEqual({ state: 'disabled' });
    expect(await runFutureClockTests({ ...options, enabled: false })).toEqual({ state: 'disabled' });
    expect(executor.calls).toEqual([]);
  });
  it('returns not-judged on invalid options before calling the executor', async () => {
    const invalidOptions = [
      { worktreePath: 'relative/worktree' }, { worktreePath: '' }, { worktreePath: `${WORKTREE}\r` }, { worktreePath: `${WORKTREE}\n` },
      { baseCommit: 'HEAD' }, { baseCommit: 'A1B2C3D4E5A1B2C3D4E5A1B2C3D4E5A1B2C3D4E5' }, { headCommit: 'short' },
      { commandTimeoutMs: 0 }, { commandTimeoutMs: 600_001 }, { commandTimeoutMs: 1.5 },
      { commandTimeoutMs: Number.NaN }, { commandTimeoutMs: Number.POSITIVE_INFINITY },
    ];
    for (const patch of invalidOptions) {
      const executor = new ScriptedExecutor([]);
      const answer = await runFutureClockTests({
        executor, worktreePath: WORKTREE, baseCommit: BASE_COMMIT, headCommit: HEAD_COMMIT, enabled: true, ...patch,
      });
      expect(answer, JSON.stringify(patch)).toEqual({ state: 'not-judged', reason: 'invalid-options' });
      expect(executor.calls, JSON.stringify(patch)).toEqual([]);
    }
  });
  it('throws a named error for offsets that are not positive integers', () => {
    for (const offset of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => buildClockShiftPreloadSource(offset), String(offset)).toThrow(RangeError);
    }
  });
  it('shifts Date.now and zero-arg new Date in a real node process while keeping explicit timestamps and instanceof Date', { timeout: 30_000 }, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'future-clock-preload-'));
    const probe = [
      'const out = { now: Date.now(), zero: new Date().getTime(),',
      "  explicit: new Date('2026-01-01T00:00:00.000Z').getTime(), instance: new Date() instanceof Date,",
      "  parse: Date.parse('2026-01-01T00:00:00.000Z'), utc: Date.UTC(2026, 0, 1), called: Date(), calledWithArgument: Date(0),",
      '  reached: new Date().constructor.now(), subclass: (() => { class Day extends Date { label() { return "day"; } }',
      '    const day = new Day(); return day instanceof Day && day.label() === "day" ? day.getTime() : 0; })() };',
      'process.stdout.write(JSON.stringify(out));',
    ].join('');
    try {
      for (const offset of FUTURE_CLOCK_OFFSETS) {
        const preload = join(directory, `${offset.label}.mjs`);
        writeFileSync(preload, buildClockShiftPreloadSource(offset.offsetMs));
        const before = Date.now();
        const stdout = execFileSync('node', ['--import', preload, '-e', probe], { encoding: 'utf8', timeout: 20_000 });
        const after = Date.now();
        const measured = JSON.parse(stdout) as Record<string, number | boolean | string> & { called: string; calledWithArgument: string };
        for (const key of ['now', 'zero', 'reached', 'subclass'] as const) {
          expect(measured[key], `${offset.label} ${key}`).toBeGreaterThanOrEqual(before + offset.offsetMs);
          expect(measured[key], `${offset.label} ${key}`).toBeLessThanOrEqual(after + offset.offsetMs);
        }
        expect(measured.explicit).toBe(EXPLICIT_TIMESTAMP);
        expect(measured.instance).toBe(true);
        expect(measured.parse).toBe(EXPLICIT_TIMESTAMP);
        expect(measured.utc).toBe(EXPLICIT_TIMESTAMP);
        for (const text of [measured.called, measured.calledWithArgument]) {
          expect(Date.parse(text)).toBeGreaterThanOrEqual(before + offset.offsetMs - 60_000);
          expect(Date.parse(text)).toBeLessThanOrEqual(after + offset.offsetMs);
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('reports failed offset and test title when a changed test fails under a shifted clock', async () => {
    const executor = new ScriptedExecutor([changedNames([TEST_FILE]), reportOf([suiteOf('failed', [assertionOf('depends on the calendar', 'failed')])])]);
    const answer = await runFutureClockTests({
      executor, worktreePath: WORKTREE, baseCommit: BASE_COMMIT, headCommit: HEAD_COMMIT, enabled: true, commandTimeoutMs: 30_000,
    });
    expect(answer).toEqual({ state: 'failed', offsetLabel: 'plus-1-day', failedFiles: [TEST_FILE], failedTitles: ['depends on the calendar'] });
    const runCall = executor.calls[2];
    expect(runCall?.argv.slice(0, 5)).toEqual(['sh', '-c', expect.any(String), 'fleet-future-clock', WORKTREE]);
    expect(runCall?.argv.slice(5)).toEqual(['packages/sample', expect.any(String), '30', './src/clock.test.ts']);
    expect(runCall?.argv[2]).toContain('NODE_OPTIONS="--import $tmp/clock-shift.mjs"');
    expect(runCall?.argv[2]).toContain('head -c 4194305 < "$tmp/report.json"');
    expect(runCall?.argv[2]).not.toContain('tr -d');
    expect(runCall?.options?.timeoutMs).toBe(45_000);
    expect(runCall?.options?.maxBufferBytes).toBeGreaterThan(0);
  });
  it('answers nothing-to-run when no changed file is an eligible workspace test file', async () => {
    const executor = new ScriptedExecutor([changedNames(['packages/sample/src/plain.ts', 'tests/outside.test.sh'])]);
    const answer = await runFutureClockTests({
      executor, worktreePath: WORKTREE, baseCommit: BASE_COMMIT, headCommit: HEAD_COMMIT, enabled: true,
    });
    expect(answer).toEqual({ state: 'nothing-to-run' });
    expect(executor.calls).toHaveLength(1);
  });
  it('returns not-judged on malformed git output and unreadable or array-like vitest reports', async () => {
    const report = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
    const diff = changedNames([TEST_FILE]);
    const cases: readonly { name: string; results: readonly CommandRunResult[]; reason: string }[] = [
      { name: 'git output without the trailing separator', results: [report(TEST_FILE)], reason: 'malformed-changed-files' },
      { name: 'git output with an absolute path', results: [changedNames(['/etc/passwd'])], reason: 'malformed-changed-files' },
      { name: 'git output with a parent-directory segment', results: [changedNames(['packages/../evil.test.ts'])], reason: 'malformed-changed-files' },
      { name: 'git output with an empty path', results: [changedNames(['', TEST_FILE])], reason: 'malformed-changed-files' },
      { name: 'git output over the byte bound', results: [report(`${TEST_FILE}\0`.repeat(41_000))], reason: 'malformed-changed-files' },
      { name: 'more eligible files than the cap', results: [changedNames(Array.from({ length: MAX_FUTURE_CLOCK_TEST_FILES + 1 }, (_, i) => `packages/sample/src/file-${i}.test.ts`))], reason: 'too-many-test-files' },
      { name: 'git itself failed', results: [{ exitCode: 128, signal: null, stdout: '', stderr: 'bad object' }], reason: 'git-failed' },
      { name: 'report that is not json', results: [diff, report('not json')], reason: 'unreadable-report' },
      { name: 'report with a null root', results: [diff, reportOf(null)], reason: 'unreadable-report' },
      { name: 'report without testResults', results: [diff, reportOf(undefined)], reason: 'unreadable-report' },
      { name: 'report with an array-like testResults', results: [diff, report(JSON.stringify({ testResults: { length: 1, '0': {} } }))], reason: 'unreadable-report' },
      { name: 'report with an array-like assertionResults', results: [diff, report(JSON.stringify({ testResults: [suiteOf('passed', { length: 1, '0': {} })] }))], reason: 'unreadable-report' },
      { name: 'report with a non-string assertion title', results: [diff, reportOf([suiteOf('passed', [assertionOf(5, 'passed')])], 0)], reason: 'unreadable-report' },
      { name: 'empty report of a passing run', results: [diff, report('')], reason: 'unreadable-report' },
      { name: 'report over the byte bound', results: [diff, report(`${reportOf([suiteOf('passed', [assertionOf('ok', 'passed')])], 0).stdout}${' '.repeat(4 * 1024 * 1024)}`)], reason: 'unreadable-report' },
      { name: 'report with an unknown assertion status and a passing test', results: [diff, reportOf([suiteOf('passed', [assertionOf('ok', 'passed'), assertionOf('weird', 'exploded')])], 0)], reason: 'unreadable-report' },
      { name: 'report with an unknown suite status and a passing test', results: [diff, reportOf([suiteOf('exploded', [assertionOf('ok', 'passed')])], 0)], reason: 'unreadable-report' },
      { name: 'failed suite whose name matches no planned file', results: [diff, reportOf([{ name: '/elsewhere/other.test.ts', status: 'failed', assertionResults: [] }])], reason: 'unreadable-report' },
      { name: 'vitest exited 124', results: [diff, { exitCode: 124, signal: null, stdout: '', stderr: '' }], reason: 'timeout' },
      { name: 'vitest exited 137', results: [diff, { exitCode: 137, signal: null, stdout: '', stderr: '' }], reason: 'timeout' },
      { name: 'executor reports its own timeout', results: [diff, { exitCode: null, signal: null, stdout: '', stderr: '', error: 'timed out', errorCode: 'timeout' }], reason: 'timeout' },
    ];
    for (const testCase of cases) {
      const executor = new ScriptedExecutor(testCase.results);
      const answer = await runFutureClockTests({
        executor, worktreePath: WORKTREE, baseCommit: BASE_COMMIT, headCommit: HEAD_COMMIT, enabled: true, commandTimeoutMs: 5_000,
      });
      expect(answer, testCase.name).toEqual({ state: 'not-judged', reason: testCase.reason });
    }
    const thrown: CommandExecutorPort = { async run(): Promise<CommandRunResult> { throw new Error('the host is unreachable'); } };
    const answer = await runFutureClockTests({
      executor: thrown, worktreePath: WORKTREE, baseCommit: BASE_COMMIT, headCommit: HEAD_COMMIT, enabled: true,
    });
    expect(answer).toEqual({ state: 'not-judged', reason: 'host-unanswered' });
  });
  it('never answers passed when a changed file is missing from the report or has only skipped tests', async () => {
    const other = 'packages/sample/src/other.test.ts';
    const suite = (path: string, status: string): unknown => ({ name: `${WORKTREE}/${path}`, status: 'passed', assertionResults: [assertionOf('t', status)] });
    const answerFor = async (suites: readonly unknown[]): Promise<unknown> => runFutureClockTests({
      executor: new ScriptedExecutor([changedNames([TEST_FILE, other]), reportOf(suites, 0), reportOf(suites, 0)]),
      worktreePath: WORKTREE, baseCommit: BASE_COMMIT, headCommit: HEAD_COMMIT, enabled: true,
    });
    const notRun = { state: 'not-judged', reason: 'test-file-not-run' };
    expect(await answerFor([])).toEqual(notRun);
    expect(await answerFor([suite(TEST_FILE, 'passed')])).toEqual(notRun);
    expect(await answerFor([suite(TEST_FILE, 'passed'), suite(other, 'skipped')])).toEqual(notRun);
    expect(await answerFor([suite(TEST_FILE, 'passed'), suite('packages/sample/src/unrelated.test.ts', 'passed')])).toEqual(notRun);
    expect(await answerFor([suite(TEST_FILE, 'passed'), suite(other, 'passed')])).toMatchObject({ state: 'passed', filesChecked: 2 });
  });
  it('returns not-judged when the worktree is dirty before a run or moves during it', async () => {
    const passing = reportOf([suiteOf('passed', [assertionOf('ok', 'passed')])], 0);
    const options = { worktreePath: WORKTREE, baseCommit: BASE_COMMIT, headCommit: HEAD_COMMIT, enabled: true };
    const before = new ScriptedExecutor([changedNames([TEST_FILE]), passing, passing], [WORKTREE_DIRTY]);
    expect(await runFutureClockTests({ executor: before, ...options })).toEqual({ state: 'not-judged', reason: 'worktree-changed' });
    expect(before.calls.map((call) => call.argv[call.argv[0] === 'git' ? 4 : 3])).toEqual(['diff', 'status']);
    const moved = new ScriptedExecutor([changedNames([TEST_FILE]), passing, passing], [WORKTREE_CLEAN, WORKTREE_DIRTY]);
    expect(await runFutureClockTests({ executor: moved, ...options })).toEqual({ state: 'not-judged', reason: 'worktree-changed' });
    expect(moved.calls.map((call) => call.argv[call.argv[0] === 'git' ? 4 : 3])).toEqual(['diff', 'status', 'fleet-future-clock', 'status']);
    const otherCommit = { ...WORKTREE_CLEAN, stdout: `# branch.oid ${BASE_COMMIT}\0# branch.head main\0` };
    const committed = new ScriptedExecutor([changedNames([TEST_FILE]), passing, passing], [WORKTREE_CLEAN, otherCommit]);
    expect(await runFutureClockTests({ executor: committed, ...options })).toEqual({ state: 'not-judged', reason: 'worktree-changed' });
  });
  it('fails a date-bound test and passes a date-free one in a real vitest run with the shifted clock', { timeout: 60_000 }, async () => {
    const fixture = mkdtempSync(join(tmpdir(), 'future-clock-fixture-'));
    const git = (...args: readonly string[]): string => execFileSync('git', args, { cwd: fixture, encoding: 'utf8' }).trim();
    try {
      mkdirSync(join(fixture, 'packages/sample/src'), { recursive: true });
      writeFileSync(join(fixture, 'packages/sample/package.json'), '{"name":"sample-fixture","private":true}\n');
      writeFileSync(join(fixture, '.gitignore'), 'node_modules\n');
      for (const args of [['init'], ['config', 'user.email', 'fixture@example.invalid'], ['config', 'user.name', 'fixture'], ['add', '-A'], ['commit', '-m', 'first']]) git(...args);
      const created = Date.now();
      writeFileSync(join(fixture, TEST_FILE), [
        "import { expect, test } from 'vitest';", `const created = ${created};`,
        "test('stays within half a day of the recorded creation time', () => {",
        '  expect(Date.now() - created).toBeLessThan(12 * 60 * 60 * 1000);',
        '});', "test('adds one and one', () => { expect(1 + 1).toBe(2); });",
      ].join('\n'));
      git('add', '-A');
      git('commit', '-m', 'second');
      const base = git('rev-parse', 'HEAD^');
      const head = git('rev-parse', 'HEAD');
      symlinkSync(REPOSITORY_NODE_MODULES, join(fixture, 'node_modules'));
      const failed = await runFutureClockTests({
        executor: new LocalExecutor(), worktreePath: fixture, baseCommit: base, headCommit: head, enabled: true, commandTimeoutMs: 30_000,
      });
      expect(failed).toEqual({
        state: 'failed', offsetLabel: 'plus-1-day', failedFiles: [TEST_FILE],
        failedTitles: ['stays within half a day of the recorded creation time'],
      });
      writeFileSync(join(fixture, 'packages/sample/src/plain.test.ts'), [
        "import { expect, test } from 'vitest';", "test('multiplies two and three', () => { expect(2 * 3).toBe(6); });",
      ].join('\n'));
      git('add', '-A');
      git('commit', '-m', 'third');
      const passed = await runFutureClockTests({
        executor: new LocalExecutor(), worktreePath: fixture, baseCommit: head, headCommit: git('rev-parse', 'HEAD'), enabled: true, commandTimeoutMs: 30_000,
      });
      expect(passed).toEqual({ state: 'passed', offsetsRun: ['plus-1-day', 'plus-1-month'], filesChecked: 1 });
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  });
});
