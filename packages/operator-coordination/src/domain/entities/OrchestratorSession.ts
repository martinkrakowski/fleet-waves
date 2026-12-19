// @generated entity stub — refined for lane O1a.
/**
 * OrchestratorSession is a pure domain aggregate recording which agent CLI is
 * registered as an orchestrator: its kind, model, host, coordinated projects,
 * the web request kinds it may claim, its token scopes, its heartbeat lease
 * and the last time it polled the request mailbox. A record names the token
 * that registered it by id only, never the token or any part of it.
 *
 * It is its own aggregate — never a CoordinationKind — and a record grants
 * nothing: no authorization use case ever reads it. Validation returns a
 * result (`{ success: true, value } | { success: false, error }`), never
 * throws, and never echoes an input value; secret-shaped text is refused.
 * Attached and attentive are derived pure functions of the injected clock,
 * never stored.
 */

import { containsSecretShape, snapshotPlainData, type IsProxy, type PlainDataLimits } from '@fleet/shared';
import {
  ORCHESTRATOR_CLI_KINDS,
  ORCHESTRATOR_REQUEST_KINDS,
  ORCHESTRATOR_SESSION_MAX_SHADOWS_PER_PROJECT,
  ORCHESTRATOR_SESSION_OPTIONAL_KEYS,
  ORCHESTRATOR_SESSION_REQUIRED_KEYS,
  ORCHESTRATOR_SESSION_ROLES,
  ORCHESTRATOR_SESSION_SCOPES,
  ORCHESTRATOR_SESSION_STATUSES,
  ORCHESTRATOR_SESSION_TOPICS,
} from '../orchestrator-session-records.js';
import type {
  OrchestratorCliKind,
  OrchestratorRequestKind,
  OrchestratorSessionRecord,
  OrchestratorSessionRole,
  OrchestratorSessionScope,
  OrchestratorSessionStatus,
  OrchestratorSessionTopic,
} from '../orchestrator-session-records.js';
import { plainArrayCopy } from '../record-input.js';

export const ORCHESTRATOR_SESSION_LEASE_SECONDS = 90; // D6 default lease
export const ORCHESTRATOR_SESSION_MAX_LEASE_SECONDS = 300; // a lease never reaches further past its heartbeat
export const ORCHESTRATOR_ATTENTIVE_WINDOW_SECONDS = 5 * 60; // §3.6 "attentive"
export const ORCHESTRATOR_SESSION_MAX_PROJECTS = 64;
export const ORCHESTRATOR_SESSION_ROLE_SCAN_LIMIT = 100_000;
const ID_MAX_BYTES = 256; // orchestratorId, host, model, each project id
const MAX_VALID_DATE_MS = 8.64e15; // ECMAScript maximum valid date value

/** A token id a session may record: 1–64 safe characters, starting with a letter or digit. */
const TOKEN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const RECORD_KEYS = new Set<string>([
  ...ORCHESTRATOR_SESSION_REQUIRED_KEYS,
  ...ORCHESTRATOR_SESSION_OPTIONAL_KEYS,
]);

/** The original record fields remain required; only `role` and `topics` may be absent. */
const REQUIRED_RECORD_KEYS: readonly string[] = ORCHESTRATOR_SESSION_REQUIRED_KEYS;

export type OrchestratorSessionResult =
  | { readonly success: true; readonly value: OrchestratorSession }
  | { readonly success: false; readonly error: Error };

export class OrchestratorSession {
  private constructor(private readonly record: OrchestratorSessionRecord) {
    // Invariants are validated in create; the record is frozen on the way in.
  }

  /** The only way in; also used to read a stored record. Never throws. */
  static create(input: unknown): OrchestratorSessionResult {
    try {
      return OrchestratorSession.createUnchecked(input);
    } catch {
      return unreadableInputResult();
    }
  }

