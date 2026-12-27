import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PassPhaseRecorder } from '@fleet/work-execution';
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

describe('runGhSubprocess GitHub command counter', () => {
  let folder: string;

  /** Write one fake `gh` program with the given body. */
  const writeFake = (name: string, body: string): string => {
    const path = join(folder, name);
    writeFileSync(path, `#!/bin/sh\n${body}`);
    chmodSync(path, 0o755);
    return path;
  };

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'gh-count-'));
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  it('counts one GitHub command for each start, also when it fails or runs out of time', async () => {
    const working = writeFake('working-gh', 'echo out\n');
    const failing = writeFake('failing-gh', 'echo out\nexit 3\n');
    const slow = writeFake('slow-gh', 'exec sleep 3\n');
    const recorder = new PassPhaseRecorder(() => 0);
    const { timing } = await recorder.measure(async () => {
      await recorder.inPhase('pr-ops', async () => {
        await expect(runGhSubprocess(['api', 'user'], [working])).resolves.toMatchObject({ exitCode: 0 });
      });
      await recorder.inPhase('pr-ops', async () => {
        await expect(runGhSubprocess(['api', 'user'], [failing])).resolves.toMatchObject({ exitCode: 3 });
      });
      await recorder.inPhase('pr-ops', async () => {
        await expect(runGhSubprocess(['api', 'user'], [slow], undefined, 100)).rejects.toMatchObject({ killed: true });
      });
    });
    // Three starts, three counts: a command that fails or runs out of time
    // still ran.
    expect(timing?.phases.find((p) => p.phase === 'pr-ops')?.forgeCalls).toBe(3);
    // A phase that started no GitHub command carries no count.
    expect('forgeCalls' in (timing?.phases.find((p) => p.phase === 'collect') ?? {})).toBe(false);
  });

  it('counts nothing when there is no program to run', async () => {
    const recorder = new PassPhaseRecorder(() => 0);
    const { timing } = await recorder.measure(async () => {
      await recorder.inPhase('pr-ops', async () => {
        await expect(runGhSubprocess(['api', 'user'], [join(folder, 'absent')])).rejects.toThrow(
          'gh not found in fixed locations',
        );
      });
    });
    expect(timing?.phases.find((p) => p.phase === 'pr-ops')?.forgeCalls).toBeUndefined();
  });

  it('never changes the command when counting fails', async () => {
    const runs = join(folder, 'runs');
    const counting = writeFake('counting-gh', `echo ran >> ${runs}\necho out\n`);
    const recorder = new PassPhaseRecorder(() => 0);
    const spy = vi.spyOn(recorder, 'addForgeCall').mockImplementation(() => {
      throw new Error('count failed');
    });
    const { result, timing } = await recorder.measure(async () => {
      return await recorder.inPhase('pr-ops', async () => await runGhSubprocess(['api', 'user'], [counting]));
    });
    // The command ran once and produced its own result.
    expect(result).toEqual({ exitCode: 0, stdout: 'out\n', stderr: '' });
    expect(readFileSync(runs, 'utf8')).toBe('ran\n');
    // The count was attempted once, in the phase that was active.
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('pr-ops');
    // The failed count left no number behind and broke no timing.
    expect(timing?.phases.find((p) => p.phase === 'pr-ops')?.forgeCalls).toBeUndefined();
    expect(timing?.phases.find((p) => p.phase === 'pr-ops')).toMatchObject({ ms: 0, remoteCalls: 0 });
  });
});
