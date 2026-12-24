import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { exitCodeForResult } from './index.js';
import { KNOWN_NON_ZERO_OUTCOMES, SUCCESS_OUTCOMES } from './commands/payload.js';

const here = dirname(fileURLToPath(import.meta.url));
const cliDist = resolve(here, '..', 'dist', 'index.js');
const packagesDir = resolve(here, '..', '..', '..', 'packages');

describe('exitCodeForResult allow-list', () => {
  it('returns 1 for runner-unavailable, not-started, and unrecognised outcomes', () => {
    expect(exitCodeForResult({ outcome: 'runner-unavailable', reason: 'x' }, 'attempt', 'dispatch')).toBe(1);
    expect(exitCodeForResult({ outcome: 'not-started' }, 'evidence', 'request-verification')).toBe(1);
    expect(exitCodeForResult({ outcome: 'unknown-new-value' }, 'attempt', 'dispatch')).toBe(1);
    expect(exitCodeForResult({ outcome: 'unknown-new-value' })).toBe(1);
    for (const outcome of KNOWN_NON_ZERO_OUTCOMES) {
      expect(exitCodeForResult({ outcome }, 'attempt', 'dispatch')).toBe(1);
    }
  });

  it('returns 1 when outcome is missing or non-string', () => {
    for (const result of [{}, null, undefined, 'text', 7, [], { outcome: 123 }, { outcome: null }, { outcome: {} }]) {
      expect(exitCodeForResult(result, 'attempt', 'dispatch')).toBe(1);
      expect(exitCodeForResult(result)).toBe(1);
    }
  });

  it('returns 0 for every success outcome', () => {
    for (const outcome of SUCCESS_OUTCOMES) {
      expect(exitCodeForResult({ outcome }, 'attempt', 'dispatch')).toBe(0);
    }
  });

  it('keeps the success and non-zero sets disjoint', () => {
    for (const outcome of KNOWN_NON_ZERO_OUTCOMES) {
      expect(SUCCESS_OUTCOMES.has(outcome)).toBe(false);
    }
  });

  it('completes the four outcome-less read commands only for a plain object', () => {
    for (const [group, subcommand] of [
      ['coordination', 'attention-items'],
      ['coordination', 'outstanding'],
      ['questions', 'list'],
      ['merge', 'list'],
    ]) {
      expect(exitCodeForResult({ items: [] }, group, subcommand)).toBe(0);
      expect(exitCodeForResult([], group, subcommand)).toBe(1);
      expect(exitCodeForResult(null, group, subcommand)).toBe(1);
      expect(exitCodeForResult({ items: [] }, group, 'other')).toBe(1);
    }
    expect(exitCodeForResult({ items: [] }, 'attempt', 'list')).toBe(1);
  });

  it('returns 1 for a question list whose page was refused, and 0 for a served page', () => {
    for (const reason of ['invalid-limit', 'invalid-cursor', 'unknown-cursor']) {
      const refused = { questions: [], page: { outcome: 'refused', reason } };
      expect(exitCodeForResult(refused, 'questions', 'list'), reason).toBe(1);
    }
    const served = { questions: [], page: { outcome: 'page', nextBefore: null } };
    expect(exitCodeForResult(served, 'questions', 'list')).toBe(0);
    expect(exitCodeForResult({ questions: [] }, 'questions', 'list')).toBe(0);
  });

  it('keeps the special-cased subcommands', () => {
    expect(exitCodeForResult({ outcome: 'answered' }, 'questions', 'wait')).toBe(0);
    expect(exitCodeForResult({ outcome: 'expired' }, 'questions', 'wait')).toBe(1);
    expect(exitCodeForResult({ outcome: 'journalled' }, 'merge', 'decide')).toBe(0);
    expect(exitCodeForResult({ outcome: 'created' }, 'merge', 'decide')).toBe(1);
    expect(exitCodeForResult({ outcome: 'appended', row: {} }, 'scorecard', 'append')).toBe(0);
    expect(exitCodeForResult({ outcome: 'registered' }, 'scorecard', 'append')).toBe(1);
  });
});