  /**
   * Body of create. Hostile input (a throwing getter or proxy trap) may throw
   * out of this body; the public wrapper turns that into the fixed failure
   * result, never the exception's message. Only a plain object with exactly
   * the allowed own enumerable string keys is accepted, and every field is
   * read through its own property descriptor so no getter ever runs.
   */
  private static createUnchecked(input: unknown): OrchestratorSessionResult {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      return { success: false, error: new Error('OrchestratorSession requires a record') };
    }
    const inputPrototype = Object.getPrototypeOf(input);
    if (inputPrototype !== Object.prototype && inputPrototype !== null) {
      return { success: false, error: new Error('OrchestratorSession requires a record') };
    }
    const ownKeys = Reflect.ownKeys(input);
    if (ownKeys.length > RECORD_KEYS.size) {
      return { success: false, error: new Error('OrchestratorSession has an unknown key') };
    }
    const recordInput: Record<string, unknown> = {};
    for (const key of ownKeys) {
      if (typeof key !== 'string' || !RECORD_KEYS.has(key)) {
        return { success: false, error: new Error('OrchestratorSession has an unknown key') };
      }
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (descriptor === undefined || !descriptor.enumerable) {
        return { success: false, error: new Error('OrchestratorSession has an unknown key') };
      }
      recordInput[key] = descriptor.value;
    }
    for (const key of REQUIRED_RECORD_KEYS) {
      if (!Object.hasOwn(recordInput, key)) {
        return { success: false, error: new Error('OrchestratorSession has an unknown key') };
      }
    }
    // Default absent role to observer; validate present role.
    const roleValue = Object.hasOwn(recordInput, 'role') ? recordInput.role : 'observer';
    if (
      typeof roleValue !== 'string' ||
      roleValue.length > 16 ||
      !ORCHESTRATOR_SESSION_ROLES.includes(roleValue as OrchestratorSessionRole)
    ) {
      return {
        success: false,
        error: new Error('OrchestratorSession role is not one of primary, shadow, observer'),
      };
    }
    recordInput.role = roleValue;
    // Topics validation: read length once, reject invalid length before copying.
    let topicsLength = 0;
    if (Object.hasOwn(recordInput, 'topics')) {
      const topics = recordInput.topics;
      if (!Array.isArray(topics)) {
        return {
          success: false,
          error: new Error('OrchestratorSession topics must be distinct trigger codes'),
        };
      }
      topicsLength = topics.length;
      if (!Number.isInteger(topicsLength) || topicsLength < 0 || topicsLength > 8) {
        return {
          success: false,
          error: new Error('OrchestratorSession topics must be distinct trigger codes'),
        };
      }
      recordInput.topics = plainArrayCopy(topics, topicsLength);
      // Validate copied topics: holes, non-strings, strings longer than 64,
      // duplicates, and codes outside ORCHESTRATOR_SESSION_TOPICS.
      const topicsError = distinctKindsError(
        'topics',
        recordInput.topics,
        ORCHESTRATOR_SESSION_TOPICS,
        'OrchestratorSession topics must be distinct trigger codes',
      );
      if (topicsError !== null) {
        return { success: false, error: new Error(topicsError) };
      }
    } else {
      // topics absent → default to empty array
      recordInput.topics = [];
    }
    // Array fields are copied by index into fresh plain arrays before any check, and that same copy is
    // validated and stored: an input array with its own iterator or species can then never show the
    // checks one value and store another (Fable, O1a review).
    for (const field of ARRAY_FIELDS) {
      recordInput[field] = plainArrayCopy(recordInput[field]);
    }

    const orchestratorIdError = stringFieldError('orchestratorId', recordInput.orchestratorId, false);
    if (orchestratorIdError !== null) {
      return { success: false, error: new Error(orchestratorIdError) };
    }
    if (!ORCHESTRATOR_CLI_KINDS.includes(recordInput.cliKind as OrchestratorCliKind)) {
      return {
        success: false,
        error: new Error(
          'OrchestratorSession cliKind is not one of claude-code, agy, opencode, codex, conductor, other',
        ),
      };
    }
    const modelError = stringFieldError('model', recordInput.model, true);
    if (modelError !== null) {
      return { success: false, error: new Error(modelError) };
    }
    const hostError = stringFieldError('host', recordInput.host, false);
    if (hostError !== null) {
      return { success: false, error: new Error(hostError) };
    }
    const projectsError = projectsErrorValue(recordInput.projects);
    if (projectsError !== null) {
      return { success: false, error: new Error(projectsError) };
    }
    const claimsError = distinctKindsError(
      'claims',
      recordInput.claims,
      ORCHESTRATOR_REQUEST_KINDS,
      'OrchestratorSession claims must be distinct request kinds',
    );
    if (claimsError !== null) {
      return { success: false, error: new Error(claimsError) };
    }
    const scopesError = distinctKindsError(
      'scopes',
      recordInput.scopes,
      ORCHESTRATOR_SESSION_SCOPES,
      'OrchestratorSession scopes must be distinct session scopes',
    );
    if (scopesError !== null) {
      return { success: false, error: new Error(scopesError) };
    }
    const registeredByTokenId = recordInput.registeredByTokenId;
    if (
      typeof registeredByTokenId !== 'string' ||
      !TOKEN_ID_PATTERN.test(registeredByTokenId)
    ) {
      return {
        success: false,
        error: new Error(
          'OrchestratorSession registeredByTokenId must be a token id of 1 to 64 letters, digits, dot, underscore or hyphen',
        ),
      };
    }
    if (containsSecretShape(registeredByTokenId)) {
      return {
        success: false,
        error: new Error(
          'OrchestratorSession registeredByTokenId contains a secret-shaped value and was refused',
        ),
      };
    }

