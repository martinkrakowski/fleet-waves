/**
 * ArchiveBundleAdapter implements ArchiveBundlePort over an injected
 * CommandExecutorPort resolved per recorded host: `git bundle create`
 * (`--glob=refs/archive/*` minus the default branch, so only unpublished
 * commits), `git bundle verify`, and `mkdir`, `mv`, `ls`, `rm` as explicit
 * argv, never a shell. File names are plain (`[A-Za-z0-9._-]`) and the
 * destination is an absolute path with no `..`, checked before any command.
 * Every failure is a typed value; an executor that throws is a failed step.
 */

import type {
  ArchiveBundlePort,
  ArchiveBundleStepResult,
  DeleteArchiveBundleRequest,
  DiscardArchivePartialRequest,
  ListArchiveBundlesRequest,
  ListArchiveBundlesResult,
  PublishArchiveBundleRequest,
  VerifyArchivePartialRequest,
  VerifyArchivePartialResult,
  WriteArchivePartialRequest,
  WriteArchivePartialResult,
} from '../../application/ports/out/ArchiveBundlePort.out-port.js';
import type {
  CommandExecutorPort,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRunnerRecord } from '../../domain/execution-records.js';
import type { ExecutorForRecordedHostResult } from './ExecutorForHost.helper.js';

export interface ArchiveBundleAdapterOptions {
  readonly executorForRecordedHost: (
    recorded: AttemptRunnerRecord | null | undefined,
  ) => ExecutorForRecordedHostResult;
}

const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const REF_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const TIMEOUT_MS = 120_000;
const MAX_BUFFER = 1_048_576;
const GIT = [
  'env',
  'GIT_ALLOW_PROTOCOL=none',
  'GIT_TERMINAL_PROMPT=0',
  'git',
  '--no-optional-locks',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
] as const;

function isDir(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith('/') &&
    value.length <= 4096 &&
    !value.includes('\0') &&
    !value.split('/').includes('..')
  );
}

function answered(result: CommandRunResult): boolean {
  return result.exitCode !== null && result.error === undefined;
}

export class ArchiveBundleAdapter implements ArchiveBundlePort {
  constructor(private readonly options: ArchiveBundleAdapterOptions) {}

  private executor(host: AttemptRunnerRecord): CommandExecutorPort | null {
    try {
      const resolved = this.options.executorForRecordedHost(host);
      return resolved.ok ? resolved.executor : null;
    } catch {
      return null;
    }
  }

  private async run(executor: CommandExecutorPort, argv: readonly string[]): Promise<CommandRunResult> {
    try {
      return await executor.run(argv, { timeoutMs: TIMEOUT_MS, maxBufferBytes: MAX_BUFFER });
    } catch {
      return { signal: null, stdout: '', stderr: '', exitCode: null, error: 'executor-threw' };
    }
  }

  async writePartial(request: WriteArchivePartialRequest): Promise<WriteArchivePartialResult> {
    if (
      !isDir(request.repositoryRoot) ||
      !isDir(request.destinationDir) ||
      !FILE_NAME.test(request.partialName) ||
      !request.partialName.endsWith('.partial') ||
      !REF_NAME.test(request.defaultRef)
    ) {
      return { outcome: 'failed', reason: 'invalid-request' };
    }
    const executor = this.executor(request.recordedHost);
    if (executor === null) {
      return { outcome: 'failed', reason: 'no-executor' };
    }
    const refs = await this.run(executor, [
      ...GIT, '-C', request.repositoryRoot, 'for-each-ref', '--format=%(refname)', 'refs/archive/',
    ]);
    if (!answered(refs) || refs.exitCode !== 0) {
      return { outcome: 'failed', reason: 'list-refs' };
    }
    if (refs.stdout.trim() === '') {
      return { outcome: 'nothing-to-bundle' };
    }
    const mkdir = await this.run(executor, ['mkdir', '-p', '--', request.destinationDir]);
    if (!answered(mkdir) || mkdir.exitCode !== 0) {
      return { outcome: 'failed', reason: 'mkdir' };
    }
    const target = `${request.destinationDir.replace(/\/+$/, '')}/${request.partialName}`;
    const created = await this.run(executor, [
      ...GIT, '-C', request.repositoryRoot, 'bundle', 'create', target,
      '--glob=refs/archive/*', `^${request.defaultRef}`,
    ]);
    if (answered(created) && created.exitCode === 0) {
      return { outcome: 'written' };
    }
    if (answered(created) && /empty bundle/i.test(created.stderr)) {
      // Every archived commit has since reached the default branch.
      return { outcome: 'nothing-to-bundle' };
    }
    return { outcome: 'failed', reason: 'bundle-create' };
  }

