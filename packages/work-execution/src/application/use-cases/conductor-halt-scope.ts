/**
 * How the application reads the scope of a conductor halt. A port that knows no scope, and a scope that cannot
 * be read, mean a halt of everything.
 */

import { isConductorHalted, type ConductorHaltState } from '../../domain/conductor-halt.js';
import { NEW_MODEL_WORK_SCOPE, type ConductorHaltScope } from '../../domain/new-model-work-hold.js';
import type { AdvanceLaneRunRequest } from '../ports/in/AdvanceLaneRunPort.in-port.js';
import type { ConductorHaltPort } from '../ports/out/ConductorHaltPort.out-port.js';

export type ScopedConductorHalt = Pick<ConductorHaltPort, 'read'> & {
  readonly haltScope?: (state: ConductorHaltState) => Promise<ConductorHaltScope>;
};

export async function haltScopeOf(halt: ScopedConductorHalt, state: ConductorHaltState): Promise<ConductorHaltScope> {
  try {
    return (await halt.haltScope?.(state)) === NEW_MODEL_WORK_SCOPE ? NEW_MODEL_WORK_SCOPE : 'all';
  } catch {
    return 'all';
  }
}

/**
 * The marker as work that calls no model reads it: a halt of new model work only is no halt for it. Every other
 * answer, an unreadable marker included, passes through unchanged.
 */
export function haltForWorkWithoutModel(halt: ScopedConductorHalt): Pick<ConductorHaltPort, 'read'> {
  return {
    read: async () => {
      const state = await halt.read();
      return (await haltScopeOf(halt, state)) === NEW_MODEL_WORK_SCOPE ? { state: 'clear', record: null } : state;
    },
  };
}

/**
 * Whether the conductor halt and the balance floor together hold only new model work. When both are in force both
 * must have the narrow scope. The killall halt is not read here: it always stops everything.
 */
export async function holdsOnlyNewModelWork(
  halt: ScopedConductorHalt,
  state: ConductorHaltState,
  floor: { readonly blocked: boolean; readonly scope: ConductorHaltScope | undefined },
): Promise<boolean> {
  if (floor.blocked && floor.scope !== NEW_MODEL_WORK_SCOPE) {
    return false;
  }
  return isConductorHalted(state) ? (await haltScopeOf(halt, state)) === NEW_MODEL_WORK_SCOPE : floor.blocked;
}

/** For a step that waited on something slow: whether a halt of new model work is in force now. A failed read counts as one. */
export async function isNewModelWorkHaltedNow(halt: ScopedConductorHalt): Promise<boolean> {
  try {
    return (await haltScopeOf(halt, await halt.read())) === NEW_MODEL_WORK_SCOPE;
  } catch {
    return true;
  }
}

/**
 * The one gate in front of every model call of a run: a lane dispatch and each kind of review ask it before they
 * write an intent, whichever step led to them.
 */
export async function isNewModelWorkHeld(request: AdvanceLaneRunRequest): Promise<boolean> {
  return request.newModelWorkHeld === true || (await request.newModelWorkHeldNow?.()) === true;
}
