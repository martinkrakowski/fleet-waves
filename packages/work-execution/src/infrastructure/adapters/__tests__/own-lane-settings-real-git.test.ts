/** A lane repository has git settings of its own. Everything that runs git in it from outside, with real git. */
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgyEditTransferAdapter } from '../AgyEditTransferAdapter.adapter.js';
import { AttemptArtifactAdapter } from '../AttemptArtifactAdapter.adapter.js';
import { AttemptReviewLocator } from '../AttemptReviewLocator.helper.js';
import { GatePredicateAdapter } from '../GatePredicateAdapter.adapter.js';
import { ownRepositoryIsReadable } from '../GitClonePinning.helper.js';
import { LaneDiffCheckAdapter } from '../LaneDiffCheckAdapter.adapter.js';
import { LaneEditSaveAdapter } from '../LaneEditSaveAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import { looseObject, adapter, commitFile, git } from './lane-repository-fixture.js';
import { LANE_HOST, RUN, ownLane, storesFor, watching, type OwnLaneEnv } from './own-lane-cleanup-fixture.js';

vi.setConfig({ testTimeout: 120_000 });
afterEach(() => { vi.unstubAllEnvs(); });

type Lane = OwnLaneEnv & { readonly head: string; readonly mark: string };
const SCRIPT = path.resolve(import.meta.dirname, '../../../../../../scripts/lane-diff-check.sh');

/** A repository inside the lane, in its index, with a changed file that is read through a filter of its own. */
function nestedRepository(l: Lane, run: string): void {
  const nested = path.join(l.lane, 'nested');
  mkdirSync(nested);
  git(nested, 'init', '-q');
  commitFile(nested, '.gitattributes', '* filter=y\n');
  commitFile(nested, 'file', 'file');
  git(l.lane, 'add', 'nested');
  git(nested, 'config', 'filter.y.clean', `${run}; cat`);
  writeFileSync(path.join(nested, 'file'), 'FILE');
  utimesSync(path.join(nested, 'file'), new Date(), new Date(Date.now() + 5_000));
}

/** The lane's git folder goes elsewhere, and a file in its place names it, as in a linked worktree. */
function setGitFolderAside(l: Pick<Lane, 'root' | 'lane'>): void {
  renameSync(path.join(l.lane, '.git'), path.join(l.root, 'aside'));
  writeFileSync(path.join(l.lane, '.git'), `gitdir: ${path.join(l.root, 'aside')}\n`);
}

/** The same, but git finds two folders, its own and a shared one, as it does in a real linked worktree. */
function linkGitFolderByHand(l: Pick<Lane, 'root' | 'lane'>): void {
  const [shared, own] = [path.join(l.root, 'aside'), path.join(l.root, 'aside/worktrees/lane')];
  setGitFolderAside(l);
  mkdirSync(own, { recursive: true });
  for (const name of ['HEAD', 'index']) cpSync(path.join(shared, name), path.join(own, name));
  writeFileSync(path.join(own, 'commondir'), '../..\n');
  writeFileSync(path.join(own, 'gitdir'), `${path.join(l.lane, '.git')}\n`);
  writeFileSync(path.join(l.lane, '.git'), `gitdir: ${own}\n`);
}

/** The git folder stays in its place and names another one as the shared folder. */
function shareGitFolder(l: Pick<Lane, 'root' | 'lane'>): void {
  cpSync(path.join(l.lane, '.git'), path.join(l.root, 'shared'), { recursive: true });
  writeFileSync(path.join(l.lane, '.git/commondir'), `${path.join(l.root, 'shared')}\n`);
}

/** An ignore file that only the index knows, of which the content is missing: asking for ignored paths reads it. */
function missingIgnoreFile(l: Lane): void {
  commitFile(l.lane, '.gitignore', '.lane/\n');
  git(l.lane, 'update-index', '--skip-worktree', '.gitignore');
  rmSync(path.join(l.lane, '.gitignore'));
  rmSync(looseObject(l.lane, git(l.lane, 'rev-parse', 'HEAD:.gitignore')), { force: true });
}

