/**
 * Counts the stored admission records by verdict. It lists the store once and writes nothing; a store that cannot be
 * listed is `unknown`, never six zeros.
 */

import type { IsProxy } from '@fleet/shared';

import { tallyAdmissionVerdicts } from '../../domain/admission-tally.js';
import type {
  ReportAdmissionBacklogPort,
  ReportAdmissionBacklogResult,
} from '../ports/in/ReportAdmissionBacklogPort.in-port.js';
import type { BriefAdmissionStorePort } from '../ports/out/BriefAdmissionStorePort.out-port.js';

export interface ReportAdmissionBacklogDependencies {
  readonly isProxy: IsProxy;
  readonly store: BriefAdmissionStorePort;
}

const UNREADABLE: ReportAdmissionBacklogResult = Object.freeze({ outcome: 'unknown', reason: 'store-unreadable' });

export class ReportAdmissionBacklogUseCase implements ReportAdmissionBacklogPort {
  constructor(private readonly deps: ReportAdmissionBacklogDependencies) {}

  async execute(): Promise<ReportAdmissionBacklogResult> {
    try {
      const listed = await this.deps.store.list();
      if (listed.status === 'unreadable') {
        return UNREADABLE;
      }
      return tallyAdmissionVerdicts(listed.records, this.deps.isProxy);
    } catch {
      return UNREADABLE;
    }
  }
}
