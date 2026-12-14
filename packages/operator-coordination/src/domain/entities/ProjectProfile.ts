// @generated entity stub — refined for step 5.
/**
 * ProjectProfile is the aggregate root of one project's private installation
 * references. It records which host is designated to dispatch, which approved
 * policy revision applies and what runners are configured.
 *
 * Two refusals are load-bearing: a profile with no designated dispatcher host
 * cannot dispatch anything, and a profile carrying a credential-shaped field is
 * rejected outright so installation configuration never accumulates secrets.
 */

import { isValidHostName } from '@fleet/shared';
import type {
  ProjectGeneratorStateRecord,
  ProjectGeneratorStateValue,
  ProjectProfileInput,
  ProjectProfileRecord,
} from '../coordination-records.js';

export type {
  AuthorizationConsumptionRecord,
  CoordinationRequestRecord,
  ProjectAttentionSummaryRecord,
  ProjectCloneRecord,
  ProjectGeneratorStateRecord,
  ProjectGeneratorStateValue,
  ProjectProfileInput,
  ProjectProfileRecord,
  ProjectProbeCheckRecord,
  ProjectProbeReceiptRecord,
  ProjectProbeResult,
  RelayAcknowledgementRecord,
} from '../coordination-records.js';

/**
 * Field names that would carry a secret into persisted installation state. Only
 * names are inspected; values are never read, copied or compared.
 */
const FORBIDDEN_FIELD_PATTERN =
  /(token|secret|credential|password|passphrase|api[-_]?key|private[-_]?key|access[-_]?key|authorization|cookie)/i;

const ALLOWED_CLONE_KEYS = new Set(['path', 'worktreeRoot']);
const ALLOWED_PROBE_KEYS = new Set(['probedAtIso', 'probedFrom', 'checks', 'generatorState']);
const ALLOWED_PROBE_CHECK_KEYS = new Set(['name', 'host', 'result', 'detail']);
const ALLOWED_GENERATOR_STATE_KEYS = new Set(['state', 'generatorVersion', 'pinnedVersion']);
const GENERATOR_STATES: readonly ProjectGeneratorStateValue[] = [
  'provisioned',
  'provisioned-legacy',
  'adopting',
  'none',
];
/** A version is an exact version: digits first, never a free-form token. */
const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-(?:alpha|beta|rc|next|canary)(?:\.[0-9]+)*)?$/;

/** One configured capability: supported, explicitly unsupported, or not known. */
export type CapabilityStatus = 'supported' | 'missing' | 'unknown';

export class ProjectProfile {
  private constructor(private readonly record: ProjectProfileRecord) {
    // Invariants are validated in fromRecord.
  }

