/**
 * Notices a function that starts to decide from the verdict word of a stored review.
 *
 * A stored receipt keeps the reviewer's word. What it means for the run is one rule, `decideStoredReviewOutcome`
 * (`packages/work-execution/src/domain/stored-review-outcome.ts`). This test reads the sources and compares every
 * direct read of the word with the table `ALLOWED_READS`. When it fails, use the rule; add a row only for a read that
 * has another reason, and state that reason.
 *
 * It is a tripwire, not a proof. It does not see:
 * - a decision from finding counts or severities alone;
 * - a verdict that went through a variable of another name;
 * - a destructured callback parameter;
 * - `link.result` in the chain use cases.
 * A field that is copied or passed on (`{ result: receipt.result }`, `map(receipt.result)`) is no decision, and it is
 * not counted.
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPOSITORY = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SOURCE_FOLDERS = ['packages/work-execution/src', 'apps/cli/src'];
const RULE = 'decideStoredReviewOutcome';
const TOP_LEVEL = '(top level)';
/** The scan parses several hundred sources, which takes some seconds on a busy host. */
const SCAN_LIMIT_MS = 60_000;

/** Comments are not read, so they are not parsed either. */
const PARSE_OPTIONS: ts.CreateSourceFileOptions = {
  languageVersion: ts.ScriptTarget.Latest,
  jsDocParsingMode: ts.JSDocParsingMode.ParseNone,
};

const VERDICT_FIELD = /^(?:verdict|result)$/;
const REVIEW_NAME = /(?:receipt|review|found)$/i;
/**
 * A read spells the call, or a field and a name that ends as the name of a review, each as a whole word. A source
 * is left unparsed only when its text lacks one of them and no escape could spell it, so no read is lost, whatever
 * stands between them.
 */
const CALL_OR_FIELD = /\b(?:decideConductorReviewOutcome|verdict|result)\b/;
const REVIEW_WORD = /(?:receipt|review|found)\b|decideConductorReviewOutcome/i;
const SPELLING_ESCAPE = /\\(?:[ux]|\r?\n)/;

function mayHoldARead(text: string): boolean {
  return (CALL_OR_FIELD.test(text) && REVIEW_WORD.test(text)) || SPELLING_ESCAPE.test(text);
}

/** The expression without parentheses, `!`, `as` and `satisfies` around it. */
function bareOf(expression: ts.Expression): ts.Expression {
  let inner = expression;
  while (
    ts.isParenthesizedExpression(inner) || ts.isNonNullExpression(inner) || ts.isAsExpression(inner) || ts.isSatisfiesExpression(inner)
  ) {
    inner = inner.expression;
  }
  return inner;
}

/** The name an expression ends in: `run.receipt!` gives `receipt`. */
function lastNameOf(expression: ts.Expression): string | null {
  const inner = bareOf(expression);
  if (ts.isIdentifier(inner)) {
    return inner.text;
  }
  if (ts.isPropertyAccessExpression(inner)) {
    return inner.name.text;
  }
  return ts.isElementAccessExpression(inner) && ts.isStringLiteralLike(inner.argumentExpression)
    ? inner.argumentExpression.text
    : null;
}

function isReviewName(expression: ts.Expression): boolean {
  return REVIEW_NAME.test(lastNameOf(expression) ?? '');
}

/** `<review name>.verdict` or `<review name>.result`. */
function isVerdictOfReview(expression: ts.Expression): boolean {
  const inner = bareOf(expression);
  return (
    (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)) &&
    VERDICT_FIELD.test(lastNameOf(inner) ?? '') &&
    isReviewName(inner.expression)
  );
}

function takesVerdict(pattern: ts.ObjectBindingPattern): boolean {
  return pattern.elements.some((element) => {
    const field = element.propertyName ?? element.name;
    return (ts.isIdentifier(field) || ts.isStringLiteralLike(field)) && VERDICT_FIELD.test(field.text);
  });
}

function readsInComparison(node: ts.BinaryExpression): number {
  const operator = node.operatorToken.kind;
  return operator === ts.SyntaxKind.EqualsEqualsEqualsToken || operator === ts.SyntaxKind.ExclamationEqualsEqualsToken
    ? [node.left, node.right].filter(isVerdictOfReview).length
    : 0;
}

function isReadingVariable({ name, initializer }: ts.VariableDeclaration): boolean {
  if (initializer === undefined) {
    return false;
  }
  return ts.isObjectBindingPattern(name)
    ? takesVerdict(name) && isReviewName(initializer)
    : isVerdictOfReview(initializer);
}