// Outcomes that appear in a walked result type but that no generic command
// returns; each names the method that owns it.
const UNREACHABLE_FROM_GENERIC = new Set<string>([
  'suggested', // work-order register: a suggestion shape the generic handler does not return
  'previewed', // PrepareBriefPackagePort.previewBriefPackage: not exposed by the brief group
  'receipts-passed', // AssessHeadAcceptancePort.assessHeadReceipts: not exposed by the evidence group
  'pinned', // PreviewSeatSelectionPort: `attempt next-seat` answers it as `selected`
  'exhausted', // PreviewSeatSelectionPort: `attempt next-seat` answers it as `refused`
]);

const HANDLER_SOURCES = [
  'commands/decisions.ts',
  'commands/work-order.ts',
  'commands/brief.ts',
  'commands/capacity.ts',
  'commands/attempt.ts',
  'commands/forge.ts',
  'commands/forge-threads.ts',
  'commands/evidence.ts',
  'commands/knowledge.ts',
  'commands/coordination.ts',
  'commands/questions.ts',
  'commands/owner-items.ts',
  'merge.ts',
  'relaunch.ts',
  'release.ts',
  'commands/cutover.ts',
];

// Result types read outside the in-ports: the merge queue decisions, the usage
// read port and the explain-attempt result.
const EXTRA_SOURCES = [
  'work-execution/src/domain/merge-queue-operations.ts',
  'work-execution/src/application/ports/out/UsagePort.out-port.ts',
  'work-execution/src/application/use-cases/InspectAttemptUseCase.use-case.ts',
];

function findFiles(dir: string, names: ReadonlySet<string>, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) findFiles(path, names, found);
    else if (names.has(entry.name)) found.push(path);
  }
  return found;
}

function literalsOf(node: ts.TypeNode | undefined, into: string[]): void {
  if (node === undefined) return;
  if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) into.push(node.literal.text);
  else if (ts.isUnionTypeNode(node)) for (const member of node.types) literalsOf(member, into);
  else if (ts.isParenthesizedTypeNode(node)) literalsOf(node.type, into);
}

function outcomesOf(source: string, fileName: string): Map<string, string> {
  const found = new Map<string, string>();
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node, owner: string): void => {
    if (ts.isPropertySignature(node) && node.name.getText(file) === 'outcome') {
      const literals: string[] = [];
      literalsOf(node.type, literals);
      for (const literal of literals) found.set(literal, owner);
    }
    ts.forEachChild(node, (child) => visit(child, owner));
  };
  for (const statement of file.statements) {
    if (
      (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) &&
      /(Result|Decision)$/.test(statement.name.text)
    ) {
      visit(statement, `${fileName}:${statement.name.text}`);
    }
  }
  return found;
}

describe('every walked outcome literal is classified', () => {
  it('has each in-port result outcome in the success table or the known non-zero set', () => {
    const cliSrc = here;
    const portNames = new Set<string>();
    for (const rel of HANDLER_SOURCES) {
      const text = readFileSync(join(cliSrc, rel), 'utf8');
      for (const match of text.matchAll(/\b(?:rt|runtime|activeRuntime)\.[A-Za-z]+\.([A-Za-z]+)/g)) {
        const name = match[1];
        portNames.add(`${name[0].toUpperCase()}${name.slice(1)}Port.in-port.ts`);
      }
    }
    const portFiles = findFiles(packagesDir, portNames);
    expect(portFiles.length).toBeGreaterThan(40);
    const extraFiles = EXTRA_SOURCES.map((rel) => join(packagesDir, rel));
    for (const extra of extraFiles) expect(existsSync(extra)).toBe(true);

    const walked = new Map<string, string>();
    for (const file of [...portFiles, ...extraFiles]) {
      for (const [literal, owner] of outcomesOf(readFileSync(file, 'utf8'), file)) walked.set(literal, owner);
    }
    expect(walked.size).toBeGreaterThan(50);

    const unclassified = [...walked]
      .filter(
        ([literal]) =>
          !SUCCESS_OUTCOMES.has(literal) &&
          !KNOWN_NON_ZERO_OUTCOMES.has(literal) &&
          !UNREACHABLE_FROM_GENERIC.has(literal),
      )
      .map(([literal, owner]) => `${literal} (${owner})`);
    expect(unclassified).toEqual([]);
  });

  it('classifies a literal added to a result type only when it is listed', () => {
    const source = "export type ThingResult = { outcome: 'recorded' } | { outcome: 'brand-new' | 'refused' };";
    const walked = [...outcomesOf(source, 'thing.ts').keys()];
    expect(walked.sort()).toEqual(['brand-new', 'recorded', 'refused']);
    expect(walked.filter((l) => !SUCCESS_OUTCOMES.has(l) && !KNOWN_NON_ZERO_OUTCOMES.has(l))).toEqual(['brand-new']);
    expect(outcomesOf("export type ThingRequest = { outcome: 'x' };", 'r.ts').size).toBe(0);
  });
});

