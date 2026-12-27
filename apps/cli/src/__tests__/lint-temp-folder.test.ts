import { fileURLToPath } from 'node:url';

import { ESLint } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const RULE = 'no-restricted-syntax';

describe('lint rule for temporary folders in test files', () => {
  let eslint: ESLint;

  beforeAll(() => {
    eslint = new ESLint({ cwd: PACKAGE_ROOT });
  });

  /** The lines the rule reports in an invented file, linted with this package's own configuration. */
  async function reportedLines(lines: readonly string[], fileName = 'invented.test.ts'): Promise<number[]> {
    const results = await eslint.lintText(lines.join('\n'), { filePath: `src/__tests__/${fileName}` });
    const messages = results.flatMap((result) => result.messages);
    expect(messages.filter((message) => message.fatal === true)).toEqual([]);
    return messages.filter((message) => message.ruleId === RULE).map((message) => message.line);
  }

  it('reports a folder created at a fixed path', async () => {
    expect(await reportedLines([
      "import { mkdtemp } from 'node:fs/promises';",
      "import * as fs from 'node:fs';",
      "import { join } from 'node:path';",
      "await mkdtemp('/tmp/invented/a-');",
      "await mkdtemp(join('/tmp/invented', 'a-'));",
      "fs.mkdirSync(`/tmp/invented/${process.pid}`);",
      "await fs.promises.mkdir('/tmp/invented');",
      "const TMP_ROOT = '/tmp/invented';",
      'fs.mkdirSync(TMP_ROOT);',
    ])).toEqual([4, 5, 6, 7, 8]);
  });

  it('accepts a folder created under os.tmpdir()', async () => {
    expect(await reportedLines([
      "import { mkdirSync, mkdtempSync } from 'node:fs';",
      "import { tmpdir } from 'node:os';",
      "import { join } from 'node:path';",
      "const root = mkdtempSync(join(tmpdir(), 'a-'));",
      "mkdirSync(join(root, 'b'));",
    ])).toEqual([]);
  });

  it('accepts a fixed path that is only compared and a stand-in named mkdir', async () => {
    expect(await reportedLines([
      "import { expect, vi } from 'vitest';",
      "const expected = '/tmp/opencode';",
      'expect(process.cwd()).not.toBe(expected);',
      'const mkdir = vi.fn();',
      "mkdir('/tmp/opencode');",
      'const store = { mkdir: vi.fn() };',
      "store.mkdir('/tmp/opencode');",
    ])).toEqual([]);
  });

  it('leaves files that are not tests alone', async () => {
    const source = ["import { mkdirSync } from 'node:fs';", "mkdirSync('/tmp/invented');"];
    expect(await reportedLines(source, 'invented.ts')).toEqual([]);
    expect(await reportedLines(source)).toEqual([2]);
  });
});