  static fromRecord(record: ProjectProfileInput): ProjectProfile {
    if (typeof record !== 'object' || record === null) {
      throw new Error('ProjectProfile requires a record');
    }
    for (const field of [
      'projectId',
      'displayName',
      'repository',
      'designatedDispatcherHost',
      'policyRevision',
      'updatedAtIso',
    ] as const) {
      const value = record[field];
      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`ProjectProfile requires a non-empty ${field}`);
      }
    }
    for (const key of Object.keys(record)) {
      if (FORBIDDEN_FIELD_PATTERN.test(key)) {
        throw new Error(`ProjectProfile must not carry a credential field: ${key}`);
      }
    }
    if (!Number.isInteger(record.maxConcurrentLanes) || record.maxConcurrentLanes < 1) {
      throw new Error('ProjectProfile requires a positive integer maxConcurrentLanes');
    }
    if (!Number.isInteger(record.revision) || record.revision < 0) {
      throw new Error('ProjectProfile requires a non-negative integer revision');
    }
    const capabilities = ProjectProfile.readCapabilities(record.runnerCapabilities);
    const status = record.status ?? 'active';
    if (status !== 'active' && status !== 'retired') {
      throw new Error('ProjectProfile requires status active or retired');
    }
    const defaultBranch = record.defaultBranch ?? null;
    if (defaultBranch !== null && !isValidBranchName(defaultBranch)) {
      throw new Error('ProjectProfile requires defaultBranch to be null or a non-empty branch name');
    }
    const allowFreeSeats = record.allowFreeSeats ?? false;
    if (typeof allowFreeSeats !== 'boolean') {
      throw new Error('ProjectProfile requires allowFreeSeats to be a boolean');
    }
    const clones = ProjectProfile.readClones(record.clones);
    const gateProcedures = ProjectProfile.readGateProcedures(record.gateProcedures);
    const defaultAllowedPathPrefixes = ProjectProfile.readAllowedPathPrefixes(
      record.defaultAllowedPathPrefixes,
    );
    const lastProbe = ProjectProfile.readLastProbe(record.lastProbe);
    return new ProjectProfile({
      ...record,
      runnerCapabilities: capabilities,
      status,
      defaultBranch,
      allowFreeSeats,
      clones,
      gateProcedures,
      defaultAllowedPathPrefixes,
      lastProbe,
    });
  }

  private static readClones(
    clones: ProjectProfileInput['clones'],
  ): Readonly<Record<string, { readonly path: string; readonly worktreeRoot: string }>> {
    const empty = clones === undefined;
    const source = empty ? {} : clones;
    if (typeof source !== 'object' || source === null || Array.isArray(source)) {
      throw new Error('ProjectProfile requires a clones map');
    }
    const copy: Record<string, { readonly path: string; readonly worktreeRoot: string }> = {};
    for (const [key, clone] of Object.entries(source)) {
      if (!isValidHostName(key) || FORBIDDEN_FIELD_PATTERN.test(key)) {
        throw new Error(`ProjectProfile clone host name is invalid: ${key}`);
      }
      if (typeof clone !== 'object' || clone === null || Array.isArray(clone)) {
        throw new Error(`ProjectProfile clone ${key} requires normalised absolute paths`);
      }
      for (const cloneKey of Object.keys(clone)) {
        if (!ALLOWED_CLONE_KEYS.has(cloneKey)) {
          throw new Error(`ProjectProfile clone ${key} carries only path and worktreeRoot`);
        }
      }
      const { path: clonePath, worktreeRoot } = clone as {
        path?: unknown;
        worktreeRoot?: unknown;
      };
      if (!isNormalisedAbsolutePath(clonePath) || !isNormalisedAbsolutePath(worktreeRoot)) {
        throw new Error(`ProjectProfile clone ${key} requires normalised absolute paths`);
      }
      if (worktreeRoot === clonePath || worktreeRoot.startsWith(clonePath + '/')) {
        throw new Error(`ProjectProfile clone ${key} worktreeRoot must be outside the clone`);
      }
      Object.defineProperty(copy, key, {
        value: { path: clonePath, worktreeRoot },
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return Object.freeze(copy);
  }

  private static readGateProcedures(gateProcedures: ProjectProfileInput['gateProcedures']): readonly string[] {
    const names = gateProcedures ?? [];
    if (!Array.isArray(names)) {
      throw new Error('ProjectProfile requires gateProcedures to be unique non-empty names');
    }
    for (const name of names) {
      if (typeof name !== 'string' || name.trim().length === 0) {
        throw new Error('ProjectProfile requires gateProcedures to be unique non-empty names');
      }
    }
    if (new Set(names).size !== names.length) {
      throw new Error('ProjectProfile requires gateProcedures to be unique non-empty names');
    }
    return Object.freeze([...names]);
  }

  private static readAllowedPathPrefixes(
    defaultAllowedPathPrefixes: ProjectProfileInput['defaultAllowedPathPrefixes'],
  ): readonly string[] {
    const prefixes = defaultAllowedPathPrefixes ?? [];
    if (!Array.isArray(prefixes)) {
      throw new Error('ProjectProfile requires defaultAllowedPathPrefixes to be relative paths without ..');
    }
    for (const prefix of prefixes) {
      if (
        typeof prefix !== 'string' ||
        prefix.trim().length === 0 ||
        prefix.startsWith('/') ||
        hasDotDotSegment(prefix)
      ) {
        throw new Error('ProjectProfile requires defaultAllowedPathPrefixes to be relative paths without ..');
      }
    }
    return Object.freeze([...prefixes]);
  }

  private static readLastProbe(
    lastProbe: ProjectProfileInput['lastProbe'],
  ): ProjectProfileRecord['lastProbe'] {
    if (lastProbe === undefined || lastProbe === null) {
      return null;
    }
    const probe = lastProbe;
    const isProbe =
      typeof probe === 'object' &&
      !Array.isArray(probe) &&
      Object.keys(probe).every((key) => ALLOWED_PROBE_KEYS.has(key)) &&
      typeof probe.probedAtIso === 'string' &&
      probe.probedAtIso.trim().length > 0 &&
      typeof probe.probedFrom === 'string' &&
      isValidHostName(probe.probedFrom) &&
      Array.isArray(probe.checks);
    if (!isProbe) {
      throw new Error('ProjectProfile requires lastProbe to be null or a probe receipt');
    }
    const checks = probe.checks.map((check) => {
      const validCheck =
        typeof check === 'object' &&
        check !== null &&
        !Array.isArray(check) &&
        Object.keys(check).every((key) => ALLOWED_PROBE_CHECK_KEYS.has(key)) &&
        typeof check.name === 'string' &&
        check.name.trim().length > 0 &&
        (check.host === null || (typeof check.host === 'string' && isValidHostName(check.host))) &&
        (check.result === 'pass' || check.result === 'fail' || check.result === 'unknown') &&
        typeof check.detail === 'string';
      if (!validCheck) {
        throw new Error('ProjectProfile requires lastProbe to be null or a probe receipt');
      }
      return {
        name: check.name,
        host: check.host,
        result: check.result,
        detail: check.detail,
      };
    });
    const generatorState = ProjectProfile.readGeneratorState(probe.generatorState);
    return {
      probedAtIso: probe.probedAtIso,
      probedFrom: probe.probedFrom,
      checks,
      ...(generatorState === undefined ? {} : { generatorState }),
    };
  }

  /**
   * The generator state of a probe receipt, when the probe recorded one.
   * Absent is a receipt written before this field existed and stays valid.
   */
  private static readGeneratorState(value: unknown): ProjectGeneratorStateRecord | undefined {
    if (value === undefined) {
      return undefined;
    }
    const record = value as Record<string, unknown>;
    const valid =
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      Object.keys(record).every((key) => ALLOWED_GENERATOR_STATE_KEYS.has(key)) &&
      typeof record.state === 'string' &&
      GENERATOR_STATES.includes(record.state as ProjectGeneratorStateValue) &&
      isVersionOrNull(record.generatorVersion) &&
      isVersionOrNull(record.pinnedVersion);
    if (!valid) {
      throw new Error('ProjectProfile requires lastProbe to be null or a probe receipt');
    }
    return {
      state: record.state as ProjectGeneratorStateValue,
      generatorVersion: record.generatorVersion as string | null,
      pinnedVersion: record.pinnedVersion as string | null,
    };
  }

  private static readCapabilities(
    capabilities: Readonly<Record<string, boolean | string>>,
  ): Readonly<Record<string, boolean | string>> {
    if (typeof capabilities !== 'object' || capabilities === null) {
      throw new Error('ProjectProfile requires a runnerCapabilities map');
    }
    const copy: Record<string, boolean | string> = {};
    for (const [name, value] of Object.entries(capabilities)) {
      if (name.trim().length === 0) {
        throw new Error('ProjectProfile requires a non-empty runner capability name');
      }
      if (FORBIDDEN_FIELD_PATTERN.test(name)) {
        throw new Error(`ProjectProfile must not carry a credential capability: ${name}`);
      }
      if (typeof value !== 'boolean' && typeof value !== 'string') {
        throw new Error(`Runner capability ${name} must be a boolean or a string`);
      }
      copy[name] = value;
    }
    return Object.freeze(copy);
  }

  getId(): string {
    return this.record.projectId;
  }

  toRecord(): ProjectProfileRecord {
    return {
      ...this.record,
      runnerCapabilities: { ...this.record.runnerCapabilities },
      clones: Object.fromEntries(
        Object.entries(this.record.clones).map(([key, clone]) => [
          key,
          { path: clone.path, worktreeRoot: clone.worktreeRoot },
        ]),
      ),
      gateProcedures: [...this.record.gateProcedures],
      defaultAllowedPathPrefixes: [...this.record.defaultAllowedPathPrefixes],
      lastProbe:
        this.record.lastProbe === null
          ? null
          : {
              probedAtIso: this.record.lastProbe.probedAtIso,
              probedFrom: this.record.lastProbe.probedFrom,
              checks: this.record.lastProbe.checks.map((check) => ({
                name: check.name,
                host: check.host,
                result: check.result,
                detail: check.detail,
              })),
              ...(this.record.lastProbe.generatorState === undefined
                ? {}
                : { generatorState: { ...this.record.lastProbe.generatorState } }),
            },
    };
  }

  getDispatcherHost(): string {
    return this.record.designatedDispatcherHost;
  }

  getStatus(): 'active' | 'retired' {
    return this.record.status;
  }

  isActive(): boolean {
    return this.record.status === 'active';
  }

  getClones(): Readonly<Record<string, { readonly path: string; readonly worktreeRoot: string }>> {
    return Object.fromEntries(
      Object.entries(this.record.clones).map(([key, clone]) => [
        key,
        { path: clone.path, worktreeRoot: clone.worktreeRoot },
      ]),
    );
  }

  getGateProcedures(): readonly string[] {
    return [...this.record.gateProcedures];
  }

  getPolicyRevision(): string {
    return this.record.policyRevision;
  }

  /** True only when the operator set `allowFreeSeats`; absent reads as false. */
  allowsFreeSeats(): boolean {
    return this.record.allowFreeSeats === true;
  }

  getMaxConcurrentLanes(): number {
    return this.record.maxConcurrentLanes;
  }

  getRevision(): number {
    return this.record.revision;
  }

  /**
   * A missing entry is an explicit unknown, not a capability; only a recorded
   * `true` satisfies a requirement.
   */
  classifyCapability(capability: string): CapabilityStatus {
    const value = this.record.runnerCapabilities[capability];
    if (typeof value === 'boolean') {
      return value ? 'supported' : 'missing';
    }
    return 'unknown';
  }

  supportsCapability(capability: string): boolean {
    return this.classifyCapability(capability) === 'supported';
  }

  /** Optimistic concurrency: profile revisions only move forward. */
  nextRevision(): number {
    return this.record.revision + 1;
  }
}

/**
 * True when `value` starts with `/` and every segment after the leading slash
 * is non-empty and neither `.` nor `..`.
 */
function isNormalisedAbsolutePath(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('/')) {
    return false;
  }
  const segments = value.split('/').slice(1);
  return (
    segments.length > 0 &&
    segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
  );
}

/** A version is a short token; null is the only other accepted value. */
function isVersionOrNull(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && VERSION_PATTERN.test(value));
}

/** True when a path contains a `..` path segment. */
function hasDotDotSegment(value: string): boolean {
  return value.split('/').includes('..');
}

const BRANCH_NAME_PATTERN = /^[A-Za-z0-9._/-]{1,200}$/;

function isValidBranchName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    BRANCH_NAME_PATTERN.test(value) &&
    !value.startsWith('-') &&
    !value.startsWith('/') &&
    !value.endsWith('/') &&
    !value.endsWith('.lock') &&
    !value.includes('..') &&
    !value.includes('//')
  );
}