describe('main bounds process exit', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fleet-cli-exit-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function runFixture(
    body: string,
    args: readonly string[],
  ): Promise<{ code: number | null; stdout: string; stderr: string; elapsedMs: number; timedOut: boolean }> {
    if (!existsSync(cliDist)) {
      throw new Error(`${cliDist} is missing: run \`yarn build\` before this test`);
    }
    const fixture = join(dir, 'fixture.mjs');
    writeFileSync(
      fixture,
      `import { main } from ${JSON.stringify(pathToFileUrl(cliDist))};\n${body}\n`,
    );
    const started = Date.now();
    return new Promise((resolvePromise) => {
      execFile(
        process.execPath,
        [fixture, ...args],
        { timeout: 25_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, FLEET_STATE_DIR: '' } },
        (error, stdout, stderr) => {
          const code = error === null ? 0 : typeof error.code === 'number' ? error.code : null;
          // `killed` is set when the harness's own timeout ended the process: the
          // process did not exit by itself although an open timer was the only thing left.
          resolvePromise({
            code,
            stdout,
            stderr,
            elapsedMs: Date.now() - started,
            timedOut: error !== null && error.killed === true,
          });
        },
      );
    });
  }

  it('main exits with the command code even with an open timer', async () => {
    const result = await runFixture(
      "setTimeout(() => {}, 60_000);\nmain();",
      ['work-order', 'no-such-subcommand'],
    );
    expect(result.code).toBe(2);
    // The proof is that the process ended by itself while a 60 s timer was
    // still open: the harness's 25 s kill never fired. No wall-time bound, so
    // host load cannot fail it.
    expect(result.timedOut).toBe(false);
  }, 30_000);

  it('main exits with code 1 on rejection even with an open timer', async () => {
    const result = await runFixture(
      "setTimeout(() => {}, 60_000);\nmain(() => Promise.reject(new Error('boom')));",
      ['work-order', 'list'],
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('error: boom');
    // The proof is that the process ended by itself while a 60 s timer was
    // still open: the harness's 25 s kill never fired. No wall-time bound, so
    // host load cannot fail it.
    expect(result.timedOut).toBe(false);
  }, 30_000);

  it('main flushes a large stdout before the bounded exit', async () => {
    const lines = 60_000;
    const result = await runFixture(
      `setTimeout(() => {}, 60_000);
main(async () => {
  for (let i = 0; i < ${lines}; i += 1) process.stdout.write('line-' + i + '\\n');
  return 0;
});`,
      ['work-order', 'list'],
    );
    expect(result.code).toBe(0);
    const out = result.stdout.split('\n');
    expect(out[out.length - 2]).toBe(`line-${lines - 1}`);
    expect(out.length).toBe(lines + 1);
    // The proof is that the process ended by itself while a 60 s timer was
    // still open: the harness's 25 s kill never fired. No wall-time bound, so
    // host load cannot fail it.
    expect(result.timedOut).toBe(false);
  }, 30_000);

  it('main leaves a non-generic group to end on its own', async () => {
    const result = await runFixture(
      "setTimeout(() => {}, 1_500);\nmain(async () => 0);",
      ['no-such-group'],
    );
    expect(result.code).toBe(0);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(1_300);
  }, 30_000);

  it.each([
    ['conductor', 'status'],
    ['sentinel', 'invariants'],
    ['knowledge', 'capture-notes'],
    ['attempt', 'collect'],
  ])('main does not arm the bounded exit for %s %s', async (group, sub) => {
    const result = await runFixture(
      "setTimeout(() => {}, 1_500);\nmain(async () => 0);",
      [group, sub],
    );
    expect(result.code).toBe(0);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(1_300);
  }, 30_000);
});

function pathToFileUrl(path: string): string {
  return new URL(`file://${path}`).href;
}
