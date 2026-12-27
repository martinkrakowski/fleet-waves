/**
 * The folder of the detached gate jobs, resolved once from the operator
 * environment. `FLEET_GATE_JOBS_DIR` names it directly; otherwise
 * `FLEET_STATE_ROOT/gate-jobs` supplies it when the state root is set; with
 * both unset no option is passed and the adapter keeps its host default.
 *
 * The two named variables are copied into one record and decoded once through
 * one exact codec schema. A refusal is a usage error that names the variable
 * and never echoes its value.
 */

import { types } from 'node:util';

import { createCodec, type RootCodecSchema } from '@fleet/shared';
import type { DetachedGateJobsOptions } from '@fleet/work-execution';

import { CliUsageError } from './commands/payload.js';

const MAX_PATH_LENGTH = 4096;
const GATE_JOBS_DIR = 'FLEET_GATE_JOBS_DIR';
const STATE_ROOT = 'FLEET_STATE_ROOT';
const GATE_JOBS_SUBDIR = 'gate-jobs';
const ENV_NAMES = [GATE_JOBS_DIR, STATE_ROOT] as const;

type EnvName = (typeof ENV_NAMES)[number];

const OPTIONAL_TEXT = { optional: { kind: 'string', maxLength: MAX_PATH_LENGTH } } as const;

const ENV_SCHEMA = {
  kind: 'object',
  exact: true,
  fields: {
    FLEET_GATE_JOBS_DIR: OPTIONAL_TEXT,
    FLEET_STATE_ROOT: OPTIONAL_TEXT,
  },
} as const satisfies RootCodecSchema;

const ENV_CODEC = createCodec('cli.gate-jobs-root', ENV_SCHEMA, { isProxy: types.isProxy });

/** True for a C0 or C1 control character, NUL included. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function refusal(variable: EnvName): CliUsageError {
  return new CliUsageError(
    `${variable} must be an absolute path of at most ${MAX_PATH_LENGTH} characters without control characters or '..' segments`,
  );
}

function isUsablePath(value: string): boolean {
  return (
    value.startsWith('/') &&
    value.length <= MAX_PATH_LENGTH &&
    !hasControlCharacter(value) &&
    !value.split('/').includes('..')
  );
}

/** Only the two named own variables enter the schema; undefined values are absent. */
function copyNamed(env: Readonly<Record<string, unknown>>): Record<string, unknown> {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    if (Object.hasOwn(env, key)) throw new CliUsageError('gate jobs environment must not contain a reserved key');
  }
  const record: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const name of ENV_NAMES) {
    if (!Object.hasOwn(env, name)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(env, name);
    if (descriptor === undefined || !('value' in descriptor)) continue;
    if (descriptor.value !== undefined) record[name] = descriptor.value;
  }
  return record;
}

/**
 * Resolves the gate jobs adapter options from the operator environment.
 * Returns undefined when both variables are unset (the adapter default);
 * throws a CliUsageError naming the variable when a set value is invalid.
 */
export function resolveGateJobsOptions(
  env: Readonly<Record<string, string | undefined>>,
): DetachedGateJobsOptions | undefined {
  const decoded = ENV_CODEC.decode(copyNamed(env));
  if (!decoded.ok) {
    const variable = decoded.path === STATE_ROOT ? STATE_ROOT : GATE_JOBS_DIR;
    throw refusal(variable);
  }
  const explicit = decoded.value.FLEET_GATE_JOBS_DIR;
  const stateRoot = decoded.value.FLEET_STATE_ROOT;
  if (explicit !== undefined) {
    if (!isUsablePath(explicit)) throw refusal(GATE_JOBS_DIR);
    return { root: explicit };
  }
  if (stateRoot === undefined) return undefined;
  if (!isUsablePath(stateRoot)) throw refusal(STATE_ROOT);
  const root = stateRoot.endsWith('/') ? `${stateRoot}${GATE_JOBS_SUBDIR}` : `${stateRoot}/${GATE_JOBS_SUBDIR}`;
  if (!isUsablePath(root)) throw refusal(STATE_ROOT);
  return { root };
}
