/**
 * Reads a list of named seat plan templates: `{ name, chains, limits? }`.
 * The whole value is decoded once through one codec schema at the boundary;
 * every later check reads that decoded value. Never throws: every refusal is a
 * typed result whose errors are fixed strings naming a path and a rule.
 */

import { types } from 'node:util';

import { createCodec } from '@fleet/shared';
import type { DecodeRefusalReason } from '@fleet/shared';

import { CONDUCTOR_REVIEW_FIX_ROUNDS_BOUNDS } from './policy.js';
import { SEAT_PRIORITY_BOUNDS, SEAT_WEIGHT_BOUNDS, readSeatAvailability } from './seat-availability.js';
import type { SeatState } from './types.js';

export const MAX_SEAT_TEMPLATES = 16;
export const MAX_SEAT_TEMPLATE_STEPS = 32;
export const MAX_SEAT_TEMPLATE_NAME_LENGTH = 32;
export const SEAT_TEMPLATE_NAME_PATTERN = '^[a-z0-9][a-z0-9-]{0,31}$';
export const SEAT_TEMPLATE_MAX_ACTIVE_RUNS_BOUNDS = Object.freeze({ min: 1, max: 64 });

/** One ordered step of a template chain; the fields have the meaning of a chain step. */
export interface SeatTemplateStep {
  readonly seatId: string;
  readonly state?: SeatState;
  readonly priority?: number;
  readonly weight?: number;
  readonly reason?: string;
  readonly until?: string;
}

/** The chains of one template: implementer and reviewer are required, fix is optional. */
export interface SeatTemplateChains {
  readonly implementer: readonly SeatTemplateStep[];
  readonly reviewer: readonly SeatTemplateStep[];
  readonly fix?: readonly SeatTemplateStep[];
}

/** The optional limits of one template. */
export interface SeatTemplateLimits {
  readonly reviewFixRounds?: {
    readonly tier1?: number;
    readonly tier2?: number;
  };
  readonly maxActiveRuns?: number;
}

/** One named seat plan template. */
export interface SeatTemplate {
  readonly name: string;
  readonly chains: SeatTemplateChains;
  readonly limits?: SeatTemplateLimits;
}

export type SeatTemplatesRead =
  | { readonly ok: true; readonly templates: readonly SeatTemplate[] }
  | { readonly ok: false; readonly errors: readonly string[] };

const STEP_SCHEMA = {
  kind: 'object',
  exact: true,
  fields: {
    seatId: { kind: 'string', maxLength: 128 },
    state: { optional: { kind: 'enum', values: ['active', 'inactive', 'trial'] } },
    priority: {
      optional: {
        kind: 'integer',
        min: SEAT_PRIORITY_BOUNDS.min,
        max: SEAT_PRIORITY_BOUNDS.max,
      },
    },
    weight: {
      optional: {
        kind: 'integer',
        min: SEAT_WEIGHT_BOUNDS.min,
        max: SEAT_WEIGHT_BOUNDS.max,
      },
    },
    reason: { optional: { kind: 'string', maxLength: 120 } },
    until: { optional: { kind: 'string', maxLength: 128 } },
  },
} as const;

const STEPS_SCHEMA = {
  kind: 'array',
  items: STEP_SCHEMA,
  maxItems: MAX_SEAT_TEMPLATE_STEPS,
} as const;

const CHAINS_SCHEMA = {
  kind: 'object',
  exact: true,
  fields: {
    implementer: STEPS_SCHEMA,
    reviewer: STEPS_SCHEMA,
    fix: { optional: STEPS_SCHEMA },
  },
} as const;

const REVIEW_FIX_ROUNDS_SCHEMA = {
  kind: 'object',
  exact: true,
  fields: {
    tier1: {
      optional: {
        kind: 'integer',
        min: CONDUCTOR_REVIEW_FIX_ROUNDS_BOUNDS.min,
        max: CONDUCTOR_REVIEW_FIX_ROUNDS_BOUNDS.max,
      },
    },
    tier2: {
      optional: {
        kind: 'integer',
        min: CONDUCTOR_REVIEW_FIX_ROUNDS_BOUNDS.min,
        max: CONDUCTOR_REVIEW_FIX_ROUNDS_BOUNDS.max,
      },
    },
  },
} as const;

