import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runGhSubprocess } from './composition.js';

describe('runGhSubprocess output', () => {
  it('returns a listing larger than the default process buffer', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'gh-output-'));
    const fake = join(folder, 'gh');
    writeFileSync(fake, '#!/bin/sh\nhead -c 4194304 /dev/zero | tr "\\0" x\n');
    chmodSync(fake, 0o755);
    try {
      const result = await runGhSubprocess(['api', 'repos/acme/shop/pulls'], [fake]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toHaveLength(4_194_304);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

const TOKEN_NAMES = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];

/** Lines a fake `gh` prints for each token variable that is set; values are never printed. */
const REPORT_TOKEN_NAMES = TOKEN_NAMES.map((name) => `[ -n "\${${name}+x}" ] && echo ${name}`).join('\n');

/** A fake `gh` that names the token variables it sees and whether it sees `configDir`. */
function reportingScript(configDir: string): string {
  return `${REPORT_TOKEN_NAMES}\n[ "$GH_CONFIG_DIR" = '${configDir}' ] && echo CONFIG_DIR_SEEN\nexit 0\n`;
}

describe('runGhSubprocess child environment and endings', () => {
  let folder: string;
  let fake: string;

  const writeFake = (body: string): void => {
    writeFileSync(fake, `#!/bin/sh\n${body}`);
    chmodSync(fake, 0o755);
  };

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'gh-child-'));
    fake = join(folder, 'gh');
    for (const name of TOKEN_NAMES) vi.stubEnv(name, 'placeholder');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  });

  it('gives the child the given GH_CONFIG_DIR and none of the four ambient token variables', async () => {
    const configDir = join(folder, 'given-config');
    vi.stubEnv('GH_CONFIG_DIR', join(folder, 'ambient-config'));
    writeFake(reportingScript(configDir));

    const result = await runGhSubprocess(['api', 'user'], [fake], { GH_CONFIG_DIR: configDir });

    expect(result.stdout).toBe('CONFIG_DIR_SEEN\n');
  });

  it('lets the child inherit the ambient environment when none is given', async () => {
    const configDir = join(folder, 'ambient-config');
    vi.stubEnv('GH_CONFIG_DIR', configDir);
    writeFake(reportingScript(configDir));

    const result = await runGhSubprocess(['api', 'user'], [fake]);

    expect(result.stdout.trim().split('\n')).toEqual([...TOKEN_NAMES, 'CONFIG_DIR_SEEN']);
  });

  it('resolves a non-zero exit with its code and both outputs', async () => {
    writeFake('echo out\necho err >&2\nexit 3\n');

    await expect(runGhSubprocess(['api', 'user'], [fake])).resolves.toEqual({
      exitCode: 3,
      stdout: 'out\n',
      stderr: 'err\n',
    });
  });

  it('rejects a command that outlasts the time limit', async () => {
    writeFake('exec sleep 3\n');

    await expect(runGhSubprocess(['api', 'user'], [fake], undefined, 100)).rejects.toMatchObject({
      killed: true,
    });
  });

  it('rejects when there is no program at any given place', async () => {
    const places = [join(folder, 'absent'), join(folder, 'also-absent')];

    await expect(runGhSubprocess(['api', 'user'], places)).rejects.toThrow('gh not found in fixed locations');
  });
});