function readsAt(node: ts.Node): number {
  if (ts.isBinaryExpression(node)) {
    return readsInComparison(node);
  }
  const found =
    (ts.isCallExpression(node) && lastNameOf(node.expression) === 'decideConductorReviewOutcome') ||
    (ts.isSwitchStatement(node) && isVerdictOfReview(node.expression)) ||
    (ts.isVariableDeclaration(node) && isReadingVariable(node));
  return found ? 1 : 0;
}

function isFunctionValue(initializer: ts.Expression | undefined): boolean {
  const value = initializer === undefined ? undefined : bareOf(initializer);
  return value !== undefined && (ts.isArrowFunction(value) || ts.isFunctionExpression(value));
}

/** The name a function, a class member, or a function in a variable gives to what is inside it. */
function functionNameOf(node: ts.Node): string | null {
  if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name !== undefined) {
    return node.name.text;
  }
  if (ts.isConstructorDeclaration(node)) {
    return 'constructor';
  }
  if (ts.isMethodDeclaration(node) || ts.isAccessor(node) || (ts.isPropertyDeclaration(node) && isFunctionValue(node.initializer))) {
    return ts.isComputedPropertyName(node.name) ? null : node.name.text;
  }
  return ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isFunctionValue(node.initializer) ? node.name.text : null;
}

/** The direct reads in one source text: the nearest named function and how many it holds. */
function scanSourceText(text: string): Map<string, number> {
  const reads = new Map<string, number>();
  const visit = (node: ts.Node, owner: string): void => {
    const name = functionNameOf(node) ?? owner;
    const count = readsAt(node);
    if (count > 0) {
      reads.set(name, (reads.get(name) ?? 0) + count);
    }
    ts.forEachChild(node, (child) => visit(child, name));
  };
  if (mayHoldARead(text)) {
    visit(ts.createSourceFile('source.ts', text, PARSE_OPTIONS), TOP_LEVEL);
  }
  return reads;
}

function isProductSource(path: string): boolean {
  return /(?<!\.test|\.d)\.ts$/.test(path) && !path.split(/[\\/]/).includes('__tests__');
}

/** Every product source below the folder. A missing folder throws, and so does one without a source. */
function sourcesBelow(folder: string): string[] {
  const files = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(isProductSource);
  if (files.length === 0) {
    throw new Error(`no source file below ${folder}: correct SOURCE_FOLDERS`);
  }
  return files.map((file) => join(folder, file));
}

interface AllowedRead {
  /** Below `packages/work-execution/src` unless it starts with `apps`. */
  readonly file: string;
  readonly name: string;
  /** The exact count, or `some` for one read or more where the word is not that of a stored review. */
  readonly count: number | 'some';
  readonly reason: string;
}

const STEP_RESULT = 'reads the step result in the journal';
const REVIEW_STEP = 'the review step, writes the result';
const GATE_RECEIPT = 'a gate receipt, not a review';
const CONVERTED = 'reads the converted result';
const STRICTER = 'stricter on purpose, no run journal';

const FIX = 'application/use-cases/advance-lane-run/review-fix.ts';
const DECIDER = 'domain/lane-run-decider.ts';
const REQUESTS = 'infrastructure/adapters/ReviewRequestAdapter.adapter.ts';
const CHAIN_REVIEW = 'application/use-cases/ReviewChainUseCase.use-case.ts';
const CANARY = 'apps/cli/src/release-canary.ts';