    const startedAtError = timestampFieldError('startedAtIso', recordInput.startedAtIso, false);
    if (startedAtError !== null) {
      return { success: false, error: new Error(startedAtError) };
    }
    const lastHeartbeatError = timestampFieldError('lastHeartbeatIso', recordInput.lastHeartbeatIso, false);
    if (lastHeartbeatError !== null) {
      return { success: false, error: new Error(lastHeartbeatError) };
    }
    const leaseUntilError = timestampFieldError('leaseUntilIso', recordInput.leaseUntilIso, false);
    if (leaseUntilError !== null) {
      return { success: false, error: new Error(leaseUntilError) };
    }
    const lastPolledError = timestampFieldError(
      'lastPolledRequestsAtIso',
      recordInput.lastPolledRequestsAtIso,
      true,
    );
    if (lastPolledError !== null) {
      return { success: false, error: new Error(lastPolledError) };
    }
    const timesError = timesOrderError(recordInput);
    if (timesError !== null) {
      return { success: false, error: new Error(timesError) };
    }
    if (!ORCHESTRATOR_SESSION_STATUSES.includes(recordInput.status as OrchestratorSessionStatus)) {
      return {
        success: false,
        error: new Error('OrchestratorSession status is not one of active, retired'),
      };
    }

    const projectIds = (recordInput.projects as readonly string[]).slice();
    const claims = (recordInput.claims as readonly OrchestratorRequestKind[])
      .slice()
      .sort((a, b) => a.localeCompare(b));
    const scopes = (recordInput.scopes as readonly OrchestratorSessionScope[])
      .slice()
      .sort((a, b) => a.localeCompare(b));
    const record: OrchestratorSessionRecord = {
      orchestratorId: recordInput.orchestratorId as string,
      cliKind: recordInput.cliKind as OrchestratorCliKind,
      model: recordInput.model === null ? null : (recordInput.model as string),
      host: recordInput.host as string,
      projects: Object.freeze(projectIds),
      claims: Object.freeze(claims),
      scopes: Object.freeze(scopes),
      role: roleValue as OrchestratorSessionRole,
      topics: Object.freeze(
        (recordInput.topics as readonly OrchestratorSessionTopic[]).slice(0, 8),
      ),
      registeredByTokenId: recordInput.registeredByTokenId as string,
      startedAtIso: new Date(recordInput.startedAtIso as string).toISOString(),
      lastHeartbeatIso: new Date(recordInput.lastHeartbeatIso as string).toISOString(),
      leaseUntilIso: new Date(recordInput.leaseUntilIso as string).toISOString(),
      lastPolledRequestsAtIso:
        recordInput.lastPolledRequestsAtIso === null
          ? null
          : new Date(recordInput.lastPolledRequestsAtIso as string).toISOString(),
      status: recordInput.status as OrchestratorSessionStatus,
    };
    return { success: true, value: new OrchestratorSession(Object.freeze(record)) };
  }

  /** Fresh plain record; arrays are fresh copies. */
  toRecord(): OrchestratorSessionRecord {
    return {
      orchestratorId: this.record.orchestratorId,
      cliKind: this.record.cliKind,
      model: this.record.model,
      host: this.record.host,
      projects: Object.freeze(this.record.projects.slice()),
      claims: Object.freeze(this.record.claims.slice()),
      scopes: Object.freeze(this.record.scopes.slice()),
      role: this.record.role as OrchestratorSessionRole,
      topics: Object.freeze((this.record.topics ?? []).slice()),
      registeredByTokenId: this.record.registeredByTokenId,
      startedAtIso: this.record.startedAtIso,
      lastHeartbeatIso: this.record.lastHeartbeatIso,
      leaseUntilIso: this.record.leaseUntilIso,
      lastPolledRequestsAtIso: this.record.lastPolledRequestsAtIso,
      status: this.record.status,
    };
  }

  getId(): string {
    return this.record.orchestratorId;
  }

  getStatus(): OrchestratorSessionStatus {
    return this.record.status;
  }

  getCliKind(): OrchestratorCliKind {
    return this.record.cliKind;
  }

  getClaims(): readonly OrchestratorRequestKind[] {
    return this.record.claims.slice();
  }

  /** True only for a declared request kind this session claims. Status and lease are checked by O2b. */
  canClaim(kind: string): boolean {
    return (
      ORCHESTRATOR_REQUEST_KINDS.includes(kind as OrchestratorRequestKind) &&
      this.record.claims.includes(kind as OrchestratorRequestKind)
    );
  }

  renewLease(
    nowIso: string,
    leaseSeconds: number = ORCHESTRATOR_SESSION_LEASE_SECONDS,
  ): OrchestratorSessionResult {
    try {
      return this.renewLeaseUnchecked(nowIso, leaseSeconds);
    } catch {
      return unreadableInputResult();
    }
  }

  private renewLeaseUnchecked(
    nowIso: string,
    leaseSeconds: number = ORCHESTRATOR_SESSION_LEASE_SECONDS,
  ): OrchestratorSessionResult {
    if (this.record.status === 'retired') {
      return { success: false, error: new Error('OrchestratorSession is retired and cannot renew its lease') };
    }
    if (typeof nowIso !== 'string' || Number.isNaN(Date.parse(nowIso))) {
      return { success: false, error: new Error('OrchestratorSession now must be a valid timestamp') };
    }
    if (
      !Number.isInteger(leaseSeconds) ||
      leaseSeconds < 1 ||
      leaseSeconds > ORCHESTRATOR_SESSION_MAX_LEASE_SECONDS
    ) {
      return { success: false, error: new Error('OrchestratorSession lease must be 1 to 300 seconds') };
    }
    const nowMs = Date.parse(nowIso);
    if (nowMs < Date.parse(this.record.lastHeartbeatIso)) {
      return { success: false, error: new Error('OrchestratorSession heartbeat must not move backwards') };
    }
    const leaseUntilMs = nowMs + leaseSeconds * 1000;
    if (!Number.isFinite(leaseUntilMs) || leaseUntilMs > MAX_VALID_DATE_MS) {
      return { success: false, error: new Error('lease end is out of range') };
    }
    return OrchestratorSession.create({
      ...this.toRecord(),
      lastHeartbeatIso: new Date(nowMs).toISOString(),
      leaseUntilIso: new Date(leaseUntilMs).toISOString(),
    });
  }

  recordRequestsPoll(nowIso: string): OrchestratorSessionResult {
    try {
      return this.recordRequestsPollUnchecked(nowIso);
    } catch {
      return unreadableInputResult();
    }
  }

  private recordRequestsPollUnchecked(nowIso: string): OrchestratorSessionResult {
    if (this.record.status === 'retired') {
      return { success: false, error: new Error('OrchestratorSession is retired and cannot poll') };
    }
    if (typeof nowIso !== 'string' || Number.isNaN(Date.parse(nowIso))) {
      return { success: false, error: new Error('OrchestratorSession now must be a valid timestamp') };
    }
    return OrchestratorSession.create({
      ...this.toRecord(),
      lastPolledRequestsAtIso: new Date(nowIso).toISOString(),
    });
  }

  retire(nowIso: string): OrchestratorSessionResult {
    try {
      return this.retireUnchecked(nowIso);
    } catch {
      return unreadableInputResult();
    }
  }

  private retireUnchecked(nowIso: string): OrchestratorSessionResult {
    if (this.record.status === 'retired') {
      return { success: true, value: this };
    }
    if (typeof nowIso !== 'string' || Number.isNaN(Date.parse(nowIso))) {
      return { success: false, error: new Error('OrchestratorSession now must be a valid timestamp') };
    }
    const nextLeaseMs = Math.min(
      Date.parse(this.record.leaseUntilIso),
      Math.max(Date.parse(nowIso), Date.parse(this.record.lastHeartbeatIso) + 1),
    );
    return OrchestratorSession.create({
      ...this.toRecord(),
      status: 'retired',
      leaseUntilIso: new Date(nextLeaseMs).toISOString(),
    });
  }
}

