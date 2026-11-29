/**
 * CreateOrganizationUseCase creates one organisation after consulting the
 * FC3K outside-tenant admission gate. Pure application code: no filesystem,
 * subprocess, network or vendor import; no clock and no randomness.
 *
 * Execution order: the untrusted input is validated and snapshot once
 * through `validateOrganizationRecord` (O(1): one bounded snapshot pass over
 * at most 6 allowed keys plus one fixed field-check pass, zero getter and
 * zero Proxy trap runs) before any gate reader or repository call. Creating
 * `DEFAULT_ORGANIZATION_ID` bypasses the gate entirely and never calls the
 * reader. Any other id reads `AdmissionGateReaderPort` exactly once per call
 * (never cached) and decides through the pure `decideOutsideTenantAdmission`
 * before any repository call, so every gate, input and duplicate refusal is
 * a typed result with zero repository calls (including no `findOrganization`).
 *
 * Hostile-input rule: null, undefined, primitives, arrays, array holes,
 * array-likes, non-plain prototypes, getters (never invoked), Proxies (via
 * the injected detector), oversized strings and prototype-polluting keys are
 * each a typed refusal, never a throw and never a pass. No rejected value or
 * key text is ever echoed or stringified into a refusal.
 */

import type { IsProxy } from '@fleet/shared';

import { decideOutsideTenantAdmission, type AdmissionDecision } from '../../domain/admission.js';
import {
  DEFAULT_ORGANIZATION_ID,
  validateOrganizationRecord,
} from '../../domain/entities/Organization.js';
import type { OrganizationRepositoryPort } from '../ports/out/OrganizationRepositoryPort.out-port.js';
import type { AdmissionGateReaderPort } from '../ports/out/AdmissionGateReaderPort.out-port.js';
import type {
  CreateOrganizationOutcome,
} from '../ports/in/CreateOrganizationPort.in-port.js';

export interface CreateOrganizationDependencies {
  readonly organizationRepository: OrganizationRepositoryPort;
  readonly admissionGateReader: AdmissionGateReaderPort;
  readonly isProxy?: IsProxy;
}

/** A minimal local type for the FC3K decider, so no pre-FC3K typing blocks the call. */
type AdmissionDecider = (
  organizationId: unknown,
  gate: unknown,
  isProxy?: IsProxy,
) => AdmissionDecision;

const decide: AdmissionDecider = decideOutsideTenantAdmission;

export class CreateOrganizationUseCase {
  private readonly deps: CreateOrganizationDependencies;

  constructor(deps: CreateOrganizationDependencies) {
    this.deps = deps;
  }

  /**
   * Create one organisation. Never throws on domain, input or gate failures:
   * every failure is a typed refusal. Cost bound: O(1) apart from the one
   * repository write.
   */
  async createOrganization(input: unknown): Promise<CreateOrganizationOutcome> {
    // 1. Validate and snapshot the input once, before any gate or repository call.
    const validated = validateOrganizationRecord(input, this.deps.isProxy);
    if (!validated.ok) {
      return { status: 'refused', reason: 'invalid-organization' };
    }
    const record = validated.value;

    // 2. The default organisation bypasses the admission gate entirely.
    if (record.organizationId !== DEFAULT_ORGANIZATION_ID) {
      // 3. Read the admission gate exactly once, never cached.
      // The reader is an injected dependency, not hostile input, so reading
      // its `read` method by optional chaining is safe and never runs a getter.
      const read =
        this.deps.admissionGateReader == null
          ? undefined
          : (this.deps.admissionGateReader as { read?: unknown }).read;
      if (typeof read !== 'function') {
        return { status: 'refused', reason: 'gate-unreadable' };
      }
      let rawGate: unknown;
      try {
        const called = Reflect.apply(read, this.deps.admissionGateReader, []);
        // Await only a real promise: resolving a non-promise would do a
        // `then` lookup on the returned value and could run a Proxy trap.
        rawGate = called instanceof Promise ? await called : called;
      } catch {
        return { status: 'refused', reason: 'gate-unreadable' };
      }
      if (rawGate === null || rawGate === undefined) {
        return { status: 'refused', reason: 'gate-unreadable' };
      }
      // 4. Decide on the raw gate; the decider snapshots it itself.
      const decision = decide(record.organizationId, rawGate, this.deps.isProxy ?? (() => false));
      if (!decision.admitted) {
        if (decision.reason === 'gate-closed') {
          return { status: 'refused', reason: 'gate-closed' };
        }
        return { status: 'refused', reason: 'gate-invalid', gateReason: decision.reason };
      }
    }

    // 5. Persist; only the default organisation or an admitted one reaches here.
    let outcome: Awaited<ReturnType<OrganizationRepositoryPort['createOrganization']>>;
    try {
      outcome = await this.deps.organizationRepository.createOrganization(record);
    } catch {
      return { status: 'refused', reason: 'invalid-organization' };
    }
    if (outcome.status === 'saved') {
      return { status: 'created', record: outcome.record, revision: outcome.revision };
    }
    if (outcome.reason === 'already-exists') {
      return { status: 'refused', reason: 'already-exists' };
    }
    return { status: 'refused', reason: 'invalid-organization' };
  }
}