const ALLOWED_READS: readonly AllowedRead[] = [
  { file: 'domain/stored-review-outcome.ts', name: RULE, count: 1, reason: 'the rule' },
  { file: 'domain/pre-merge-outcome.ts', name: 'isOutsideMinorPreMergeFail', count: 1, reason: 'part of the rule for pre-merge' },
  { file: DECIDER, name: 'requestRules', count: 'some', reason: STEP_RESULT },
  { file: DECIDER, name: 'repeatAfterNoAnswer', count: 1, reason: STEP_RESULT },
  { file: DECIDER, name: 'reviewRules', count: 'some', reason: STEP_RESULT },
  { file: DECIDER, name: 'collectingRules', count: 'some', reason: STEP_RESULT },
  { file: DECIDER, name: 'reviewFailedAtHead', count: 'some', reason: STEP_RESULT },
  { file: 'domain/failure-classification.ts', name: 'classifyFailure', count: 3, reason: 'passed and failed give the same answer' },
  { file: FIX, name: 'reviewResultOfReceiptDecision', count: 1, reason: REVIEW_STEP },
  { file: FIX, name: 'overBoundReceiptResultOf', count: 1, reason: REVIEW_STEP },
  { file: FIX, name: 'raisedSeriousFinding', count: 2, reason: 'stricter on purpose: a review passed by its scope still counts' },
  { file: REQUESTS, name: 'readReviewStandingAt', count: 1, reason: 'the own rule of acceptance' },
  { file: REQUESTS, name: 'receiptOfKindSummaryOf', count: 1, reason: 'maps the stored word' },
  { file: 'application/use-cases/gather-seat-selection-facts.ts', name: 'gatherSeatSelectionFacts', count: 1, reason: 'informs only' },
  { file: 'infrastructure/adapters/GateFailingFileAdapter.adapter.ts', name: 'readGateFailingFile', count: 'some', reason: GATE_RECEIPT },
  { file: 'infrastructure/adapters/GatePredicateAdapter.adapter.ts', name: 'findReceipt', count: 'some', reason: GATE_RECEIPT },
  { file: 'infrastructure/adapters/MergeVerificationAdapter.adapter.ts', name: 'resolveFromAssessment', count: 'some', reason: GATE_RECEIPT },
  { file: CANARY, name: 'gateOf', count: 'some', reason: GATE_RECEIPT },
  { file: 'application/use-cases/LandChainUseCase.use-case.ts', name: 'checkChainReceipt', count: 2, reason: STRICTER },
  { file: CHAIN_REVIEW, name: 'findChainReceipt', count: 2, reason: STRICTER },
  { file: CHAIN_REVIEW, name: 'runComplete', count: 2, reason: 'reads the outcome of findChainReceipt' },
  { file: 'application/use-cases/VerifyBriefUseCase.use-case.ts', name: 'decideReviewedBrief', count: 2, reason: STRICTER },
  { file: 'domain/shadow-day-conformance.ts', name: 'hasPassingReceipt', count: 'some', reason: CONVERTED },
  { file: 'apps/cli/src/release-canary-plan.ts', name: 'reviewSummary', count: 'some', reason: CONVERTED },
  { file: CANARY, name: 'shouldStop', count: 'some', reason: CONVERTED },
];

const placeOf = (file: string, name: string): string => `${file} ${name}`;

function allowedPlaceOf({ file, name }: AllowedRead): string {
  return placeOf(file.startsWith('apps/') ? file : `packages/work-execution/src/${file}`, name);
}

/** Every place whose count differs from the table, both ways, as a line that says what to do. */
function differencesOf(found: ReadonlyMap<string, number>, allowed: readonly AllowedRead[]): string[] {
  const rows = new Map(allowed.map((row) => [allowedPlaceOf(row), row]));
  return [...new Set([...found.keys(), ...rows.keys()])].sort().flatMap((place) => {
    const row = rows.get(place);
    const expected = row?.count ?? 0;
    const count = found.get(place) ?? 0;
    if (expected === 'some' ? count > 0 : count === expected) {
      return [];
    }
    const advice =
      count === 0
        ? 'the reads are gone: remove or rename the row in ALLOWED_READS'
        : `use ${RULE}, or give ALLOWED_READS a row with this count and a true reason`;
    const wanted = expected === 'some' ? 'one or more' : String(expected);
    return [`${place}: expected ${wanted}, found ${count}; ${advice}`];
  });
}

function readsOfRepository(): Map<string, number> {
  const found = new Map<string, number>();
  for (const path of SOURCE_FOLDERS.flatMap((folder) => sourcesBelow(join(REPOSITORY, folder)))) {
    const file = relative(REPOSITORY, path).replaceAll('\\', '/');
    for (const [name, count] of scanSourceText(readFileSync(path, 'utf8'))) {
      found.set(placeOf(file, name), count);
    }
  }
  return found;
}