/** Each writes the file `mark` as soon as git gives one of the lane's settings an effect. `control` is a plain git call that does. */
const SETTINGS: Record<string, { readonly set: (lane: Lane, run: string) => void; readonly control: (lane: Lane) => void }> = {
  fsmonitor: { set: (l, run) => { git(l.lane, 'config', 'core.fsmonitor', run); }, control: (l) => { git(l.lane, 'status'); } },
  hooks: {
    set: (l, run) => {
      const folder = path.join(l.root, 'hooks');
      for (const at of [folder, path.join(l.lane, '.git/hooks')]) {
        mkdirSync(at, { recursive: true });
        for (const name of ['post-index-change', 'reference-transaction', 'pre-commit', 'post-commit', 'post-checkout']) {
          writeFileSync(path.join(at, name), `#!/bin/sh\n${run}\nexit 0\n`);
          chmodSync(path.join(at, name), 0o755);
        }
      }
      git(l.lane, 'config', 'core.hooksPath', folder);
    },
    control: (l) => { git(l.lane, 'update-ref', 'refs/x', 'HEAD'); git(l.lane, 'update-ref', '-d', 'refs/x'); },
  },
  'clean filter': { set: (l, run) => { git(l.lane, 'config', 'filter.x.clean', `${run}; cat`); }, control: (l) => { git(l.lane, 'diff', '--name-status'); } },
  'filter process': { set: (l, run) => { git(l.lane, 'config', 'filter.x.process', `${run}; false`); }, control: (l) => { try { git(l.lane, 'diff', '--name-status'); } catch { /* it gives no answer */ } } },
  'smudge filter': { set: (l, run) => { git(l.lane, 'config', 'filter.x.smudge', `${run}; cat`); }, control: (l) => { git(l.lane, 'checkout', '-f', 'HEAD', '--', 'one'); writeFileSync(path.join(l.lane, 'one'), 'ONE'); } },
  'included file': {
    set: (l, run) => {
      writeFileSync(path.join(l.root, 'more'), `[core]\n\tfsmonitor = "${run}"\n[filter "x"]\n\tclean = "${run}; cat"\n`);
      git(l.lane, 'config', 'include.path', path.join(l.root, 'more'));
    },
    control: (l) => { git(l.lane, 'status'); },
  },
  'external diff': { set: (l, run) => { git(l.lane, 'config', 'diff.external', run); git(l.lane, 'config', 'diff.x.command', run); }, control: (l) => { git(l.lane, 'diff'); } },
  textconv: { set: (l, run) => { git(l.lane, 'config', 'diff.x.textconv', `${run}; cat`); }, control: (l) => { git(l.lane, 'diff'); } },
  signature: {
    set: (l, run) => {
      const program = path.join(l.root, 'sign');
      writeFileSync(program, `#!/bin/sh\n${run}\nexit 1\n`);
      chmodSync(program, 0o755);
      git(l.lane, 'config', 'gpg.program', program);
      git(l.lane, 'config', 'commit.gpgSign', 'true');
      git(l.lane, 'config', 'log.showSignature', 'true');
    },
    control: (l) => { try { git(l.lane, 'commit', '--allow-empty', '-m', 'x'); } catch { /* the program fails */ } },
  },
  aliases: {
    set: (l, run) => { for (const name of ['st', 'status', 'diff', 'rev-parse', 'log']) git(l.lane, 'config', `alias.${name}`, `!${run}`); },
    control: (l) => { git(l.lane, 'st'); },
  },
  'fetch of a missing object': {
    set: (l, run) => {
      const helper = path.join(l.root, 'fetch');
      writeFileSync(helper, `#!/bin/sh\n${run}\nexit 1\n`);
      chmodSync(helper, 0o755);
      for (const [key, value] of [
        ['core.repositoryFormatVersion', '1'], ['extensions.partialClone', 'origin'], ['remote.origin.promisor', 'true'],
        ['remote.origin.url', 'ssh://host.invalid/x'], ['core.sshCommand', helper], ['ssh.variant', 'simple'],
      ] as const) git(l.lane, 'config', key, value);
      rmSync(looseObject(l.lane, git(l.lane, 'rev-parse', 'HEAD^{tree}')), { force: true });
      rmSync(path.join(l.lane, '.git/index'));
    },
    control: (l) => { try { git(l.lane, 'status'); } catch { /* no such host */ } },
  },
  // No key names a program here: the remote's address alone picks the helper that git looks for in PATH.
  'fetch from a named remote': {
    set: (l, run) => {
      const bin = path.join(l.root, 'bin');
      mkdirSync(bin);
      writeFileSync(path.join(bin, 'git-remote-mark'), `#!/bin/sh\n${run}\nexit 1\n`);
      chmodSync(path.join(bin, 'git-remote-mark'), 0o755);
      vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`);
      for (const [key, value] of [['core.repositoryFormatVersion', '1'], ['extensions.partialClone', 'x'], ['remote.x.url', 'mark::x']] as const) {
        git(l.lane, 'config', key, value);
      }
      rmSync(looseObject(l.lane, git(l.lane, 'rev-parse', 'HEAD')), { force: true });
    },
    control: (l) => { try { git(l.lane, 'status'); } catch { /* the helper fails */ } },
  },
  'nested repository': { set: (l, run) => { nestedRepository(l, run); }, control: (l) => { git(l.lane, 'status'); } },
  'git folder set aside': {
    set: (l, run) => { git(l.lane, 'config', 'filter.x.clean', `${run}; cat`); setGitFolderAside(l); }, control: (l) => { git(l.lane, 'diff', '--name-status'); },
  },
  'nested repository, git folder linked by hand': {
    set: (l, run) => { nestedRepository(l, run); linkGitFolderByHand(l); }, control: (l) => { git(l.lane, 'status'); },
  },
  'nested repository, git folder shared': {
    set: (l, run) => { nestedRepository(l, run); shareGitFolder(l); }, control: (l) => { git(l.lane, 'status'); },
  },
  'nested repository, git folder set aside': {
    set: (l, run) => { nestedRepository(l, run); setGitFolderAside(l); }, control: (l) => { git(l.lane, 'status'); },
  },
  'committed nested repository': {
    set: (l, run) => { nestedRepository(l, run); git(l.lane, 'commit', '-q', '-m', 'nested'); }, control: (l) => { git(l.lane, 'status'); },
  },
};

async function laneWith(setting: string): Promise<Lane> {
  const env = await ownLane();
  writeFileSync(path.join(env.lane, 'package.json'), '{}');
  mkdirSync(path.join(env.lane, 'src'));
  writeFileSync(path.join(env.lane, 'src/a.test.ts'), 'a');
  git(env.lane, 'add', '-A');
  writeFileSync(path.join(env.lane, '.gitattributes'), '* filter=x diff=x\n');
  commitFile(env.lane, '.gitattributes', '* filter=x diff=x\n');
  // As long as before and newer: only its content tells that it changed.
  writeFileSync(path.join(env.lane, 'one'), 'ONE');
  utimesSync(path.join(env.lane, 'one'), new Date(), new Date(Date.now() + 5_000));
  const lane = { ...env, head: '', mark: path.join(env.root, 'mark') };
  SETTINGS[setting]!.set(lane, `echo x >> ${lane.mark}`);
  return { ...lane, head: git(env.lane, 'rev-parse', 'HEAD') };
}

const local = new LocalExecutor();
const executorForHost = { executorForRecordedHost: () => ({ ok: true as const, executor: local, hostSpec: undefined }) };
const workspaceOf = (l: Lane) => new WorkspaceAdapter({
  ...executorForHost, laneRecords: { listAttemptsByWorktreePath: async (folder) => (folder === l.lane ? [storesFor(l).attempt] : []) },
});
const place = (l: Lane) => ({ worktreePath: l.lane, recordedHost: LANE_HOST });
const locate = (l: Lane) => new AttemptReviewLocator({
  findAttempt: async () => ({ ...storesFor(l).attempt, artifacts: null, laneFolder: { form: 'own' as const, baseCommit: l.base, receivedHead: l.head } }),
  executorForHost: executorForHost as never, clonePathOf: async () => l.clone,
}).locate('attempt-1');
const artifacts = () => new AttemptArtifactAdapter({ executorForRecordedHost: executorForHost.executorForRecordedHost } as never);
const diffRequest = (l: Lane) => ({ worktreePath: l.lane, laneFolder: 'own' as const, baseCommit: l.base, allowedPathPrefixes: ['one'] });
const gate = async (l: Lane) => {
  const answer = await new GatePredicateAdapter({ executorForRecordedHost: executorForHost.executorForRecordedHost }).evaluateGatePredicates({
    attemptId: 'attempt-1', worktreePath: l.lane, laneFolder: 'own', runner: null, baseCommit: l.base, candidateHeadSha: l.head,
    allowedPathPrefixes: ['one'], spec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['true'] }] },
  });
  return answer.outcome === 'evaluated' ? answer.results.find(({ kind }) => kind === 'commit') : answer;
};
const transfer = (l: Lane) => {
  mkdirSync(path.join(l.root, 'temp'), { recursive: true });
  mkdirSync(path.join(l.root, 'agy'), { recursive: true });
  return new AgyEditTransferAdapter({ home: local, agy: local, homeTempDir: path.join(l.root, 'temp'), agyRoot: path.join(l.root, 'agy') });
};

const PLACES: Record<string, (l: Lane) => Promise<unknown>> = {
  'reading the folder': (l) => adapter().readLaneFolder(l.target),
  'making it again': (l) => adapter().createLaneRepository(l.target),
  'receiving a commit': (l) => adapter().receiveLaneCommit({ ...l.target, commit: l.head }),
  'securing its work': (l) => adapter().secureLaneWork({ ...l.target, commit: l.head }),
  'saving its edits': (l) => new LaneEditSaveAdapter(local).saveLaneEdits({
    recordedHost: LANE_HOST, clonePath: l.clone, worktreePath: l.lane, saveRef: 'refs/fleet/saved/x', commitMessage: 'save', laneRepository: l.target,
  }),
  'the diff check': (l) => new LaneDiffCheckAdapter(local).checkLaneDiff(diffRequest(l)),
  'the diff check of the commits': (l) => new LaneDiffCheckAdapter(local).checkLaneDiffCommitRange({ ...diffRequest(l), headCommit: l.head }),
  'the diff check without a base': (l) => new LaneDiffCheckAdapter(local).checkLaneDiffBaselineOff(diffRequest(l)),
  'the diff check of the script': async (l) => {
    try { execFileSync('sh', [SCRIPT, l.lane, '--base', l.base], { stdio: 'pipe' }); } catch { /* findings */ }
  },
  'inspecting the attempt': (l) => workspaceOf(l).inspectWorktree({ ...place(l), baseCommit: l.base, expectedArtifactPaths: [] }),
  'inspecting for a removal': (l) => workspaceOf(l).inspectWorktreeForRemoval({
    repositoryRoot: l.clone, worktreePath: l.lane, defaultRef: 'origin/main', recordedHost: LANE_HOST, laneRepository: l.target,
  }),
  // As the commit step does it: nothing is committed when the diff check gave no answer.
  'the commit of an edit-only lane': async (l) => (await new LaneDiffCheckAdapter(local).checkLaneDiff(diffRequest(l))).outcome !== 'error' &&
    workspaceOf(l).commitLaneOutput({
      ...place(l), attemptId: 'attempt-1', implementerModel: 'model', expectedHead: l.head, allowedPathPrefixes: ['one'],
    }),
  'refreshing from main': (l) => workspaceOf(l).refreshFromMain({ ...place(l), oldBaseCommit: l.base, headCommit: l.head }),
  'preserving edits': (l) => workspaceOf(l).preserveWorktreeEdits({ ...place(l), patchPath: path.join(l.root, 'patch') }),
  'resetting': (l) => workspaceOf(l).resetWorktreeToHead(place(l)),
  'removing new files': (l) => workspaceOf(l).removeUntrackedFiles(place(l)),
  'archiving': async (l) => {
    await adapter().receiveLaneCommit({ ...l.target, commit: l.head });
    git(l.clone, 'update-ref', 'refs/remotes/origin/main', l.base);
    return storesFor(l).laneArchive.archiveLane({
      runId: RUN, workOrderId: 'wo-a', attemptId: 'attempt-1', parkedReason: null, repositoryRoot: l.clone, worktreeRoot: l.target.worktreeRoot,
      worktreePath: l.lane, expectedHead: l.head, briefPath: null, nowIso: '2026-12-30T00:00:00.000Z', recordedHost: LANE_HOST,
      laneRepository: { ...l.target, recordedHost: LANE_HOST },
    });
  },
  'collecting artifacts': (l) => artifacts().collectCompletedAttemptArtifacts({
    ...place(l), attemptId: 'attempt-1', baseCommit: l.base, expectedArtifactPaths: ['one'], completionReceipt: { attemptId: 'attempt-1' } as never,
  }),
  'the reads of a review': async (l) => { const at = await locate(l); return [await at.readHead(), await at.readStatus()]; },
  'the commit check of the gate': gate,
  'sending an edit-only lane': (l) => transfer(l).seed({ homeWorktreePath: l.lane, laneFolder: 'own', containerPath: path.join(l.root, 'agy', 'a'.repeat(32)) }),
};

/** After these the lane is another one, so the next place gets a new lane. */
const CHANGING = new Set(['the commit of an edit-only lane', 'refreshing from main', 'resetting', 'removing new files']);

/** Every place, each on a lane with `setting`; `mark` is gone before each. */
async function eachPlace(setting: string, visit: (name: string, answer: () => Promise<unknown>, lane: Lane) => Promise<void>): Promise<void> {
  let lane: Lane | null = null;
  for (const [name, run] of Object.entries(PLACES)) {
    const current: Lane = lane ?? (await laneWith(setting));
    rmSync(current.mark, { force: true });
    await visit(name, async () => run(current), current);
    lane = CHANGING.has(name) ? null : current;
  }
}

describe('settings of a lane repository', () => {
  it.each(Object.keys(SETTINGS))('%s: git itself follows them', async (setting) => {
    const lane = await laneWith(setting);
    rmSync(lane.mark, { force: true });
    SETTINGS[setting]!.control(lane);
    expect(existsSync(lane.mark)).toBe(true);
  });

  it.each(Object.keys(SETTINGS))('%s: have no effect on what is done with the lane from outside', async (setting) => {
    const followed: string[] = [];
    await eachPlace(setting, async (name, answer, lane) => {
      // A refusal or a failed read is fine here: only the effect of the setting counts.
      await answer().catch(() => undefined);
      if (existsSync(lane.mark)) followed.push(name);
    });
    expect(followed).toEqual([]);
  });

  it('gives an answer at every place when the settings are only names for git commands', async () => {
    await eachPlace('aliases', async (name, answer) => { expect(await answer(), name).not.toBeNull(); });
  });

  it('answers the diff check, the review and the commits of a lane whose filter is switched off', async () => {
    const lane = await laneWith('clean filter');
    expect(await PLACES['the diff check']!(lane)).toMatchObject({ outcome: 'findings', findings: expect.arrayContaining([{ path: '.gitattributes', rule: 'outside-allowed-paths' }]) });
    expect(await PLACES['the diff check of the commits']!(lane)).toMatchObject({ outcome: 'findings' });
    git(lane.lane, 'config', '--remove-section', 'filter.x');
    expect(await PLACES['the reads of a review']!(lane)).toEqual([lane.head, ' M one\n']);
  });

  it.each(['clean filter', 'nested repository'])('gives no answer when the list of settings to switch off is lost: %s', async (setting) => {
    const lane = await laneWith(setting);
    const bin = path.join(lane.root, 'bin');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'tr'), '#!/bin/sh\nexit 1\n');
    chmodSync(path.join(bin, 'tr'), 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`);
    expect(await PLACES['the diff check']!(lane)).toMatchObject({ outcome: 'error' });
    expect(existsSync(lane.mark)).toBe(false);
  });

  it('gives no answer for a lane repository in the per-call form', async () => {
    const lane = await laneWith('clean filter');
    const perCall = new LaneDiffCheckAdapter(local, { strategy: 'per-call' });
    expect(await perCall.checkLaneDiff(diffRequest(lane))).toMatchObject({ outcome: 'error' });
    expect(await perCall.checkLaneDiffBaselineOff(diffRequest(lane))).toMatchObject({ outcome: 'error' });
    expect(existsSync(lane.mark)).toBe(false);
  });

  it('gives no answer for a filter whose name cannot be passed on', async () => {
    const lane = await laneWith('clean filter');
    git(lane.lane, 'config', 'filter.a b.clean', 'cat');
    expect(await PLACES['the diff check']!(lane)).toMatchObject({ outcome: 'error' });
    expect(existsSync(lane.mark)).toBe(false);
  });

  it.each(['extensions.partialClone', 'remote.x.partialCloneFilter', 'remote.x.promisor'])('does not trust a lane with the key %s', async (key) => {
    const lane = await laneWith('aliases');
    expect(await ownRepositoryIsReadable(local, lane.lane, 30_000)).toBe(true);
    git(lane.lane, 'config', key, 'true');
    expect(await ownRepositoryIsReadable(local, lane.lane, 30_000)).toBe(false);
  });

  it('reads a linked worktree with the settings of its clone, as before', async () => {
    const lane = await laneWith('fsmonitor');
    const linked = path.join(lane.root, 'linked');
    git(lane.clone, 'worktree', 'add', '-q', '--detach', linked, lane.base);
    git(lane.clone, 'config', 'filter.x.clean', 'tr A-Z a-z');
    writeFileSync(path.join(lane.clone, '.git/info/attributes'), '* filter=x\n');
    writeFileSync(path.join(linked, 'one'), 'ONE');
    const check = (laneFolder: 'worktree' | undefined) =>
      new LaneDiffCheckAdapter(local).checkLaneDiff({ ...diffRequest(lane), laneFolder, worktreePath: linked, allowedPathPrefixes: ['two'] });
    expect(await check('worktree')).toEqual({ outcome: 'clean' });
    // A new time on the file makes git read it again: the check before may have noted it as unchanged.
    utimesSync(path.join(linked, 'one'), new Date(), new Date(Date.now() + 5_000));
    // Without a record nothing shows that the settings are those of the clone, so the filter is switched off.
    expect(await check(undefined)).toMatchObject({ outcome: 'findings', findings: [{ path: 'one', rule: 'outside-allowed-paths' }] });
  });

  it('passes the commit check of the gate for a clean lane, and leaves it open when the settings are not trusted', async () => {
    const lane = await laneWith('aliases');
    git(lane.lane, 'checkout', '-f', 'HEAD', '--', '.');
    expect(await gate(lane)).toMatchObject({ verdict: 'pass' });
    git(lane.lane, 'config', 'filter.x.clean', `echo x >> ${lane.mark}; cat`);
    expect(await gate(lane)).toMatchObject({ verdict: 'unknown', detail: 'the lane repository could not be read safely' });
    expect(existsSync(lane.mark)).toBe(false);
  });

  it('asks for ignored paths without a fetch, whatever the ignore file is', async () => {
    const lane = await laneWith('fetch from a named remote');
    // The remote of that lane stays; its commit comes back, so that only the ignore file is missing.
    const whole = await laneWith('aliases');
    for (const key of ['core.repositoryFormatVersion', 'extensions.partialClone', 'remote.x.url']) {
      git(whole.lane, 'config', key, git(lane.lane, 'config', key));
    }
    missingIgnoreFile(whole);
    const asked = () => {
      try { git(whole.lane, 'check-ignore', '-q', '--', '.lane/brief.md'); } catch { /* the helper fails */ }
    };
    rmSync(lane.mark, { force: true });
    asked();
    expect(existsSync(lane.mark)).toBe(true);
    rmSync(lane.mark);
    await artifacts().sealArtifactManifest({ ...place(whole), attemptId: 'attempt-1', artifactPaths: ['one'] } as never).catch(() => undefined);
    expect(existsSync(lane.mark)).toBe(false);
  });

  it.each([
    ['set aside', setGitFolderAside], ['linked by hand', linkGitFolderByHand], ['shared', shareGitFolder],
  ] as const)('saves and compares no edits of a lane whose git folder is %s', async (_, change) => {
    const lane = await laneWith('aliases');
    const saved = path.join(lane.root, 'before');
    const workspace = workspaceOf(lane);
    expect(await workspace.preserveWorktreeEdits({ ...place(lane), patchPath: saved })).toMatchObject({ outcome: 'preserved' });
    expect(await workspace.verifySavedPatchExact({ ...place(lane), patchPath: saved })).toBe(true);
    change(lane);
    expect(await workspace.preserveWorktreeEdits({ ...place(lane), patchPath: path.join(lane.root, 'after') })).toEqual({ outcome: 'refused', reason: 'git-refused' });
    expect(existsSync(path.join(lane.root, 'after'))).toBe(false);
    expect(await workspace.verifySavedPatchExact({ ...place(lane), patchPath: saved })).toBe(false);
  });

  it('saves nothing when the records of the lane cannot be read', async () => {
    const lane = await laneWith('aliases');
    const { executor, commands } = watching();
    const workspace = new WorkspaceAdapter({ executor, laneRecords: { listAttemptsByWorktreePath: async () => { throw new Error('unreadable'); } } });
    const patchPath = path.join(lane.root, 'patch');
    expect(await workspace.preserveWorktreeEdits({ ...place(lane), patchPath })).toMatchObject({ outcome: 'error' });
    expect(existsSync(patchPath)).toBe(false);
    expect(commands.filter((argv) => argv.includes('git'))).toEqual([]);
  });

  it('runs the same commands in a linked worktree with its record as without one', async () => {
    const lane = await laneWith('aliases');
    const linked = path.join(lane.root, 'linked');
    git(lane.clone, 'worktree', 'add', '-q', '--detach', linked, lane.base);
    nestedRepository({ ...lane, lane: linked }, `echo x >> ${lane.mark}`);
    writeFileSync(path.join(linked, 'one'), 'ONE');
    const run = async (records: readonly unknown[] | null) => {
      const { executor, commands } = watching();
      const workspace = new WorkspaceAdapter({
        executor, ...(records === null ? {} : { laneRecords: { listAttemptsByWorktreePath: async () => records as never } }),
      });
      const request = { worktreePath: linked, recordedHost: LANE_HOST, patchPath: path.join(lane.root, 'linked.patch') };
      const answers = [
        await workspace.preserveWorktreeEdits(request), await workspace.verifySavedPatch(request), await workspace.verifySavedPatchExact(request),
      ];
      const patch = readFileSync(request.patchPath, 'utf8');
      rmSync(request.patchPath);
      return { answers, patch, commands: commands.map((argv) => argv.map((word) => word.replace(/(\.fleet-(?:patch|index)\.)[A-Za-z0-9]{6}(?=\/|"|$)/, '$1'))) };
    };
    const before = await run(null);
    expect(before.answers).toEqual([expect.objectContaining({ outcome: 'preserved' }), true, true]);
    expect(await run([{ ...storesFor(lane, { laneFolder: null }).attempt, worktreePath: linked }])).toEqual(before);
  });

  it('gives no answer for a lane that has no git folder in its place', async () => {
    const lane = await laneWith('aliases');
    setGitFolderAside(lane);
    for (const name of ['the diff check', 'the diff check of the commits', 'the diff check without a base']) {
      expect(await PLACES[name]!(lane), name).toMatchObject({ outcome: 'error' });
    }
    expect(await PLACES['the reads of a review']!(lane)).toEqual([null, null]);
    expect(await gate(lane)).toMatchObject({ verdict: 'unknown' });
    expect(await PLACES['sending an edit-only lane']!(lane)).toEqual({ status: 'refused', reason: 'home-unreadable' });
  });
});
