/**
 * RegisterOrchestratorSessionUseCase implements RegisterOrchestratorSessionPort.
 * It records a new active orchestrator session from a closed registration body,
 * using the injected clock for every time. A session's scopes come only from
 * the presenting token's own scopes, passed separately by the composition
 * root; a body that carries scopes, status or times is refused before anything
 * is stored, and a token holding a scope a session may not hold can never
 * register. A registered session grants nothing.
 */

import {
  OrchestratorSession,
  ORCHESTRATOR_SESSION_LEASE_SECONDS,
  assessPeerRoleAdmission,
  isOrchestratorTokenId,
} from '../../domain/entities/OrchestratorSession.js';
import type { IsProxy } from '@fleet/shared';
import { ORCHESTRATOR_SESSION_SCOPES } from '../../domain/orchestrator-session-records.js';
import { plainArrayCopy } from '../../domain/record-input.js';

import {
  OrchestratorSessionIdentityAlreadyActiveError,
  OrchestratorSessionRevisionConflictError,
  OrchestratorSessionRoleTakenError,
  OrchestratorSessionShadowCapError,
  type OrchestratorSessionRepositoryPort,
} from '../ports/out/OrchestratorSessionRepositoryPort.out-port.js';
import type {
  OrchestratorSessionClock,
  RegisterOrchestratorSessionPort,
  RegisterOrchestratorSessionResult,
} from '../ports/in/RegisterOrchestratorSessionPort.in-port.js';

export interface RegisterOrchestratorSessionDependencies {
  readonly sessionRepo: OrchestratorSessionRepositoryPort;
  readonly clock: OrchestratorSessionClock;
  /**
   * The runtime's Proxy detector for the early admission read; the composition root supplies it.
   * Without one the early read is skipped and the store's own admission, made under its lock at
   * save, is the only check.
   */
  readonly isProxy?: IsProxy;
}

/** The six original registration keys are required; `role` and `topics` are optional. */
const REQUIRED_REGISTRATION_BODY_KEYS: readonly string[] = [
  'orchestratorId',
  'cliKind',
  'model',
  'host',
  'projects',
  'claims',
];

/** The closed body allows exactly these eight keys, never scopes, status or times. */
const ALLOWED_REGISTRATION_BODY_KEYS: readonly string[] = [
  ...REQUIRED_REGISTRATION_BODY_KEYS,
  'role',
  'topics',
];

type RegistrationBodyRead =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly reason: 'record' | 'unknown-key' }
  | { readonly ok: false; readonly reason: 'missing-key'; readonly key: string };

/** Read the closed registration body by descriptor, like the domain reads its records. */
function readClosedRegistrationBody(body: unknown): RegistrationBodyRead {
  try {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return { ok: false, reason: 'record' };
    }
    const prototype = Object.getPrototypeOf(body);
    if (prototype !== Object.prototype && prototype !== null) {
      return { ok: false, reason: 'record' };
    }
    const ownKeys = Reflect.ownKeys(body);
    // Own keys are distinct, so more keys than the closed set means an unknown one.
    if (ownKeys.length > ALLOWED_REGISTRATION_BODY_KEYS.length) {
      return { ok: false, reason: 'unknown-key' };
    }
    const value: Record<string, unknown> = {};
    for (const key of ownKeys) {
      if (typeof key !== 'string' || !ALLOWED_REGISTRATION_BODY_KEYS.includes(key)) {
        return { ok: false, reason: 'unknown-key' };
      }
      const descriptor = Object.getOwnPropertyDescriptor(body, key);
      if (descriptor === undefined || !descriptor.enumerable) {
        return { ok: false, reason: 'unknown-key' };
      }
      if (descriptor.get !== undefined || descriptor.set !== undefined) {
        return { ok: false, reason: 'record' };
      }
      value[key] = descriptor.value;
    }
    // Named from the closed list, never from the input.
    const missing = REQUIRED_REGISTRATION_BODY_KEYS.find((key) => !Object.hasOwn(value, key));
    if (missing !== undefined) {
      return { ok: false, reason: 'missing-key', key: missing };
    }
    return { ok: true, value };
  } catch {
    // A Proxy trap that throws while the body is read is an unreadable record.
    return { ok: false, reason: 'record' };
  }
}

function registrationBodyRefusal(read: Exclude<RegistrationBodyRead, { ok: true }>): string {
  switch (read.reason) {
    case 'record':
      return 'OrchestratorSession registration requires a record';
    case 'unknown-key':
      return 'OrchestratorSession registration has an unknown key';
    case 'missing-key':
      return `OrchestratorSession registration is missing the key ${read.key}`;
  }
}

export class RegisterOrchestratorSessionUseCase implements RegisterOrchestratorSessionPort {
  constructor(private readonly deps?: RegisterOrchestratorSessionDependencies) {}

  async registerOrchestratorSession(
    body: unknown,
    presentedScopes: readonly string[],
    presentedTokenId: string,
  ): Promise<RegisterOrchestratorSessionResult> {
    return this.execute(body, presentedScopes, presentedTokenId);
  }