/**
 * A token id the session may record: 1–64 safe characters, never secret-shaped. Never throws.
 */
export function isOrchestratorTokenId(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_ID_PATTERN.test(value) && !containsSecretShape(value);
}

/** True only when `presentedTokenId` is a valid token id equal to the one that registered the session. */
export function isRegisteredByToken(record: OrchestratorSessionRecord, presentedTokenId: unknown): boolean {
  return isOrchestratorTokenId(presentedTokenId) && presentedTokenId === record.registeredByTokenId;
}

/**
 * Attached: an active session whose lease is still running at `nowIso`.
 * Invalid `nowIso` is never a pass.
 */
export function isOrchestratorAttached(
  record: Pick<OrchestratorSessionRecord, 'status' | 'leaseUntilIso'>,
  nowIso: string,
): boolean {
  if (record.status !== 'active') {
    return false;
  }
  if (typeof nowIso !== 'string' || Number.isNaN(Date.parse(nowIso))) {
    return false;
  }
  return Date.parse(nowIso) < Date.parse(record.leaseUntilIso);
}

/**
 * Attentive: polled the request mailbox within 5 minutes before `nowIso`
 * (0 ≤ now − polled ≤ 300 s). Never polled, or invalid `nowIso`: false.
 * Independent of attached.
 */
