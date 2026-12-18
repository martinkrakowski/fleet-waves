// @generated outbound contract scaffold — refine before implementation.
/** See this context's contracts registry in manifest.yaml. */
import type { OrchestratorSnapshotInput } from '../../../domain/orchestrator-snapshot.js';
export interface OrchestratorSnapshotSourcePort { read(): Promise<OrchestratorSnapshotInput> }
