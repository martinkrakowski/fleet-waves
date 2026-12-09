/**
 * OrchestratorRequestsPort: the web-facing mailbox operations over orchestrator
 * requests (plan §3.6). `list` and `get` read the stored requests; `create`
 * opens a new request from the caller's session; `cancel` asks the owner's
 * cancel of one request under its revision. Every input is untrusted and every
 * outcome is a typed result: nothing throws, and results carry fixed codes and
 * validated ids only, never raw input text, paths or store detail. A stored
 * request grants nothing.
 */

import type { OrchestratorRequestRecord } from '../../../domain/orchestrator-request-records.js';
import type {
  OrchestratorRequestStoreRefusalCode,
  OrchestratorRequestStoreUnknownCode,
} from '../../ports/out/OrchestratorRequestRepositoryPort.out-port.js';

/** Store refusals plus the use case's own `state` refusal for a terminal cancel. */
export type OrchestratorRequestsRefusalCode = OrchestratorRequestStoreRefusalCode | 'state';

export type OrchestratorRequestsListResult =
  | {
      readonly outcome: 'ok';
      readonly requests: readonly OrchestratorRequestRecord[];
      readonly truncated: boolean;
    }
  | {
      readonly outcome: 'refused';
      readonly code: OrchestratorRequestsRefusalCode;
      readonly reason: string;
    }
  | {
      readonly outcome: 'unknown';
      readonly code: OrchestratorRequestStoreUnknownCode;
      readonly reason: string;
    };

export type OrchestratorRequestsGetResult =
  | { readonly outcome: 'found'; readonly request: OrchestratorRequestRecord }
  | { readonly outcome: 'not-found'; readonly requestId: string }
  | {
      readonly outcome: 'refused';
      readonly code: OrchestratorRequestsRefusalCode;
      readonly reason: string;
    }
  | {
      readonly outcome: 'unknown';
      readonly code: OrchestratorRequestStoreUnknownCode;
      readonly reason: string;
    };

export type OrchestratorRequestsCreateResult =
  | { readonly outcome: 'created'; readonly request: OrchestratorRequestRecord }
  | { readonly outcome: 'exists'; readonly request: OrchestratorRequestRecord }
  | {
      readonly outcome: 'refused';
      readonly code: OrchestratorRequestsRefusalCode;
      readonly reason: string;
    }
  | {
      readonly outcome: 'unknown';
      readonly code: OrchestratorRequestStoreUnknownCode;
      readonly reason: string;
    };

export type OrchestratorRequestsCancelResult =
  | { readonly outcome: 'cancelled'; readonly request: OrchestratorRequestRecord }
  | { readonly outcome: 'unchanged'; readonly request: OrchestratorRequestRecord }
  | { readonly outcome: 'not-found'; readonly requestId: string }
  | {
      readonly outcome: 'refused';
      readonly code: OrchestratorRequestsRefusalCode;
      readonly reason: string;
    }
  | {
      readonly outcome: 'unknown';
      readonly code: OrchestratorRequestStoreUnknownCode;
      readonly reason: string;
    };

export interface OrchestratorRequestsPort {
  list(query?: unknown): Promise<OrchestratorRequestsListResult>;
  get(requestId: unknown): Promise<OrchestratorRequestsGetResult>;
  create(body: unknown, requestedBy: unknown): Promise<OrchestratorRequestsCreateResult>;
  cancel(requestId: unknown, body: unknown): Promise<OrchestratorRequestsCancelResult>;
}