export function isOrchestratorAttentive(record: OrchestratorSessionRecord, nowIso: string): boolean {
  if (record.lastPolledRequestsAtIso === null) {
    return false;
  }
  if (typeof nowIso !== 'string' || Number.isNaN(Date.parse(nowIso))) {
    return false;
  }
  const sincePollMs = Date.parse(nowIso) - Date.parse(record.lastPolledRequestsAtIso);
  return sincePollMs >= 0 && sincePollMs <= ORCHESTRATOR_ATTENTIVE_WINDOW_SECONDS * 1000;
}

/**
 * Presence is derived from a validated session and its lease, and is never a
 * stored field. Malformed, non-plain, or hostile input is always absent.
 */
export function peerPresence(record: unknown, nowIso: string): 'present' | 'absent' {
  try {
    const validated = OrchestratorSession.create(record);
    if (!validated.success) {
      return 'absent';
    }
    return isOrchestratorAttached(validated.value.toRecord(), nowIso) ? 'present' : 'absent';
  } catch {
    return 'absent';
  }
}

/**
 * Role admission assessment across existing live sessions.
 *
 * Cost bound: the existing length is read once; at most
 * ORCHESTRATOR_SESSION_ROLE_SCAN_LIMIT elements are inspected, and each
 * inspected session contributes at most ORCHESTRATOR_SESSION_MAX_PROJECTS
 * project ids. The first conflict returns immediately.
 *
 * Invalid candidate roles, clocks, arrays, lengths, elements and session
 * records fail closed. A shadow fails with `shadow-cap`; every other invalid
 * candidate fails with `role-taken`. An observer is admitted, but only after
 * the clock and the existing array's shape and length have been validated.
 *
 * Role comparison is scoped to the candidate role: a primary conflicts only
 * with another live primary, and a shadow consumes only the live-shadow cap.
 */