const LIMITS_SCHEMA = {
  kind: 'object',
  exact: true,
  fields: {
    reviewFixRounds: { optional: REVIEW_FIX_ROUNDS_SCHEMA },
    maxActiveRuns: {
      optional: {
        kind: 'integer',
        min: SEAT_TEMPLATE_MAX_ACTIVE_RUNS_BOUNDS.min,
        max: SEAT_TEMPLATE_MAX_ACTIVE_RUNS_BOUNDS.max,
      },
    },
  },
} as const;

const TEMPLATES_SCHEMA = {
  kind: 'array',
  maxItems: MAX_SEAT_TEMPLATES,
  items: {
    kind: 'object',
    exact: true,
    fields: {
      name: {
        kind: 'string',
        maxLength: MAX_SEAT_TEMPLATE_NAME_LENGTH,
        pattern: SEAT_TEMPLATE_NAME_PATTERN,
      },
      chains: CHAINS_SCHEMA,
      limits: { optional: LIMITS_SCHEMA },
    },
  },
} as const;

const TEMPLATES_CODEC = createCodec(
  'seat-plan-templates',
  TEMPLATES_SCHEMA,
  { isProxy: types.isProxy },
);

function pathWithRoot(path: string | null): string {
  if (path === null) {
    return 'seatTemplates';
  }
  return path.startsWith('[') ? `seatTemplates${path}` : `seatTemplates.${path}`;
}

function decodeFailure(path: string | null, code: DecodeRefusalReason): string {
  return `${pathWithRoot(path)}: ${code}`;
}

function checkSteps(
  steps: readonly SeatTemplateStep[],
  path: string,
  knownSeatIds: ReadonlySet<string>,
  errors: string[],
): void {
  if (steps.length === 0) {
    errors.push(`${path}: must be a non-empty array`);
    return;
  }
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (step === undefined) {
      continue;
    }
    const stepPath = `${path}[${index}]`;
    if (!knownSeatIds.has(step.seatId)) {
      errors.push(`${stepPath}.seatId: unknown seat`);
    }
    readSeatAvailability(step as unknown as Readonly<Record<string, unknown>>, stepPath, errors, true);
  }
}

function checkChains(
  template: SeatTemplate,
  index: number,
  knownSeatIds: ReadonlySet<string>,
  errors: string[],
): void {
  const base = `seatTemplates[${index}].chains`;
  checkSteps(template.chains.implementer, `${base}.implementer`, knownSeatIds, errors);
  checkSteps(template.chains.reviewer, `${base}.reviewer`, knownSeatIds, errors);
  if (template.chains.fix !== undefined) {
    checkSteps(template.chains.fix, `${base}.fix`, knownSeatIds, errors);
  }
}

/**
 * Reads a list of named seat plan templates. Never throws; errors are fixed
 * strings naming a path and a rule, never a value.
 */
export function readSeatTemplates(
  value: unknown,
  knownSeatIds: ReadonlySet<string>,
): SeatTemplatesRead {
  try {
    const decoded = TEMPLATES_CODEC.decode(value);
    if (!decoded.ok) {
      return { ok: false, errors: [decodeFailure(decoded.path, decoded.reason)] };
    }
    const templates: readonly SeatTemplate[] = decoded.value;
    const errors: string[] = [];
    const names = new Set<string>();
    for (let index = 0; index < templates.length; index += 1) {
      const template = templates[index];
      if (template === undefined) {
        continue;
      }
      if (names.has(template.name)) {
        errors.push(`seatTemplates[${index}].name: must be unique`);
      }
      names.add(template.name);
      checkChains(template, index, knownSeatIds, errors);
    }
    if (errors.length > 0) {
      return { ok: false, errors };
    }
    return { ok: true, templates };
  } catch {
    return { ok: false, errors: ['seatTemplates: must be an array'] };
  }
}