  async verifyPartial(request: VerifyArchivePartialRequest): Promise<VerifyArchivePartialResult> {
    if (
      !isDir(request.repositoryRoot) ||
      !isDir(request.destinationDir) ||
      !FILE_NAME.test(request.partialName)
    ) {
      return { outcome: 'unknown', reason: 'invalid-request' };
    }
    const executor = this.executor(request.recordedHost);
    if (executor === null) {
      return { outcome: 'unknown', reason: 'no-executor' };
    }
    const target = `${request.destinationDir.replace(/\/+$/, '')}/${request.partialName}`;
    const verify = await this.run(executor, [...GIT, '-C', request.repositoryRoot, 'bundle', 'verify', target]);
    if (!answered(verify)) {
      return { outcome: 'unknown', reason: 'bundle-verify-unanswered' };
    }
    return verify.exitCode === 0 ? { outcome: 'verified' } : { outcome: 'invalid' };
  }

  async publish(request: PublishArchiveBundleRequest): Promise<ArchiveBundleStepResult> {
    if (
      !isDir(request.destinationDir) ||
      !FILE_NAME.test(request.partialName) ||
      !FILE_NAME.test(request.finalName) ||
      !request.finalName.endsWith('.bundle')
    ) {
      return { outcome: 'failed', reason: 'invalid-request' };
    }
    const executor = this.executor(request.recordedHost);
    if (executor === null) {
      return { outcome: 'failed', reason: 'no-executor' };
    }
    const dir = request.destinationDir.replace(/\/+$/, '');
    const moved = await this.run(executor, ['mv', '-n', '--', `${dir}/${request.partialName}`, `${dir}/${request.finalName}`]);
    if (!answered(moved) || moved.exitCode !== 0) {
      return { outcome: 'failed', reason: 'mv' };
    }
    // `mv -n` skips an existing destination and still exits 0: the partial must be GONE.
    const left = await this.run(executor, ['test', '-e', `${dir}/${request.partialName}`]);
    if (!answered(left) || left.exitCode !== 1) {
      return { outcome: 'failed', reason: 'destination-exists' };
    }
    return { outcome: 'done' };
  }

  async discardPartial(request: DiscardArchivePartialRequest): Promise<ArchiveBundleStepResult> {
    if (!isDir(request.destinationDir) || !FILE_NAME.test(request.partialName) || !request.partialName.endsWith('.partial')) {
      return { outcome: 'failed', reason: 'invalid-request' };
    }
    const executor = this.executor(request.recordedHost);
    if (executor === null) {
      return { outcome: 'failed', reason: 'no-executor' };
    }
    const removed = await this.run(executor, ['rm', '-f', '--', `${request.destinationDir.replace(/\/+$/, '')}/${request.partialName}`]);
    return answered(removed) && removed.exitCode === 0 ? { outcome: 'done' } : { outcome: 'failed', reason: 'rm' };
  }

  async listBundles(request: ListArchiveBundlesRequest): Promise<ListArchiveBundlesResult> {
    if (!isDir(request.destinationDir)) {
      return { outcome: 'unknown', reason: 'invalid-request' };
    }
    const executor = this.executor(request.recordedHost);
    if (executor === null) {
      return { outcome: 'unknown', reason: 'no-executor' };
    }
    const listed = await this.run(executor, ['ls', '-1', '--', request.destinationDir]);
    if (!answered(listed) || listed.exitCode !== 0) {
      return { outcome: 'unknown', reason: 'ls' };
    }
    return { outcome: 'listed', names: listed.stdout.split('\n').filter((name) => name !== '') };
  }

  async deleteBundle(request: DeleteArchiveBundleRequest): Promise<ArchiveBundleStepResult> {
    if (!isDir(request.destinationDir) || !FILE_NAME.test(request.name) || !request.name.endsWith('.bundle')) {
      return { outcome: 'failed', reason: 'invalid-request' };
    }
    const executor = this.executor(request.recordedHost);
    if (executor === null) {
      return { outcome: 'failed', reason: 'no-executor' };
    }
    const removed = await this.run(executor, ['rm', '-f', '--', `${request.destinationDir.replace(/\/+$/, '')}/${request.name}`]);
    return answered(removed) && removed.exitCode === 0 ? { outcome: 'done' } : { outcome: 'failed', reason: 'rm' };
  }
}
