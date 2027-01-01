import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FleetInstallationModel } from '@fleet/installation';
import { GATE_SANDBOX_CONF_PATH, MAX_SANDBOX_TEXT_BYTES, NO_GATE_SANDBOX_VERSIONS_PROBE,
  compareSandboxVersions, gateSandboxVersionsVerdict, namedSandboxVersions, repositoryGitDir } from '../gate-sandbox-versions.js';
import type { DoctorProbes } from '../probes.js';
import { createNodeDoctorExecutor, probeGateSandboxVersions, type DoctorCommandExecutor,
  type DoctorCommandRunResult } from '../probes-node.js';
import { doctorExitCode, runDoctor, type DoctorableInstallation } from '../run-doctor.js';
import type { DoctorLine } from '../types.js';
const CONFIG = ['slot /usr/local/libexec/fleet-v2/gate-slot', 'path /opt/node/v22.1.0/bin:/usr/bin:/bin',
  'ro /usr', 'ro /bin', 'ro /sbin', 'ro /opt/node/v22.1.0',
  'ro /srv/work/corepack/yarn/4.12.0', 'ro /srv/work/clone/.git'].join('\n');
const NVMRC = '22\n', PKG = '{"name":"repo","packageManager":"yarn@4.12.0"}\n';
const EQUAL = 'node 22.1.0 fits 22, yarn 4.12.0 fits 4.12.0';
const cmp = (c?: string, n?: string, p?: string) => compareSandboxVersions(c, n, p);
const pass = (reason: string) => expect(cmp(CONFIG, NVMRC, PKG)).toEqual({ outcome: 'pass', reason });
const fail = (reason: string, n = NVMRC, p = PKG) => expect(cmp(CONFIG, n, p)).toEqual({ outcome: 'fail', reason });
const unknown = (reason: string, c?: string, n = NVMRC, p = PKG) => expect(cmp(c, n, p)).toEqual({ outcome: 'unknown', reason });
const noYarn = 'no usable yarn version in the repository', noNode = 'no usable node version in the repository';
const okRun = (stdout: string, stderr = ''): DoctorCommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr });
const deps = { localExecutor: createNodeDoctorExecutor(), sshExecutor: createNodeDoctorExecutor(), timeoutMs: 10_000 };
function scriptedExecutor(replies: readonly DoctorCommandRunResult[]): DoctorCommandExecutor {
  let index = 0;
  return { async run() { return replies[index++] ?? { exitCode: 1, signal: null, stdout: '', stderr: '' }; } };
}
/** Hostile inputs are refused with a typed `{ outcome: 'unknown' }` result; none throws. */
describe('pure sandbox version comparison', () => {
  it('reports equal versions in one line', () => {
    pass(EQUAL);
    expect(cmp(CONFIG, 'v22.1.0\n', PKG)).toEqual({ outcome: 'pass', reason: 'node 22.1.0 fits 22.1.0, yarn 4.12.0 fits 4.12.0' });
  });
  it('reports a different version with both versions', () => {
    fail('node 22.1.0 is listed, the repository asks for 24', '24\n');
    fail('yarn 4.12.0 is listed, the repository asks for 4.13.0', NVMRC, '{"packageManager":"yarn@4.13.0"}');
    fail('node 22.1.0 is listed, the repository asks for 24; yarn 4.12.0 is listed, the repository asks for 4.13.0',
      '24\n', '{"packageManager":"yarn@4.13.0"}');
    pass(EQUAL);
  });
  it('compares the Yarn version in full, not numerically', () => {
    fail('yarn 4.12.0 is listed, the repository asks for 4.12.00', NVMRC, '{"packageManager":"yarn@4.12.00"}');
    pass(EQUAL);
  });
  it('reports a difference of one tool when the other is unknown', () => {
    fail(`node 22.1.0 is listed, the repository asks for 24; ${noYarn}`, '24\n', '{"packageManager":"npm@10.0.0"}');
    fail(`${noNode}; yarn 4.12.0 is listed, the repository asks for 4.13.0`, 'lts/*\n', '{"packageManager":"yarn@4.13.0"}');
    const withoutNode = CONFIG.replace('path /opt/node/v22.1.0/bin:/usr/bin:/bin', 'path /usr/bin:/bin');
    const withoutYarn = CONFIG.replace('ro /srv/work/corepack/yarn/4.12.0', 'ro /srv/work/corepack');
    expect(cmp(withoutNode, NVMRC, '{"packageManager":"yarn@4.13.0"}')).toEqual({
      outcome: 'fail',
      reason: 'no node version in the sandbox configuration; yarn 4.12.0 is listed, the repository asks for 4.13.0',
    });
    expect(cmp(withoutYarn, '24\n', PKG)).toEqual({
      outcome: 'fail',
      reason: 'node 22.1.0 is listed, the repository asks for 24; no yarn version in the sandbox configuration',
    });
  });
  it('compares only the parts of the Node version the repository gives', () => {
    for (const spec of ['22', 'v22', '22.1', 'v22.1', '22.1.0']) {
      const given = spec.startsWith('v') ? spec.slice(1) : spec;
      expect(cmp(CONFIG, `${spec}\n`, PKG)).toEqual({ outcome: 'pass', reason: `node 22.1.0 fits ${given}, yarn 4.12.0 fits 4.12.0` });
    }
    for (const spec of ['220', '2.2', '22.2', '23.1.0'])
      expect(cmp(CONFIG, `${spec}\n`, PKG)).toEqual({ outcome: 'fail', reason: `node 22.1.0 is listed, the repository asks for ${spec}` });
  });
  it('reports unknown for a configuration that cannot be read', async () => {
    const reason = 'the sandbox configuration cannot be read';
    unknown(reason, 'x'.repeat(MAX_SANDBOX_TEXT_BYTES + 1));
    expect(gateSandboxVersionsVerdict({ outcome: 'unknown', reason })).toEqual(['UNKNOWN', reason]);
    for (const reply of [{ exitCode: 1, signal: null, stdout: '', stderr: 'denied' },
      { exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '', error: 'timed out' },
      okRun('x'.repeat(MAX_SANDBOX_TEXT_BYTES + 1))] as DoctorCommandRunResult[])
      expect(await probeGateSandboxVersions('local', { ...deps, localExecutor: scriptedExecutor([reply]) }))
        .toEqual({ outcome: 'unknown', reason });
  });
  it('reports unknown for a missing or repeated version', () => {
    unknown('no node version in the sandbox configuration', CONFIG.replace('path /opt/node/v22.1.0/bin:/usr/bin:/bin', 'path /usr/bin:/bin'));
    unknown('more than one node version in the sandbox configuration', CONFIG.replace('/opt/node/v22.1.0/bin', '/opt/node/v22.1.0/v20.0.0/bin'));
    unknown('more than one yarn version in the sandbox configuration', `${CONFIG}\nro /srv/work/other/yarn/4.13.0`);
    unknown('no yarn version in the sandbox configuration', CONFIG.replace('ro /srv/work/corepack/yarn/4.12.0', 'ro /srv/work/corepack'));
    pass(EQUAL);
  });
  it.each([
    ['a yarn folder without a version', ['ro /srv/work/yarn/cache', 'rw /srv/work/yarn/berry']],
    ['a folder below a yarn version', ['ro /srv/work/yarn/4.13.0/bin']],
    ['a version below another folder than yarn', ['ro /srv/work/node/20.0.0', 'ro /srv/work/myyarn/4.13.0']],
    ['a node folder that the path line does not name', ['ro /opt/node/v20.0.0', 'ro /opt/node/cache']],
    ['a prerelease', ['ro /srv/work/yarn/4.13.0-rc.1']],
    ['text after the version', ['ro /srv/work/yarn/4.13.0 # old', 'ro /srv/work/yarn/4.13.0/', 'ro /srv/work/yarn/4.13.0x']],
    ['two or four numbers', ['ro /srv/work/yarn/4.13', 'ro /srv/work/yarn/4.13.0.1']],
    ['a path that is not plain', ['ro srv/yarn/4.13.0', 'ro /srv/../yarn/4.13.0', 'ro /srv/a:b/yarn/4.13.0']],
    ['a comment', ['# ro /srv/work/yarn/4.13.0', '#ro /srv/work/yarn/4.13.0', '  # path /opt/node/v20.0.0/bin']],
    ['another word', ['set YARN_HOME /srv/work/yarn/4.13.0', 'objects /srv/work/yarn/4.13.0', 'RO /srv/work/yarn/4.13.0']],
    ['a carriage return at the end', ['ro /srv/work/yarn/4.13.0\r', '\r']],
  ])('ignores lines with %s', (_name, lines) => {
    for (const c of [[CONFIG, ...lines], [...lines, CONFIG]]) expect(cmp(c.join('\n'), NVMRC, PKG)).toEqual({ outcome: 'pass', reason: EQUAL });
    const alone = [CONFIG.replace('ro /srv/work/corepack/yarn/4.12.0', 'ro /srv/work/corepack'), ...lines].join('\n');
    expect(cmp(alone, NVMRC, PKG)).toEqual({ outcome: 'unknown', reason: 'no yarn version in the sandbox configuration' });
  });
  it.each([
    ['two equal Yarn versions', 'ro /srv/other/yarn/4.12.0', 'more than one yarn version in the sandbox configuration'],
    ['two different Yarn versions', 'rw /srv/other/yarn/4.13.0', 'more than one yarn version in the sandbox configuration'],
    ['a Yarn version written with a leading zero as a second one', 'ro /srv/other/yarn/4.12.00', 'more than one yarn version in the sandbox configuration'],
    ['two equal Node versions in one folder', 'path /opt/node/v22.1.0/22.1.0', 'more than one node version in the sandbox configuration'],
    ['a last path line without a Node version', 'path /usr/bin:/bin', 'no node version in the sandbox configuration'],
    ['a Node prerelease', 'ro /opt/n\npath /opt/n/v22.1.0-rc.1/bin', 'no node version in the sandbox configuration'],
    ['a first listed folder without a version', 'ro /opt/tools\npath /opt/tools:/opt/node/v22.1.0/bin', 'no node version in the sandbox configuration'],
    ['a path line with a folder that is not plain', 'path /opt/node/v22.1.0/../v20.0.0/bin:/opt/node/v22.1.0/bin', 'no node version in the sandbox configuration'],
    ['a path line that ends in a carriage return', 'path /opt/node/v22.1.0/bin\r', 'no node version in the sandbox configuration'],
  ])('reports unknown for %s', (_name, line, reason) => unknown(reason, `${CONFIG}\n${line}`));
  it('reads blanks around a word and its value as the wrapper does', () => {
    const c = CONFIG.split('\n').map((l) => ` \t${l.replace(' ', ' \t ')}\t `).join('\n');
    expect(cmp(c, NVMRC, PKG)).toEqual({ outcome: 'pass', reason: EQUAL });
    expect(repositoryGitDir(c)).toBe('/srv/work/clone/.git');
  });
  it('reports unknown for a configuration with carriage returns on every line', () => {
    const c = CONFIG.replaceAll('\n', '\r\n') + '\r\n';
    unknown('no node version in the sandbox configuration; no yarn version in the sandbox configuration', c);
    expect(repositoryGitDir(c)).toBeUndefined();
  });
  it('compares leading zeros as numbers for Node and as written for Yarn', () => {
    expect(cmp(CONFIG.replaceAll('v22.1.0', 'v22.01.0'), '022.1\n', PKG).outcome).toBe('pass');
    expect(cmp(CONFIG.replace('/yarn/4.12.0', '/yarn/4.12.00'), NVMRC, PKG)).toEqual({ outcome: 'fail', reason: 'yarn 4.12.00 is listed, the repository asks for 4.12.0' });
  });
  it('reports unknown when the repository names no usable version', () => {
    unknown(noNode, CONFIG, 'lts/*\n');
    for (const p of ['{}', '{"packageManager":"npm@10.0.0"}', '{"packageManager":"yarn@4.12.0+sha224.abc"}'])
      unknown(noYarn, CONFIG, NVMRC, p);
    pass(EQUAL);
  });
  it('reports unknown for a host without the configuration', async () => {
    unknown('no sandbox configuration', undefined);
    const local = { ...deps, localExecutor: scriptedExecutor([{ exitCode: 2, signal: null, stdout: '', stderr: '' }]) };
    expect(await probeGateSandboxVersions('local', local, { configPath: GATE_SANDBOX_CONF_PATH }))
      .toEqual({ outcome: 'unknown', reason: 'no sandbox configuration' });
  });
  it('names no path of the host in any answer', () => {
    for (const [c, n, p] of [[CONFIG, NVMRC, PKG],
      [CONFIG.replace('/opt/node/v22.1.0/bin', '/secret/host/path/v22.1.0/bin'), '24\n', PKG],
      [undefined, NVMRC, PKG]] as const) {
      const answer = cmp(c, n, p);
      expect(answer.reason).not.toMatch(/[/]|secret/);
      expect(gateSandboxVersionsVerdict(answer)[1]).toBe(answer.reason);
    }
  });
  it('rejects array-like values with a typed result', () => {
    for (const p of ['{"packageManager":["yarn@4.12.0"]}', '{"packageManager":{"0":"yarn@4.12.0","length":1}}'])
      unknown(noYarn, CONFIG, NVMRC, p);
    pass(EQUAL);
  });
  it('ignores other keys of package.json and other lines of the configuration', () => {
    const c = `${CONFIG}\n# comment\nset YARN_GLOBAL_FOLDER /srv/work/cache\nenv LANG\n`;
    const p = '{"name":"other","private":true,"length":3,"packageManager":"yarn@4.12.0","scripts":{"x":"y"}}';
    expect(cmp(c, NVMRC, p)).toEqual({ outcome: 'pass', reason: EQUAL });
    expect(cmp(c, '24\n', p).outcome).toBe('fail');
    expect(cmp(c, NVMRC, '{"packageManager":"yarn@4.13.0"}').outcome).toBe('fail');
  });
  it('reads only an own packageManager and ignores reserved keys', () => {
    for (const p of ['{"__proto__":{"packageManager":"yarn@4.12.0"}}', '{"constructor":{"packageManager":"yarn@4.12.0"}}', '{"prototype":{"packageManager":"yarn@4.12.0"}}'])
      unknown(noYarn, CONFIG, NVMRC, p);
    for (const p of ['{"packageManager":"yarn@4.12.0","__proto__":{"packageManager":"yarn@9.9.9"}}', '{"packageManager":"yarn@4.12.0","constructor":{}}', '{"packageManager":"yarn@4.12.0","prototype":{}}'])
      expect(cmp(CONFIG, NVMRC, p)).toEqual({ outcome: 'pass', reason: EQUAL });
  });
  it('bounds each text to 64 KiB with a typed result', () => {
    unknown('the sandbox configuration cannot be read', 'x'.repeat(MAX_SANDBOX_TEXT_BYTES + 1));
    unknown(noNode, CONFIG, '2'.repeat(MAX_SANDBOX_TEXT_BYTES + 1));
    unknown(noYarn, CONFIG, NVMRC, ' '.repeat(MAX_SANDBOX_TEXT_BYTES + 1));
    pass(EQUAL);
  });
  it('validates version syntax with a typed result', () => {
    expect(namedSandboxVersions(CONFIG)).toEqual({ outcome: 'ok', node: '22.1.0', yarn: '4.12.0' });
    for (const c of [CONFIG.replace('/opt/node/v22.1.0/bin', '/opt/node/v22.1.0-rc.1/bin'), CONFIG.replace('/opt/node/v22.1.0/bin', `/opt/node/v${'1'.repeat(21)}.0.0/bin`), CONFIG.replace('/yarn/4.12.0', '/yarn/4.12.0.1')])
      expect(cmp(c, NVMRC, PKG).outcome).toBe('unknown');
    pass(EQUAL);
  });
  it('reports unknown for unparsable, missing or wrongly typed packageManager', () => {
    for (const p of ['{', '{}', '{"packageManager":412}', '{"packageManager":null}'])
      unknown(noYarn, CONFIG, NVMRC, p);
    pass(EQUAL);
  });
});
function fakeProbes(overrides: Partial<DoctorProbes> = {}): DoctorProbes {
  return { hostReachable: async () => true, commandAvailable: async () => true, toolVersion: async () => '1.2.3',
    fileMode: async () => 0o600, worktreeRootWritable: async () => true, ocmRunBinary: async () => undefined,
    expectedOcmRunHash: async () => undefined, ghBinary: async () => undefined,
    seatProbe: async () => ({ outcome: 'pass', reason: 'ready' }),
    serverProbe: async () => ({ outcome: 'pass', reason: 'ready' }), ...overrides };
}
async function collect(probes: DoctorProbes, model: FleetInstallationModel = {
  schemaVersion: 2, hosts: { main: { transport: 'local', worktreeRoot: '/worktrees', roles: ['orchestrator', 'lane-runner'] } }, forge: { mode: 'none' },
}): Promise<DoctorLine[]> {
  const loaded: DoctorableInstallation = { status: 'loaded', file: '/installation/fleet.json', installation: { schemaVersion: 2 }, model, warnings: [] };
  const lines: DoctorLine[] = [];
  for await (const l of runDoctor(loaded, probes, { probeSeats: false, probeServers: false })) lines.push(l);
  return lines;
}
const sandboxLines = (lines: readonly DoctorLine[]) => lines.filter((l) => l.check === 'gate-sandbox-versions');
describe('runDoctor gate-sandbox-versions line', () => {
  it('adds no line when the probe is absent', async () => {
    expect(sandboxLines(await collect(fakeProbes()))).toEqual([]);
    expect(sandboxLines(await collect(fakeProbes({ gateSandboxVersions: 'nope' as unknown as DoctorProbes['gateSandboxVersions'] })))).toEqual([]);
  });
  it('reports unknown for a host that was not probed', async () => {
    expect(gateSandboxVersionsVerdict(NO_GATE_SANDBOX_VERSIONS_PROBE)).toEqual(['UNKNOWN', 'gate sandbox versions probe not available']);
    expect(gateSandboxVersionsVerdict('bad' as unknown)).toEqual(['UNKNOWN', 'gate sandbox versions probe result could not be read']);
    const model: FleetInstallationModel = { schemaVersion: 2, hosts: { remote: { transport: 'ssh', sshAlias: 'lane-host', roles: ['lane-runner'] } }, forge: { mode: 'none' } };
    const probes = fakeProbes({ loginShell: async () => 'mangled', gateSandboxVersions: async () => ({ outcome: 'pass', reason: EQUAL }) });
    expect(sandboxLines(await collect(probes, model))).toEqual([{ scope: 'host', subject: 'remote', check: 'gate-sandbox-versions',
      status: 'UNKNOWN', detail: 'not probed: login shell failed the canary' }]);
  });
  it('leaves the exit code as it was for every status of the line', async () => {
    for (const [answer, status] of [
      [{ outcome: 'pass', reason: EQUAL }, 'PASS'],
      [{ outcome: 'fail', reason: 'node 22.1.0 is listed, the repository asks for 24' }, 'FAIL'],
      [{ outcome: 'unknown', reason: 'no sandbox configuration' }, 'UNKNOWN'],
    ] as const) {
      const lines = await collect(fakeProbes({ gateSandboxVersions: async () => answer }));
      expect(sandboxLines(lines)).toHaveLength(1);
      expect(sandboxLines(lines)[0]?.status).toBe(status);
      expect(doctorExitCode(lines)).toBe(doctorExitCode(lines.filter((l) => l.check !== 'gate-sandbox-versions')));
      expect(doctorExitCode([{ ...sandboxLines(lines)[0]!, check: 'other', status: 'PASS' }, sandboxLines(lines)[0]!])).toBe(0);
    }
  });
});
describe('probeGateSandboxVersions', () => {
  it('treats a failed git before the pipe as unknown', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sandbox-versions-')), configPath = join(root, 'gate-sandbox.conf');
    await writeFile(configPath, CONFIG);
    // The stand-in prints the whole valid text of each file and then ends with the given status.
    const probeWith = async (status: number) => {
      await writeFile(join(root, 'git'), `#!/bin/sh\ncase "$*" in *.nvmrc) echo 22 ;; *) echo '${PKG.trim()}' ;; esac\nexit ${status}\n`, { mode: 0o755 });
      const localExecutor: DoctorCommandExecutor = { async run(argv) {
        const r = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', env: { ...process.env, PATH: `${root}:${process.env['PATH']}` } });
        return { exitCode: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr };
      } };
      return probeGateSandboxVersions('local', { ...deps, localExecutor }, { configPath });
    };
    expect(await probeWith(0)).toEqual({ outcome: 'pass', reason: EQUAL });
    expect(await probeWith(128)).toEqual({ outcome: 'unknown', reason: `${noNode}; ${noYarn}` });
  });
  it('reads a real configuration and a real repository', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sandbox-versions-')), clone = join(root, 'clone');
    const configPath = join(root, 'gate-sandbox.conf'), nodeDir = join(root, 'node', 'v22.1.0'), yarnDir = join(root, 'yarn', '4.12.0');
    await Promise.all([mkdir(nodeDir, { recursive: true }), mkdir(yarnDir, { recursive: true }), mkdir(clone, { recursive: true })]);
    await writeFile(configPath, ['slot /usr/local/libexec/fleet-v2/gate-slot', `path ${join(nodeDir, 'bin')}:/usr/bin`,
      `ro ${nodeDir}`, `ro ${yarnDir}`, `ro ${join(clone, '.git')}`].join('\n'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: clone, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const commit = (msg: string) => { git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg); git('update-ref', 'refs/remotes/origin/main', 'HEAD'); };
    git('init', '-q');
    await Promise.all([writeFile(join(clone, '.nvmrc'), NVMRC), writeFile(join(clone, 'package.json'), PKG)]);
    git('add', '.nvmrc', 'package.json');
    commit('fixture');
    expect(await probeGateSandboxVersions('local', deps, { configPath })).toEqual({ outcome: 'pass', reason: EQUAL });
    await writeFile(join(clone, '.nvmrc'), '24\n');
    git('add', '.nvmrc');
    commit('bump');
    expect(await probeGateSandboxVersions('local', deps, { configPath }))
      .toEqual({ outcome: 'fail', reason: 'node 22.1.0 is listed, the repository asks for 24' });
  });
  it('reports no configuration when its folder is absent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sandbox-versions-'));
    const answer = { outcome: 'unknown', reason: 'no sandbox configuration' };
    expect(await probeGateSandboxVersions('local', deps, { configPath: join(root, 'missing', 'gate-sandbox.conf') }))
      .toEqual(answer);
    expect(await probeGateSandboxVersions('local', deps, { configPath: join(root, 'a', 'b', 'c', 'gate-sandbox.conf') }))
      .toEqual(answer);
  });
  it('reports a configuration behind a link or a closed folder as unreadable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sandbox-versions-'));
    const answer = { outcome: 'unknown', reason: 'the sandbox configuration cannot be read' };
    const dangling = join(root, 'dangling');
    await symlink(join(root, 'nowhere'), dangling);
    expect(await probeGateSandboxVersions('local', deps, { configPath: dangling })).toEqual(answer);
    expect(await probeGateSandboxVersions('local', deps, { configPath: join(dangling, 'gate-sandbox.conf') })).toEqual(answer);
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;
    const closed = join(root, 'closed');
    await mkdir(closed);
    await chmod(closed, 0o444);
    try {
      expect(await probeGateSandboxVersions('local', deps, { configPath: join(closed, 'gate-sandbox.conf') })).toEqual(answer);
    } finally {
      await chmod(closed, 0o700);
    }
  });
  it('reads a configuration through a link and refuses a folder, a file parent or an unreadable file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sandbox-versions-'));
    const configPath = join(root, 'gate-sandbox.conf');
    const answer = { outcome: 'unknown', reason: 'the sandbox configuration cannot be read' };
    await writeFile(configPath, CONFIG);
    await symlink(configPath, join(root, 'link.conf'));
    expect(await probeGateSandboxVersions('local', deps, { configPath: join(root, 'link.conf') }))
      .toEqual({ outcome: 'unknown', reason: `${noNode}; ${noYarn}` });
    expect(await probeGateSandboxVersions('local', deps, { configPath: root })).toEqual(answer);
    expect(await probeGateSandboxVersions('local', deps, { configPath: join(configPath, 'nested') })).toEqual(answer);
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;
    await chmod(configPath, 0o000);
    try {
      const result = await probeGateSandboxVersions('local', deps, { configPath });
      expect(result.outcome).toBe('unknown');
      expect(result.reason).not.toBe('no sandbox configuration');
    } finally {
      await chmod(configPath, 0o600);
    }
  });
});
