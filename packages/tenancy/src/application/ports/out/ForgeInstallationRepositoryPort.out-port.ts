// @generated outbound contract scaffold — refined for FC7D2.
/**
 * ForgeInstallationRepositoryPort is the outbound contract for persisting
 * forge installation records. One record per `(organizationId,
 * installationId)` pair: the same `installationId` under distinct
 * organisations is a different installation, and no method ever answers
 * across organisations. `revision` carries optimistic concurrency:
 * `createInstallation` stores at revision 0 and `saveInstallation` stores
 * only at the stored revision plus one. Known absence is `null`; an
 * unreadable store is a named error, never silence and never a default. No
 * method throws for a domain refusal: every refusal is a typed result.
 */

import type { ForgeInstallationRecord } from '../../../domain/entities/ForgeInstallation.js';

/** A stored installation: its validated record plus its current revision. */
export interface StoredForgeInstallation {
  readonly record: ForgeInstallationRecord;
  readonly revision: number;
}

/** The outcome of one installation write: saved with the new revision, or refused. */
export type ForgeInstallationWriteOutcome =
  | { readonly status: 'saved'; readonly record: ForgeInstallationRecord; readonly revision: number }
  | {
      readonly status: 'refused';
      readonly reason: 'already-exists' | 'not-found' | 'stale-revision' | 'invalid-record';
    };

export interface ForgeInstallationRepositoryPort {
  /**
   * The stored installation `(organizationId, installationId)`, or null when
   * none is stored, when the pair belongs to another organisation, or when
   * either id is not a non-empty string (a malformed lookup fails closed,
   * never answering across organisations).
   */
  findInstallation(organizationId: string, installationId: string): Promise<StoredForgeInstallation | null>;
  /**
   * Every stored installation of `organizationId`, in insertion order. An
   * invalid `organizationId` throws `UnsafeForgeInstallationKeyError` rather
   * than listing across organisations.
   */
  listInstallations(organizationId: string): Promise<readonly StoredForgeInstallation[]>;
  /**
   * Store a new installation at revision 0; `already-exists` when the
   * `(organizationId, installationId)` pair is taken (the same
   * `installationId` under another organisation is a different
   * installation), `invalid-record` for invalid or hostile input.
   */
  createInstallation(record: ForgeInstallationRecord): Promise<ForgeInstallationWriteOutcome>;
  /**
   * Compare-and-swap on the `(organizationId, installationId)` pair: the
   * stored record's revision must equal `expectedRevision`; the stored
   * record then moves to `expectedRevision + 1`. `not-found` for an absent
   * pair (including an `installationId` stored only under another
   * organisation), `stale-revision` for a mismatched revision and
   * `invalid-record` for invalid or hostile input, including a
   * non-integer, negative or non-safe-integer `expectedRevision` and the
   * `Number.MAX_SAFE_INTEGER` overflow guard.
   */
  saveInstallation(
    record: ForgeInstallationRecord,
    expectedRevision: number,
  ): Promise<ForgeInstallationWriteOutcome>;
}

/**
 * Thrown by `findInstallation` and `listInstallations` for an
 * `organizationId` or `installationId` that is not a non-empty string: a
 * malformed lookup key is a caller bug, never an answer of "absent". The
 * message never echoes the offending value.
 */
export class UnsafeForgeInstallationKeyError extends Error {
  constructor() {
    super('organization and installation ids must be non-empty strings');
    this.name = 'UnsafeForgeInstallationKeyError';
  }
}
