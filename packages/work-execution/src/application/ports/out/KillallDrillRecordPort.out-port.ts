// @generated outbound contract scaffold — refined for lane KA3a.
/**
 * KillallDrillRecordPort reads and writes the killall drill record of a state
 * directory (KA3a, plan §6 "Live drill"): one file `<stateDir>/killall-drill.json`
 * holding the last drill's result. A read answers `missing`, `present` or
 * `unreadable` without throwing; a write refuses an invalid record or a failed
 * write; unreadable is a value, never a default. No path or file content
 * crosses the port.
 */

import type { KillallDrillRecord } from '../../../domain/killall-drill.js';

/** The drill record as the CLI sees it; `unreadable` is never guessed. */
export type KillallDrillRecordRead =
  | { readonly status: 'missing' }
  | { readonly status: 'present'; readonly record: KillallDrillRecord }
  | { readonly status: 'unreadable' };

export type KillallDrillRecordWriteResult =
  | { readonly outcome: 'written' }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-record' | 'write-failed' };

export interface KillallDrillRecordPort {
  /** Never throws: an unreadable file reads `unreadable`; an absent file reads `missing`. */
  read(): Promise<KillallDrillRecordRead>;
  /** Writes the drill record; an invalid record is refused, never stored. */
  write(record: KillallDrillRecord): Promise<KillallDrillRecordWriteResult>;
}