describe('direct reads of a stored review', () => {
  it('every direct read of a stored review is in the table, with its count', () => {
    const found = readsOfRepository();
    expect(new Set(ALLOWED_READS.map(allowedPlaceOf)).size).toBe(ALLOWED_READS.length);
    const differences = differencesOf(found, ALLOWED_READS);
    expect(differences, differences.join('\n')).toEqual([]);

    // Both ways: a read without its row, and a row without its read, are each named with what to do.
    const [first, ...others] = ALLOWED_READS;
    const place = allowedPlaceOf(first!);
    expect(differencesOf(found, others)).toEqual([expect.stringMatching(`^${place}: expected 0, found 1; use ${RULE}, or`)]);
    expect(differencesOf(found, [...ALLOWED_READS, { ...first!, name: 'goneReader' }])).toEqual([
      expect.stringMatching(/ goneReader: expected 1, found 0; the reads are gone/),
    ]);
  }, SCAN_LIMIT_MS);

  it('a new comparison, switch, variable, destructuring or call is found in a source text', () => {
    const texts: readonly (readonly [string, number])[] = [
      ["function f(receipt) { return receipt.verdict === 'failed'; }", 1],
      ["function f(a) { return 'pass' !== a.codeReview?.result; }", 1],
      ["function f(a) { return (a.found! as Receipt).verdict === 'failed' || a.receipt['result'] === 'fail'; }", 2],
      ["function f(review) { switch (review.verdict) { case 'failed': return 1; } }", 1],
      ['function f(lastReceipt) { const word = lastReceipt.verdict; return word; }', 1],
      ['function f(receipt) { const { verdict } = receipt; return verdict; }', 1],
      ['function f(a) { const { id, result: word } = a.review; return word; }', 1],
      ['function f(value) { return decideConductorReviewOutcome(value); }', 1],
      ["const f = (receipts) => receipts.some((receipt) => receipt.result === 'fail');", 1],
      ["class A { f(receipt) { return receipt.result === 'fail'; } }", 1],
      ["class A { f = (receipt) => receipt.result === 'fail'; }", 1],
      ["class A { get f() { return this.receipt.result === 'fail'; } }", 1],
      // Whatever stands between the name and the field, and however the field is spelled.
      ["function f(x) { return (x.receipt as { verdict: string; findings: F[] }).verdict === 'failed'; }", 1],
      ["function f(x) { return (x.receipt satisfies { verdict: string; findings: F[] }).verdict === 'failed'; }", 1],
      ["function f(receipt) { return receipt /* one; two */ .verdict === 'failed'; }", 1],
      [`function f(receipt) { return receipt /* ${'long '.repeat(100)} */ .verdict === 'failed'; }`, 1],
      [`function f(x) { const { verdict } = x /* one; ${'long '.repeat(100)} */ .receipt; return verdict; }`, 1],
      [String.raw`function f(receipt) { return receipt.\u0076erdict === 'failed'; }`, 1],
    ];
    for (const [text, count] of texts) {
      expect([...scanSourceText(text)], text).toEqual([['f', count]]);
    }
    expect([...scanSourceText("class A { constructor(receipt) { this.failed = receipt.verdict === 'failed'; } }")]).toEqual([['constructor', 1]]);
    expect([...scanSourceText("export const failed = receipt.verdict === 'failed';")]).toEqual([[TOP_LEVEL, 1]]);
  });

  it('a copied field and a read on another name are not counted', () => {
    const texts = [
      'function f(receipt) { return { result: receipt.result, verdict: map(receipt.verdict) }; }',
      "function f(gate) { return gate.verdict === 'failed'; }",
      'function f(gate) { const { verdict } = gate; const word = gate.result; return [verdict, word]; }',
      "function f(receipt) { const { kind } = receipt; return receipt.kind === 'pre-merge'; }",
      "// receipt.verdict === 'failed'\nconst text = \"receipt.verdict === 'failed'\";",
    ];
    for (const text of texts) {
      expect([...scanSourceText(text)], text).toEqual([]);
    }
  });

  it('an empty or missing source folder fails the scan', () => {
    const folder = mkdtempSync(join(tmpdir(), 'review-reads-'));
    try {
      expect(() => sourcesBelow(folder)).toThrow(/no source file below/);
      expect(() => sourcesBelow(join(folder, 'missing'))).toThrow(/ENOENT/);
      mkdirSync(join(folder, '__tests__'));
      for (const name of ['a.test.ts', 'a.d.ts', join('__tests__', 'a.ts')]) {
        writeFileSync(join(folder, name), '');
      }
      expect(() => sourcesBelow(folder)).toThrow(/no source file below/);
      writeFileSync(join(folder, 'a.ts'), '');
      expect(sourcesBelow(folder)).toEqual([join(folder, 'a.ts')]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
