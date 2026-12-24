/**
 * The validation step of the shared onboarding engine (plan section 5):
 * apply a draft to a copy of the current installation and let the real
 * loader decide. `parseInstallation` and then `checkInstallationModel` are
 * called, never a second copy of their rules, and their errors are returned
 * unchanged — so `hosts add`, `init` and the Settings Hosts card all see the
 * same refusal text the loader would print on the file itself.
 *
 * The candidate is returned even when the loader refused it, because a caller
 * shows the diff of a draft that is not yet writable next to the errors.
 */

import {
  checkInstallationModel,
  isFleetInstallationV2,
  parseInstallation,
} from '@fleet/installation';
import type {
  FleetInstallation,
  FleetInstallationV2,
} from '@fleet/installation';

import {
  applyHostDraft,
  type ApplyHostDraftMode,
  type HostDraft,
  type HostDraftCandidate,
} from './draft.js';

/**
 * The outcome of validating a drafted host against the current installation:
 * the candidate file, and the loader's errors when it refused one.
 */
export type ValidateHostDraftResult =
  | {
      readonly ok: true;
      readonly candidate: HostDraftCandidate;
      readonly installation: FleetInstallation;
    }
  | {
      readonly ok: false;
      /** Absent only when the draft could not be applied to the current file at all. */
      readonly candidate?: HostDraftCandidate;
      readonly errors: readonly string[];
    };

/** Whether a candidate may be written, with the parsed installation if so. */
export type CheckWritableResult =
  | { readonly ok: true; readonly installation: FleetInstallationV2 }
  | { readonly ok: false; readonly errors: readonly string[] };

/**
 * The rules a candidate must pass to be written, in order: the loader, schema
 * version 2, the model check. The write and every check that announces what a
 * write would answer use this one function.
 */
export function checkWritableInstallation(
  candidate: unknown,
): CheckWritableResult {
  const parsed = parseInstallation(candidate);
  if (!parsed.ok) {
    return { ok: false, errors: parsed.errors };
  }
  if (!isFleetInstallationV2(parsed.installation)) {
    return {
      ok: false,
      errors: ['installation: the candidate is not a schema version 2 file'],
    };
  }
  const checked = checkInstallationModel(parsed.installation);
  if (checked.errors.length > 0) {
    return { ok: false, errors: checked.errors };
  }
  return { ok: true, installation: parsed.installation };
}

/**
 * Apply the draft to a copy of the current installation value and run
 * `checkWritableInstallation` on the candidate.
 *
 * Every error the caller sees is the loader's own text, in the loader's
 * order, with no value echoed: an unapplicable draft reports only that a
 * schema version 2 file is required, and an applicable one reports exactly
 * what `parseInstallation` rejects in the candidate (an unknown key, a
 * missing role, a colliding derived dial port, a stale agy acknowledgement)
 * or, for a candidate that parses, what the model check rejects (such as a
 * free seat that is the only seat of its role).
 */
export function validateHostDraft(
  current: unknown,
  draft: HostDraft,
  mode: ApplyHostDraftMode,
): ValidateHostDraftResult {
  const applied = applyHostDraft(current, draft, mode);
  if (!applied.ok) {
    return { ok: false, errors: applied.errors };
  }
  const checked = checkWritableInstallation(applied.candidate);
  if (!checked.ok) {
    return { ok: false, candidate: applied.candidate, errors: checked.errors };
  }
  return {
    ok: true,
    candidate: applied.candidate,
    installation: checked.installation,
  };
}
