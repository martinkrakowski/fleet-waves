// @generated inbound contract scaffold — refine before implementation.
/** See this context's contracts registry in manifest.yaml. */
import type { OrchestratorTickRecord } from '../out/OrchestratorTickJournalPort.out-port.js';
export interface CompareShadowTickPort { execute(request: { shadow: readonly OrchestratorTickRecord[]; taken: readonly { kind: string; ref: string; at: string }[] }): Promise<unknown> }
