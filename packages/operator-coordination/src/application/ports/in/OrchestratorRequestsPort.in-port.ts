// @generated inbound contract scaffold — refined for lane UI-O3-3a.
/**
 * OrchestratorRequestsPort: the web's inbound contract over orchestrator
 * requests — list, get, create and cancel. Create is idempotent by
 * `requestId` and never dispatches; cancel is a compare-and-swap on
 * `expectedRevision`. Every failure is a typed outcome carrying only fixed
 * codes, never a path, a store detail or raw input text.
 */

import type { OrchestratorRequestRecord } from '../../../domain/orchestrator-request-records.js';
import type {
  OrchestratorRequestStoreRefusalCode,
  OrchestratorRequestStoreUnknownCode,
} from '../out/OrchestratorRequestRepositoryPort.out-port.js';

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
  | {
      readonly outcome: 'unknown';
      readonly code: OrchestratorRequestStoreUnknownCode;
      readonly errorCode?: string;
    };

export type GetOrchestratorRequestPortResult =
  | { readonly outcome: 'found'; readonly request: OrchestratorRequestRecord }
  | { readonly outcome: 'not-found' }
  | {
      readonly outcome: 'refused';
      readonly code: 'invalid-input' | 'invalid-store-config';
      readonly reason: string;
    }
  | {
      readonly outcome: 'unknown';
      readonly code: OrchestratorRequestStoreUnknownCode;
      readonly errorCode?: string;
    };

export type CreateOrchestratorRequestPortResult =
  | { readonly outcome: 'created'; readonly request: OrchestratorRequestRecord }
  | { readonly outcome: 'exists'; readonly request: OrchestratorRequestRecord }
  | {
      readonly outcome: 'refused';
      readonly code: OrchestratorRequestStoreRefusalCode;
      readonly reason: string;
    }
  | {
      readonly outcome: 'unknown';
      readonly code: OrchestratorRequestStoreUnknownCode;
      readonly errorCode?: string;
    };

export type CancelOrchestratorRequestPortResult =
  | { readonly outcome: 'cancelled'; readonly request: OrchestratorRequestRecord }
  | { readonly outcome: 'unchanged'; readonly request: OrchestratorRequestRecord }
  | { readonly outcome: 'not-found' }
  | {
      readonly outcome: 'refused';
      readonly code: OrchestratorRequestStoreRefusalCode | 'state';
      readonly reason: string;
    }
  | {
      readonly outcome: 'unknown';
      readonly code: OrchestratorRequestStoreUnknownCode;
      readonly errorCode?: string;
    };

export interface OrchestratorRequestsPort {
  list(query?: unknown): Promise<ListOrchestratorRequestsPortResult>;
  get(requestId: unknown): Promise<GetOrchestratorRequestPortResult>;
  create(body: unknown, requestedBy: unknown): Promise<CreateOrchestratorRequestPortResult>;
  cancel(requestId: unknown, body: unknown): Promise<CancelOrchestratorRequestPortResult>;
}
