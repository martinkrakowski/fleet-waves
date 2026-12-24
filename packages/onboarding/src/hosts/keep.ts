/**
 * A setting that a draft is answered without, and that a validate or a write
 * can take back from the current file. Pure. The one such setting is the
 * telemetry salt; no text here holds its value.
 */

import { isFleetInstallationV2, parseInstallation } from '@fleet/installation';

import type { HostDraftCandidate } from './draft.js';
import type { InstallationFileRead } from './write.js';

export const TELEMETRY_SALT_SETTING = 'policy.telemetry.salt';

export type WithheldSetting = typeof TELEMETRY_SALT_SETTING;

/** What a route answers, with 400, when `readKeep` takes nothing from the field. */
export const KEEP_FIELD_ERROR = `keep must be a list that holds "${TELEMETRY_SALT_SETTING}" at most once`;

const CANNOT = `${TELEMETRY_SALT_SETTING}: cannot be kept;`;
const HELD = `${CANNOT} the candidate holds its own value`;
const NO_POLICY = `${CANNOT} the candidate has no telemetry policy`;
const NO_FILE = `${CANNOT} there is no current file`;
const REFUSED_FILE = `${CANNOT} the current file is not accepted`;
const NONE_IN_FILE = `${CANNOT} the current file holds none`;

const REFUSALS: readonly string[] = [HELD, NO_POLICY, NO_FILE, REFUSED_FILE, NONE_IN_FILE];

/** Whether an error line is one of the fixed texts here, which quote nothing. */
export function isKeepRefusal(line: string): boolean {
  return REFUSALS.includes(line);
}

/**
 * The `keep` field of a request: absent, or a list that holds each known name
 * at most once. Undefined for anything else.
 */
export function readKeep(value: unknown): readonly WithheldSetting[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 1) return undefined;
  if (value.length === 0) return [];
  return value[0] === TELEMETRY_SALT_SETTING ? [TELEMETRY_SALT_SETTING] : undefined;
}

type Descriptors = Record<string, PropertyDescriptor>;

/** The own properties of an object, taken without running a getter. */
function ownProperties(value: unknown): Descriptors | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return Object.getOwnPropertyDescriptors(value) as Descriptors;
}

/** A copy of those properties with one of them set. */
function withProperty(properties: Descriptors, key: string, value: unknown): object {
  return Object.defineProperties({}, { ...properties, [key]: { value, enumerable: true } });
}

function currentSalt(current: InstallationFileRead): { salt: string } | { error: string } {
  if (current.status === 'absent') return { error: NO_FILE };
  const parsed = current.status === 'read' ? parseInstallation(current.value) : undefined;
  if (!parsed?.ok) return { error: REFUSED_FILE };
  const { installation } = parsed;
  const salt = isFleetInstallationV2(installation) ? installation.policy?.telemetry?.salt : undefined;
  return salt === undefined ? { error: NONE_IN_FILE } : { salt };
}

export type KeepResult =
  | { readonly ok: true; readonly candidate: HostDraftCandidate }
  | { readonly ok: false; readonly error: string };

/**
 * A copy of the candidate that holds the telemetry salt of the current file.
 * The candidate itself is not changed. Refused when the candidate has a salt
 * of its own or no telemetry policy, and when the file yields none.
 */
export function keepWithheldSetting(current: InstallationFileRead, candidate: unknown): KeepResult {
  const root = ownProperties(candidate);
  const policy = ownProperties(root?.policy?.value);
  const telemetry = ownProperties(policy?.telemetry?.value);
  if (!root || !policy || !telemetry) return { ok: false, error: NO_POLICY };
  if (Object.hasOwn(telemetry, 'salt')) return { ok: false, error: HELD };
  const found = currentSalt(current);
  if ('error' in found) return { ok: false, error: found.error };
  const kept = withProperty(telemetry, 'salt', found.salt);
  const copy = withProperty(root, 'policy', withProperty(policy, 'telemetry', kept));
  return { ok: true, candidate: copy as HostDraftCandidate };
}
