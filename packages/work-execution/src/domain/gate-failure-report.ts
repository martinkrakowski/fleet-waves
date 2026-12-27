/**
 * The failing tests of a gate, read from the failed commands' output tails: the
 * file, the test name and a short excerpt. Output is untrusted text: control
 * characters are dropped, each value is bounded to one line, and a
 * secret-shaped value is withheld whole. Pure; no port and no I/O.
 */

import { containsSecretShape, LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';

export interface FailingTestReport {
  readonly file: string;
  readonly test: string | null;
  readonly excerpt: string | null;
}

/** At most this many failing files are reported. */
export const FAILING_TEST_REPORTS_MAX = 20;
export const FAILING_TEST_NAME_MAX = 120;
export const FAILING_TEST_EXCERPT_MAX = 200;

const EXCERPT_LINES = 3;

/** One bounded printable line, or null when empty or secret-shaped. The screen runs before the cut. */
export function screenedLine(value: string, max: number): string | null {
  // eslint-disable-next-line no-control-regex
  const flat = value.replace(/\u001b\[[0-9;]*m/g, '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/ +/g, ' ').trim();
  if (flat === '' || containsSecretShape(flat) || LANE_DIFF_SECRET_PATTERNS.some((pattern) => pattern.regex.test(flat))) {
    return null;
  }
  return flat.slice(0, max);
}

/** The output's lines without colour codes and the task runner's `<package>:<task>: ` prefix. */
function plainLines(tail: string): string[] {
  return tail
    .split('\n')
    // eslint-disable-next-line no-control-regex
    .map((line) => line.replace(/\u001b\[[0-9;]*m/g, '').replace(/^\S+:test[^ ]*: /, ''));
}

const FAIL_LINE = /^\s*FAIL\s+(\S+)(?:\s+>\s+(.*))?$/;

function reportOf(file: string, outputs: readonly (readonly string[])[]): FailingTestReport {
  for (const lines of outputs) {
    for (const [index, line] of lines.entries()) {
      const match = FAIL_LINE.exec(line);
      if (match === null || !(file === match[1] || file.endsWith(`/${match[1]}`))) {
        continue;
      }
      const detail: string[] = [];
      for (const next of lines.slice(index + 1)) {
        if (detail.length === EXCERPT_LINES || FAIL_LINE.test(next) || /^\s*[❯⎯]/.test(next)) {
          break;
        }
        if (next.trim() !== '') {
          detail.push(next.trim());
        }
      }
      return {
        file,
        test: screenedLine(match[2] ?? '', FAILING_TEST_NAME_MAX),
        excerpt: screenedLine(detail.join(' | '), FAILING_TEST_EXCERPT_MAX),
      };
    }
  }
  return { file, test: null, excerpt: null };
}

/** One report per distinct failing file, in the given order, at most `FAILING_TEST_REPORTS_MAX`. */
export function failingTestReportsOf(files: readonly string[], tails: readonly string[]): readonly FailingTestReport[] {
  const outputs = tails.map(plainLines);
  return [...new Set(files)].slice(0, FAILING_TEST_REPORTS_MAX).map((file) => reportOf(file, outputs));
}

/** The reports as data lines for a fix handover. */
export function failingTestReportText(reports: readonly FailingTestReport[]): string {
  const lines = reports.map(({ file, test, excerpt }) =>
    `- ${file}${test === null ? '' : ` > ${test}`}${excerpt === null ? '' : `: ${excerpt}`}`,
  );
  return ['Failing test files and names:', ...lines].join('\n');
}
