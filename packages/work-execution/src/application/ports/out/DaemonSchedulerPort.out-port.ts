/**
 * DaemonSchedulerPort: write, read and remove one scheduler unit pair for the
 * daemon tick under the operator's user scope, from rendered text the caller
 * supplies (CO6). It never enables a unit, starts a process, runs a command or
 * reads a credential, and reports written, unchanged, absent or unreadable —
 * keys and codes only, never file text.
 */

export type DaemonSchedulerReadCode =
  | 'unchanged'
  | 'differs'
  | 'absent'
  | 'unreadable';
export type DaemonSchedulerWriteCode = 'written' | 'unchanged' | 'unreadable';
export type DaemonSchedulerRemoveCode = 'absent' | 'unreadable';

/**
 * Why the unit directory's lock could not be taken for a change: the wait ran
 * out (`lock-timeout`) or the lock was refused outright (`lock-refused`). Keys
 * only — never a raw OS error message, path or stack.
 */
export type DaemonSchedulerLockRefusalReason = 'lock-timeout' | 'lock-refused';

/** The two fixed user-scope unit file names (CO6). */
export const DAEMON_SERVICE_UNIT_KEY = 'fleet-v2-daemon.service';
export const DAEMON_TIMER_UNIT_KEY = 'fleet-v2-daemon.timer';

/** The two fixed shadow-intake unit file names (OD7a1). */
export const SHADOW_INTAKE_SERVICE_UNIT_KEY = 'fleet-v2-shadow-intake.service';
export const SHADOW_INTAKE_TIMER_UNIT_KEY = 'fleet-v2-shadow-intake.timer';

/** The two fixed shadow record-day unit file names (OD7a2). */
export const SHADOW_RECORD_DAY_SERVICE_UNIT_KEY = 'fleet-v2-shadow-record-day.service';
export const SHADOW_RECORD_DAY_TIMER_UNIT_KEY = 'fleet-v2-shadow-record-day.timer';

/** The two fixed oneshot conductor driver pass unit file names. */
export const DRIVER_SERVICE_UNIT_KEY = 'fleet-v2-driver-pass.service';
export const DRIVER_TIMER_UNIT_KEY = 'fleet-v2-driver-pass.timer';

/** The rendered text of the two fixed units, service then timer. */
export interface DaemonSchedulerRendered {
  readonly service: string;
  readonly timer: string;
  /** The shadow-intake pair, present only when shadow intake is rendered. */
  readonly shadowIntake?: { readonly service: string; readonly timer: string };
  /** The shadow record-day pair, present only when shadow is rendered (OD7a2). */
  readonly shadowRecordDay?: { readonly service: string; readonly timer: string };
  /** Which pair the render carries; omitted means the `daemon` pair. */
  readonly unit?: 'daemon' | 'driver';
}

export interface DaemonSchedulerReadResult {
  readonly service: DaemonSchedulerReadCode;
  readonly timer: DaemonSchedulerReadCode;
  readonly shadowIntake?: {
    readonly service: DaemonSchedulerReadCode;
    readonly timer: DaemonSchedulerReadCode;
  };
  readonly shadowRecordDay?: {
    readonly service: DaemonSchedulerReadCode;
    readonly timer: DaemonSchedulerReadCode;
  };
}

export interface DaemonSchedulerWriteResult {
  readonly service: DaemonSchedulerWriteCode;
  readonly timer: DaemonSchedulerWriteCode;
  readonly shadowIntake?: {
    readonly service: DaemonSchedulerWriteCode;
    readonly timer: DaemonSchedulerWriteCode;
  };
  readonly shadowRecordDay?: {
    readonly service: DaemonSchedulerWriteCode;
    readonly timer: DaemonSchedulerWriteCode;
  };
  /** Present only when the unit directory's lock could not be taken. */
  readonly lockRefusalReason?: DaemonSchedulerLockRefusalReason;
}

export interface DaemonSchedulerRemoveResult {
  readonly service: DaemonSchedulerRemoveCode;
  readonly timer: DaemonSchedulerRemoveCode;
  readonly shadowIntake?: {
    readonly service: DaemonSchedulerRemoveCode;
    readonly timer: DaemonSchedulerRemoveCode;
  };
  readonly shadowRecordDay?: {
    readonly service: DaemonSchedulerRemoveCode;
    readonly timer: DaemonSchedulerRemoveCode;
  };
  /** Present only when the unit directory's lock could not be taken. */
  readonly lockRefusalReason?: DaemonSchedulerLockRefusalReason;
}

export interface DaemonSchedulerPort {
  read(input: DaemonSchedulerRendered): Promise<DaemonSchedulerReadResult>;
  write(input: DaemonSchedulerRendered): Promise<DaemonSchedulerWriteResult>;
  remove(unit?: 'daemon' | 'driver'): Promise<DaemonSchedulerRemoveResult>;
}
