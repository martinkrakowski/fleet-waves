// Implemented for lane SR4a2 — the read-only seat catalogue answer.
/**
 * ReadSeatCatalogUseCase answers the installation's seat catalogue, the seat
 * plan it builds, the seats the catalogue marks unhealthy and the seats
 * rotation policy in one read-only answer (plan §3.5.7, §3.5.2). An absent
 * catalogue is `absent` and an unreadable or unbuildable one is `unknown`;
 * absent or invalid policy fields default to
 * `{ rotate: [], cooldownMinutes: 60, observationCooldownMinutes: 0 }`. It
 * never writes anything, never throws, and a malformed request is the typed
 * `unknown` / `invalid-request` answer, never a guess.
 */

import type { SeatCatalog } from '../../domain/seat-selection.js';
import { unhealthySeatIdsFromCatalog } from '../../domain/seat-selection.js';
import { SeatPlan } from '../../domain/value-objects/SeatPlan.vo.js';
import type { SeatPlanProps } from '../../domain/value-objects/SeatPlan.vo.js';
import type {
  ReadSeatCatalogPort,
  ReadSeatCatalogResult,
  SeatCatalogPolicy,
} from '../ports/in/ReadSeatCatalogPort.in-port.js';
import type { SeatCatalogPort } from '../ports/out/SeatCatalogPort.out-port.js';
import { seatRotationPolicyOf } from './gather-seat-selection-facts.js';

export interface ReadSeatCatalogDependencies {
  readonly seatCatalog: SeatCatalogPort;
  /** The installation's `policy.seats`; absent fields default. */
  readonly seatsPolicy?: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  try {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  } catch {
    // Array.isArray throws on a revoked Proxy: that is not a plain object.
    return false;
  }
}

export class ReadSeatCatalogUseCase implements ReadSeatCatalogPort {
  constructor(private readonly deps?: ReadSeatCatalogDependencies) {}

  async execute(input?: unknown): Promise<ReadSeatCatalogResult> {
    if (this.deps === undefined) {
      return { outcome: 'unknown', reason: 'not-wired' };
    }
    if (input !== undefined && !isPlainObject(input)) {
      return { outcome: 'unknown', reason: 'invalid-request' };
    }
    let catalogRead;
    try {
      catalogRead = this.deps.seatCatalog.readSeatCatalog();
    } catch {
      return { outcome: 'unknown', reason: 'seat-catalog-unreadable' };
    }
    if (catalogRead.outcome === 'absent') {
      return { outcome: 'absent', reason: catalogRead.reason };
    }
    if (catalogRead.outcome === 'unknown') {
      return { outcome: 'unknown', reason: catalogRead.reason };
    }
    let planRead;
    try {
      planRead = this.deps.seatCatalog.readSeatPlan();
    } catch {
      return { outcome: 'unknown', reason: 'seat-catalog-unreadable' };
    }
    if (!('plan' in planRead)) {
      return { outcome: 'unknown', reason: planRead.reason };
    }
    const planResult = SeatPlan.create(planRead.plan as SeatPlanProps);
    if (!planResult.success || planResult.value === undefined) {
      return { outcome: 'unknown', reason: 'seat-plan-invalid' };
    }
    const catalog: SeatCatalog = catalogRead.catalog;
    const policy: SeatCatalogPolicy = seatRotationPolicyOf(this.deps.seatsPolicy);
    return {
      outcome: 'ok',
      catalog,
      plan: planResult.value.toJSON(),
      unhealthySeatIds: unhealthySeatIdsFromCatalog(catalog),
      policy,
    };
  }
}
