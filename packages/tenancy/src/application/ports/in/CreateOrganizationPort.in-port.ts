// @generated inbound contract scaffold — refined for FC3L.
/**
 * CreateOrganizationPort is the inbound contract for creating one
 * organisation. Every failure is a typed refusal: no rejected input value or
 * key text is ever echoed or stringified into a refusal, an error or a log,
 * and a refusal performs zero writes.
 */

import type { OrganizationRecord } from '../../../domain/entities/Organization.js';

export type CreateOrganizationRefusalReason =
  | "gate-unreadable"
  | "gate-closed"
  | "gate-invalid"
  | "invalid-organization"
  | "already-exists";

export type CreateOrganizationOutcome =
  | {
      readonly status: "created";
      readonly record: OrganizationRecord;
      readonly revision: number;
    }
  | {
      readonly status: "refused";
      readonly reason: "gate-unreadable" | "gate-closed" | "already-exists";
    }
  | {
      readonly status: "refused";
      readonly reason: "gate-invalid";
      readonly gateReason: string;
    }
  | {
      readonly status: "refused";
      readonly reason: "invalid-organization";
    };

export interface CreateOrganizationPort {
  createOrganization(input: unknown): Promise<CreateOrganizationOutcome>;
}
