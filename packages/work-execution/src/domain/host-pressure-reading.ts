/**
 * AA2: the pure value types of one host-pressure reading. A field that could
 * not be read is the literal `'unknown'`, never `0` and never a healthy
 * default: unknown must not look like an idle host. Domain-only: no I/O, no
 * `node:*` import, and no dependency on the admission controller.
 */

/** A measured value, or `'unknown'` when the read failed or was malformed. */
export type PressureValue<T> = T | 'unknown';

/**
 * Kernel pressure-stall averages (percent, 0..100) for one resource: the
 * ten-second average (`avg10`) and the five-minute average (`avg300`) of the
 * `some` and of the `full` line. The five-minute average spans the minutes
 * before the sample, so it describes a host over a stretch of time and not
 * over the last ten seconds.
 */
export interface PsiSignalReading {
  readonly someAvg10: PressureValue<number>;
  readonly fullAvg10: PressureValue<number>;
  readonly someAvg300: PressureValue<number>;
  readonly fullAvg300: PressureValue<number>;
}

/** Btrfs commit statistics, maximum across the host's filesystems. */
export interface BtrfsCommitStatsReading {
  readonly commits: PressureValue<number>;
  readonly lastCommitMs: PressureValue<number>;
  readonly maxCommitMs: PressureValue<number>;
}

/** Gate-slot occupancy of one lane host, read without taking any slot. */
export interface GateSlotPressureReading {
  readonly heldSlots: PressureValue<number>;
  readonly queueDepth: PressureValue<number>;
  readonly oldestWaitSeconds: PressureValue<number>;
}

/** One host's pressure sample. */
export interface HostPressureReading {
  readonly psi: {
    readonly cpu: PsiSignalReading;
    readonly memory: PsiSignalReading;
    readonly io: PsiSignalReading;
  };
  readonly memAvailableBytes: PressureValue<number>;
  readonly freeBytesByPath: Readonly<Record<string, PressureValue<number>>>;
  readonly btrfsCommitStats: PressureValue<BtrfsCommitStatsReading>;
  readonly gateSlot: GateSlotPressureReading;
}