export function assessPeerRoleAdmission(
  candidate: OrchestratorSessionRecord,
  existing: readonly OrchestratorSessionRecord[],
  nowIso: string,
  isProxy: IsProxy,
): { ok: true } | { ok: false; reason: 'role-taken' | 'shadow-cap' } {
  let failureReason: 'role-taken' | 'shadow-cap' = 'role-taken';
  try {
    const candidateRole = candidate.role;
    failureReason = candidateRole === 'shadow' ? 'shadow-cap' : 'role-taken';

    if (
      candidateRole !== 'primary' &&
      candidateRole !== 'shadow' &&
      candidateRole !== 'observer'
    ) {
      return { ok: false, reason: 'role-taken' };
    }
    if (typeof nowIso !== 'string' || !Number.isFinite(Date.parse(nowIso))) {
      return { ok: false, reason: failureReason };
    }
    if (!Array.isArray(existing)) {
      return { ok: false, reason: failureReason };
    }

    const existingLength = existing.length;
    if (
      !Number.isInteger(existingLength) ||
      existingLength < 0 ||
      existingLength > ORCHESTRATOR_SESSION_ROLE_SCAN_LIMIT
    ) {
      return { ok: false, reason: failureReason };
    }

    if (candidateRole === 'observer') {
      return { ok: true };
    }

    const candidateProjectsValue = candidate.projects;
    if (!Array.isArray(candidateProjectsValue)) {
      return { ok: false, reason: failureReason };
    }
    const candidateProjectCount = candidateProjectsValue.length;
    if (
      !Number.isInteger(candidateProjectCount) ||
      candidateProjectCount < 0 ||
      candidateProjectCount > ORCHESTRATOR_SESSION_MAX_PROJECTS
    ) {
      return { ok: false, reason: failureReason };
    }
    if (candidateProjectCount === 0) {
      return { ok: true };
    }

    const candidateProjectSet = new Set<string>();
    for (let index = 0; index < candidateProjectCount; index += 1) {
      const project = candidateProjectsValue[index];
      if (typeof project !== 'string') {
        return { ok: false, reason: failureReason };
      }
      candidateProjectSet.add(project);
    }

    const liveShadowCounts = new Map<string, number>();
    for (let index = 0; index < existingLength; index += 1) {
      if (!(index in existing)) {
        continue;
      }
      const element = existing[index];
      if (element === undefined) {
        continue;
      }
      const session = snapshotRoleAdmissionSession(element, isProxy);
      if (session === null) {
        return { ok: false, reason: failureReason };
      }

      if (session.orchestratorId === candidate.orchestratorId) {
        continue;
      }
      if (!isOrchestratorAttached(session, nowIso)) {
        continue;
      }
      for (const project of session.projects) {
        if (!candidateProjectSet.has(project)) {
          continue;
        }
        if (candidateRole === 'primary' && session.role === 'primary') {
          return { ok: false, reason: 'role-taken' };
        }
        if (candidateRole === 'shadow' && session.role === 'shadow') {
          const count = (liveShadowCounts.get(project) ?? 0) + 1;
          liveShadowCounts.set(project, count);
          if (count >= ORCHESTRATOR_SESSION_MAX_SHADOWS_PER_PROJECT) {
            return { ok: false, reason: 'shadow-cap' };
          }
        }
      }
    }

    return { ok: true };
  } catch {
    return { ok: false, reason: failureReason };
  }
}

/** Bounds for one stored session entry read during admission. */
const ROLE_ADMISSION_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 3,
  maxKeys: 24,
  maxArrayLength: ORCHESTRATOR_SESSION_MAX_PROJECTS,
  maxNodes: 256,
  maxStringLength: 4096,
});

interface RoleAdmissionSession {
  readonly orchestratorId: string;
  readonly role: OrchestratorSessionRole;
  readonly status: OrchestratorSessionStatus;
  readonly leaseUntilIso: string;
  readonly projects: readonly string[];
}

/**
 * Snapshot only the fields admission needs. Each array length is captured
 * once and copied exactly once, so an input cannot expand after preflight.
 */
