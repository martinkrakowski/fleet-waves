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
  readonly isProxy: IsProxy;
}

/** A minimal local type for the FC3K decider, so no pre-FC3K typing blocks the call. */
type AdmissionDecider = (
  organizationId: unknown,
  gate: unknown,
  isProxy?: IsProxy,
) => AdmissionDecision;

const decide: AdmissionDecider = decideOutsideTenantAdmission;

/**
 * Whether the gate-read value is a promise (or promise-like) from any realm
 * that must be awaited before deciding, so a rejection becomes
 * `gate-unreadable` instead of the value leaking into the decider.
 *
 * The check never invokes a getter and never runs a Proxy trap:
 * - the caller consults the injected `isProxy` detector first, so a Proxy is
 *   never probed at all and falls through to the decider, whose own snapshot
 *   refuses it;
 * - `then` is inspected by property descriptor, never by reading the
 *   property, so an accessor `then` is seen as an accessor, the value is
 *   not awaited and the getter is never invoked.
 *
 * Callable thenables count: JavaScript promise assimilation accepts any
 * function carrying a `then` data slot, so a rejected callable thenable must
 * be awaited (and surface as `gate-unreadable`) exactly like an object
 * promise-like, never leaked into the decider as `gate-invalid`.
 *
 * Cost bound: O(1) — at most one descriptor probe per prototype link of a
 * bounded plain object chain.
 */
const MAX_PROTOTYPE_DEPTH = 8;

function isAwaitablePromise(value: unknown, isProxy: IsProxy): boolean {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return false;
  }
  // Promise-like: `then` must be a function held in a data slot (own or
  // inherited, which also covers a cross-realm `Promise` whose `then` lives
  // on its own realm's `Promise.prototype`); an accessor `then` is refused
  // by the decider instead and is never read, let alone invoked.
  let cursor: object | null = value;
  for (let depth = 0; cursor !== null; depth += 1) {
    // Fixed bound: a chain longer than any real promise or plain gate is not
    // awaited and is refused by the decider.
    if (depth >= MAX_PROTOTYPE_DEPTH) {
      return false;
    }
    // A Proxy anywhere on the chain is never probed: it is not awaited and
    // the decider's own snapshot refuses it.
    if (isProxy(cursor)) {
      return false;
    }
    const thenSlot = Object.getOwnPropertyDescriptor(cursor, 'then');
    if (thenSlot !== undefined) {
      return thenSlot.get === undefined && thenSlot.set === undefined && typeof thenSlot.value === 'function';
    }
    if (cursor === Object.prototype) {
      return false;
    }
    cursor = Object.getPrototypeOf(cursor) as object | null;
  }
  return false;
}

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
        // Await a promise from any realm (or a promise-like, callable or
        // not): resolving a non-promise would do a `then` lookup on the
        // returned value and could run a Proxy trap, so the awaitable check
        // consults the injected `isProxy` detector first and never reads a
        // `then` value. No `instanceof` is used: it walks the prototype chain
        // and would invoke a Proxy's `getPrototypeOf` trap.
        const detector = this.deps.isProxy;
        rawGate = detector(called)
          ? called
          : isAwaitablePromise(called, detector)
            ? await Promise.resolve(called)
            : called;
      } catch {
        return { status: 'refused', reason: 'gate-unreadable' };
      }
      if (rawGate === null || rawGate === undefined) {
        return { status: 'refused', reason: 'gate-unreadable' };
      }
      // 4. Decide on the raw gate; the decider snapshots it itself.
      const decision = decide(record.organizationId, rawGate, this.deps.isProxy);
      if (!decision.admitted) {
        if (decision.reason === 'gate-closed') {
          return { status: 'refused', reason: 'gate-closed' };
        }
        return { status: 'refused', reason: 'gate-invalid', gateReason: decision.reason };
      }
    }

    // 5. Persist; only the default organisation or an admitted one reaches here.
    // A repository failure is an outage, not a refusal: it propagates rather
    // than being reported as an invalid organisation.
    const outcome = await this.deps.organizationRepository.createOrganization(record);
    if (outcome.status === 'saved') {
      return { status: 'created', record: outcome.record, revision: outcome.revision };
    }
    if (outcome.reason === 'already-exists') {
      return { status: 'refused', reason: 'already-exists' };
    }
    return { status: 'refused', reason: 'invalid-organization' };
  }
}
