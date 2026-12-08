/**
 * OrchestratorRequestsPort: list, read, create and cancel orchestrator
 * requests. Every input is validated and every failure is a typed outcome
 * carrying a fixed code and reason — never a path, raw input text or a thrown
 * error. A stored request grants nothing, and a create or cancel records the
 * web request only; the claimant acts under its own authority.
 */

import type { OrchestratorRequestRecord } from '../../../domain/orchestrator-request-records.js';
import type {
  OrchestratorRequestStoreRefusalCode,
  OrchestratorRequestStoreUnknownCode,
} from '../out/OrchestratorRequestRepositoryPort.out-port.js';

export type OrchestratorRequestsUnknownResult = {
  readonly outcome: 'unknown';
  readonly code: OrchestratorRequestStoreUnknownCode;
  readonly errorCode?: string;
};

export type ListOrchestratorRequestsPortResult =
  | {
      readonly outcome: 'ok';
      readonly requests: readonly OrchestratorRequestRecord[];
      readonly truncated: boolean;
    }
  | {
      readonly outcome: 'refused';
      readonly code: 'invalid-input' | 'invalid-store-config';
      readonly reason: string;
    }
  | OrchestratorRequestsUnknownResult;

export type GetOrchestratorRequestPortResult =
  | { readonly outcome: 'found'; readonly request: OrchestratorRequestRecord }
  | { readonly outcome: 'not-found' }
  | {
      readonly outcome: 'refused';
      readonly code: 'invalid-input' | 'invalid-store-config';
      readonly reason: string;
    }
  | OrchestratorRequestsUnknownResult;

export type CreateOrchestratorRequestPortResult =
  | { readonly outcome: 'created'; readonly request: OrchestratorRequestRecord }
  | { readonly outcome: 'exists'; readonly request: OrchestratorRequestRecord }
  | {
      readonly outcome: 'refused';
      readonly code: OrchestratorRequestStoreRefusalCode;
      readonly reason: string;
    }
  | OrchestratorRequestsUnknownResult;

export type CancelOrchestratorRequestPortResult =
  | { readonly outcome: 'cancelled'; readonly request: OrchestratorRequestRecord }
  | { readonly outcome: 'unchanged'; readonly request: OrchestratorRequestRecord }
  | { readonly outcome: 'not-found' }
  | {
      readonly outcome: 'refused';
      readonly code: OrchestratorRequestStoreRefusalCode | 'state';
      readonly reason: string;
    }
  | OrchestratorRequestsUnknownResult;

export interface OrchestratorRequestsPort {
  list(query?: unknown): Promise<ListOrchestratorRequestsPortResult>;
  get(requestId: unknown): Promise<GetOrchestratorRequestPortResult>;
  create(body: unknown, requestedBy: unknown): Promise<CreateOrchestratorRequestPortResult>;
  cancel(requestId: unknown, body: unknown): Promise<CancelOrchestratorRequestPortResult>;
}