  async execute(body: unknown, presentedScopes: unknown, presentedTokenId: unknown): Promise<RegisterOrchestratorSessionResult> {
    // Unconfigured is 501 and is checked before any request validation.
    if (!this.deps) {
      throw new Error('Not implemented: RegisterOrchestratorSessionUseCase');
    }

    // 1. The body is a closed plain object with exactly the eight registration keys.
    const read = readClosedRegistrationBody(body);
    if (!read.ok) {
      return {
        outcome: 'refused',
        reason: registrationBodyRefusal(read),
      };
    }
    const bodyRecord = read.value;

    // Topics length validation: read length once, reject invalid length before copying.
    let topics: unknown;
    let projects: unknown;
    let claims: unknown;
    try {
      if (Object.hasOwn(bodyRecord, 'topics')) {
        const submittedTopics = bodyRecord.topics;
        if (!Array.isArray(submittedTopics)) {
          return {
            outcome: 'refused',
            reason: 'OrchestratorSession topics must be distinct trigger codes',
          };
        }
        const topicsLength = submittedTopics.length;
        if (!Number.isInteger(topicsLength) || topicsLength < 0 || topicsLength > 8) {
          return {
            outcome: 'refused',
            reason: 'OrchestratorSession topics must be distinct trigger codes',
          };
        }
        topics = plainArrayCopy(submittedTopics, topicsLength);
      }

      // Every array input is copied by index before any check, and that copy is what is stored.
      projects = plainArrayCopy(bodyRecord.projects);
      claims = plainArrayCopy(bodyRecord.claims);
    } catch {
      return {
        outcome: 'refused',
        reason: 'OrchestratorSession registration requires a record',
      };
    }

    // 2. The presented scopes are the token's own scopes; they come only from here.
    let presentedCopy: unknown;
    try {
      presentedCopy = plainArrayCopy(presentedScopes);
    } catch {
      return {
        outcome: 'refused',
        reason: 'the presenting token\'s scopes could not be read',
      };
    }
    if (!Array.isArray(presentedCopy)) {
      return {
        outcome: 'refused',
        reason: 'the presenting token\'s scopes could not be read',
      };
    }
    for (const scope of presentedCopy) {
      if (!ORCHESTRATOR_SESSION_SCOPES.includes(scope as never)) {
        return {
          outcome: 'refused',
          reason: 'the presenting token holds a scope an orchestrator session may not hold',
        };
      }
    }
    if (!isOrchestratorTokenId(presentedTokenId)) {
      return {
        outcome: 'refused',
        reason: 'the presenting token could not be identified',
      };
    }

    // 3. The clock alone supplies the times; the aggregate validates the full record.
    const nowIso = this.deps.clock.nowIso();
    if (!Number.isFinite(Date.parse(nowIso))) {
      return { outcome: 'refused', reason: 'the clock could not be read' };
    }
    const leaseUntilMs = Date.parse(nowIso) + ORCHESTRATOR_SESSION_LEASE_SECONDS * 1000;
    const createRecord: Record<string, unknown> = {
      orchestratorId: bodyRecord.orchestratorId,
      cliKind: bodyRecord.cliKind,
      model: bodyRecord.model,
      host: bodyRecord.host,
      projects,
      claims,
      scopes: presentedCopy,
      registeredByTokenId: presentedTokenId,
      startedAtIso: nowIso,
      lastHeartbeatIso: nowIso,
      leaseUntilIso: new Date(leaseUntilMs).toISOString(),
      lastPolledRequestsAtIso: null,
      status: 'active',
    };
    if (Object.hasOwn(bodyRecord, 'role')) {
      createRecord.role = bodyRecord.role;
    }
    if (Object.hasOwn(bodyRecord, 'topics')) {
      createRecord.topics = topics;
    }
    const createdResult = OrchestratorSession.create(createRecord);
    if (!createdResult.success) {
      return { outcome: 'refused', reason: createdResult.error.message };
    }
    const sessionRecord = createdResult.value.toRecord();

    // 4. Retired ids are never reused; any existing id refuses.
    const existing = await this.deps.sessionRepo.get(sessionRecord.orchestratorId);
    if (existing !== null) {
      return {
        outcome: 'refused',
        reason: 'an orchestrator session with this id already exists',
      };
    }

    // 5. List all sessions before any observer/role-admission early exit so
    //    registration/observer-list invariants and tests pass.
    const listedSessions = await this.deps.sessionRepo.list();

    // 6. Assess peer role admission against listed sessions.
    const isProxy = this.deps.isProxy;
    const admission =
      isProxy === undefined
        ? ({ ok: true } as const)
        : assessPeerRoleAdmission(
            sessionRecord,
            listedSessions.map((entry) => entry.session),
            nowIso,
            isProxy,
          );
    if (!admission.ok) {
      return { outcome: 'refused', reason: admission.reason };
    }

    // 7. Save at revision 0; a moved revision means another writer claimed the id.
    try {
      const stored = await this.deps.sessionRepo.save(sessionRecord, 0);
      return { outcome: 'registered', session: stored.session, revision: stored.revision };
    } catch (error) {
      if (error instanceof OrchestratorSessionRevisionConflictError) {
        return {
          outcome: 'refused',
          reason: 'an orchestrator session with this id already exists',
        };
      }
      if (error instanceof OrchestratorSessionIdentityAlreadyActiveError) {
        return {
          outcome: 'refused',
          reason: 'an active orchestrator session already exists for this conductor identity',
        };
      }
      if (error instanceof OrchestratorSessionRoleTakenError) {
        return { outcome: 'refused', reason: 'role-taken' };
      }
      if (error instanceof OrchestratorSessionShadowCapError) {
        return { outcome: 'refused', reason: 'shadow-cap' };
      }
      throw error;
    }
  }
}