function snapshotRoleAdmissionSession(input: unknown, isProxy: IsProxy): RoleAdmissionSession | null {
  // Own data properties only: an inherited value, an accessor, a Proxy (by the injected detector)
  // or an over-large entry is refused, so a prototype-borne record is never read as a session.
  const snapshot = snapshotPlainData(input, isProxy, ROLE_ADMISSION_SNAPSHOT_LIMITS);
  if (
    !snapshot.ok ||
    typeof snapshot.value !== 'object' ||
    snapshot.value === null ||
    Array.isArray(snapshot.value)
  ) {
    return null;
  }
  const source = snapshot.value as Partial<RoleAdmissionSession>;
  if (
    typeof source.orchestratorId !== 'string' ||
    (source.role !== 'primary' && source.role !== 'shadow' && source.role !== 'observer') ||
    (source.status !== 'active' && source.status !== 'retired') ||
    typeof source.leaseUntilIso !== 'string' ||
    !Number.isFinite(Date.parse(source.leaseUntilIso)) ||
    !Array.isArray(source.projects)
  ) {
    return null;
  }
  const projectCount = source.projects.length;
  if (
    !Number.isInteger(projectCount) ||
    projectCount < 0 ||
    projectCount > ORCHESTRATOR_SESSION_MAX_PROJECTS
  ) {
    return null;
  }
  const projects = plainArrayCopy(source.projects, projectCount);
  if (!Array.isArray(projects) || projects.length !== projectCount) {
    return null;
  }
  const seen = new Set<string>();
  for (const project of projects) {
    if (typeof project !== 'string' || seen.has(project)) {
      return null;
    }
    seen.add(project);
  }
  return {
    orchestratorId: source.orchestratorId,
    role: source.role,
    status: source.status,
    leaseUntilIso: source.leaseUntilIso,
    projects,
  };
}

/**
 * Fixed failure result for any unexpected exception while reading hostile
 * input. The exception's own message is never echoed.
 */
function unreadableInputResult(): OrchestratorSessionResult {
  return { success: false, error: new Error('OrchestratorSession input could not be read') };
}

function stringFieldError(field: string, value: unknown, nullOk: boolean): string | null {
  if (nullOk && value === null) {
    return null;
  }
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    new TextEncoder().encode(value).byteLength > ID_MAX_BYTES
  ) {
    return nullOk
      ? `OrchestratorSession ${field} must be null or a non-empty string of at most 256 bytes`
      : `OrchestratorSession ${field} must be a non-empty id of at most 256 bytes`;
  }
  if (containsSecretShape(value)) {
    return `OrchestratorSession ${field} contains a secret-shaped value and was refused`;
  }
  return null;
}

function projectsErrorValue(projects: unknown): string | null {
  if (!Array.isArray(projects)) {
    return 'OrchestratorSession projects must be an array of at most 64 distinct ids';
  }
  if (projects.length > ORCHESTRATOR_SESSION_MAX_PROJECTS) {
    return 'OrchestratorSession projects must be an array of at most 64 distinct ids';
  }
  const seen = new Set<string>();
  for (const project of projects) {
    const error = stringFieldError('projects', project, false);
    if (error !== null) {
      return error;
    }
    if (seen.has(project as string)) {
      return 'OrchestratorSession projects must be an array of at most 64 distinct ids';
    }
    seen.add(project as string);
  }
  return null;
}

const ARRAY_FIELDS: readonly string[] = ['projects', 'claims', 'scopes'];

function distinctKindsError(
  field: string,
  values: unknown,
  allowed: readonly string[],
  message: string,
): string | null {
  if (!Array.isArray(values)) {
    return message;
  }
  const seen = new Set<string>();
  for (const value of values) {
    if (!allowed.includes(value as string) || seen.has(value as string)) {
      return message;
    }
    seen.add(value as string);
  }
  return null;
}

function timestampFieldError(field: string, value: unknown, nullOk: boolean): string | null {
  if (nullOk && value === null) {
    return null;
  }
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    return nullOk
      ? `OrchestratorSession ${field} must be null or a valid timestamp`
      : `OrchestratorSession ${field} must be a valid timestamp`;
  }
  return null;
}

function timesOrderError(input: Record<string, unknown>): string | null {
  const startedAt = Date.parse(input.startedAtIso as string);
  const lastHeartbeat = Date.parse(input.lastHeartbeatIso as string);
  const leaseUntil = Date.parse(input.leaseUntilIso as string);
  if (startedAt > lastHeartbeat || lastHeartbeat >= leaseUntil) {
    return 'OrchestratorSession times must satisfy startedAt <= lastHeartbeat < leaseUntil';
  }
  if (leaseUntil - lastHeartbeat > ORCHESTRATOR_SESSION_MAX_LEASE_SECONDS * 1000) {
    return 'OrchestratorSession lease exceeds 300 seconds past the last heartbeat';
  }
  if (
    input.lastPolledRequestsAtIso !== null &&
    Date.parse(input.lastPolledRequestsAtIso as string) < startedAt
  ) {
    return 'OrchestratorSession lastPolledRequestsAtIso precedes startedAtIso';
  }
  return null;
}
