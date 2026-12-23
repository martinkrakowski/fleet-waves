/**
 * The editable draft of an installation file that already exists. Pure: a
 * decoded value in, a version 2 candidate out. `parseInstallation` stays the
 * authority on what a file may hold.
 */

import { deriveInstallationModel, parseInstallation } from '@fleet/installation';
import type { FleetInstallation } from '@fleet/installation';

import type { HostDraftCandidate } from './hosts/draft.js';

export type CurrentDraftResult =
  | { readonly kind: 'current'; readonly candidate: HostDraftCandidate }
  | {
      readonly kind: 'converted';
      readonly candidate: HostDraftCandidate;
      /** A converted runner has no capability declaration until one is made. */
      readonly isolationRequired: true;
      /** Names of the sections of the old file that the draft does not hold. */
      readonly notCarried: readonly string[];
    }
  | { readonly kind: 'refused'; readonly errors: readonly string[] };

const RESERVED_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const ACCESSOR_ERROR = 'installation: must hold plain data properties only';
const RESERVED_ERROR = 'installation: must not use a reserved key';
const UNREADABLE_ERROR = 'installation: unreadable';

/** A value that cannot be copied as plain data; the message is the error line. */
class CopyRefusal extends Error {}

function copyProperty(source: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new CopyRefusal(ACCESSOR_ERROR);
  }
  return plainCopy(descriptor.value);
}

function copyArray(source: readonly unknown[]): unknown[] {
  return Array.from({ length: source.length }, (_, index) => copyProperty(source, String(index)));
}

function copyRecord(source: object): Record<string, unknown> {
  const prototype: unknown = Object.getPrototypeOf(source);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new CopyRefusal(ACCESSOR_ERROR);
  }
  const entries = Object.getOwnPropertyNames(source).map((key) => {
    if (RESERVED_KEYS.includes(key)) {
      throw new CopyRefusal(RESERVED_ERROR);
    }
    return [key, copyProperty(source, key)] as const;
  });
  return Object.fromEntries(entries);
}

/** A deep copy made through own data properties, so no getter ever runs. */
function plainCopy(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  return Array.isArray(value) ? copyArray(value) : copyRecord(value);
}

function convert(file: FleetInstallation): CurrentDraftResult {
  const { model, errors } = deriveInstallationModel(file);
  if (errors !== undefined && errors.length > 0) {
    return { kind: 'refused', errors };
  }
  // Copied again: a host name taken from a value of the old file is now a key.
  const draft = plainCopy(model) as {
    hosts: Record<string, { runner?: { capabilities?: unknown } }>;
    seats?: { costClass?: string }[];
  };
  for (const host of Object.values(draft.hosts)) {
    delete host.runner?.capabilities;
  }
  for (const seat of draft.seats ?? []) {
    seat.costClass ??= 'paid';
  }
  return {
    kind: 'converted',
    candidate: draft as unknown as HostDraftCandidate,
    isolationRequired: true,
    notCarried: Object.hasOwn(file, 'shelf') ? ['shelf'] : [],
  };
}

export function draftFromCurrent(value: unknown): CurrentDraftResult {
  try {
    const parsed = parseInstallation(plainCopy(value));
    if (!parsed.ok) {
      return { kind: 'refused', errors: parsed.errors };
    }
    if (parsed.installation.schemaVersion === 1) {
      return convert(parsed.installation);
    }
    return {
      kind: 'current',
      candidate: plainCopy(parsed.installation) as HostDraftCandidate,
    };
  } catch (error) {
    const line = error instanceof CopyRefusal ? error.message : UNREADABLE_ERROR;
    return { kind: 'refused', errors: [line] };
  }
}
