// @generated outbound contract scaffold — refined for lane CUTLIVE-5.
/**
 * ShellTrainStopPort reads and writes the shell train's stop mark beside the
 * legacy train state: one mark per state directory, `merge-owner`, with its
 * answer `merge-owner.ack`. The platform writes the mark; the shell train
 * writes the answer. An unreadable mark or answer is a value, never a default.
 */

import type { ShellStopRead } from '../../../domain/merge-owner.js';

export type ShellTrainStopWriteResult =
  | { readonly outcome: 'changed' | 'unchanged' }
  | {
      readonly outcome: 'refused';
      readonly reason:
        | 'invalid-request'
        | 'not-configured'
        | 'unreadable'
        | 'newer-stop'
        | 'write-failed';
    };

export interface ShellTrainStopPort {
  read(): Promise<ShellStopRead>;
  requestStop(request: { readonly revision: number; readonly nowIso: string }): Promise<ShellTrainStopWriteResult>;
  lift(request: { readonly revision: number; readonly nowIso: string }): Promise<ShellTrainStopWriteResult>;
}
