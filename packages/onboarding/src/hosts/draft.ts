/**
 * The draft step of the shared onboarding engine (plan section 5): operator
 * answers in, one v2 host entry out, plus the pure function that applies a
 * draft to a copy of the current installation. Nothing here touches a
 * filesystem, a subprocess, the network or the clock, and no rule of the file
 * format is decided here: `parseInstallation` stays the authority, so a draft
 * can only ever be a proposal the loader has the last word on.
 *
 * The safe-host rule is held by the loader (`isSafeSshHost`, copied there
 * from `WorkspaceAdapter` on purpose) and re-exported here: it is a safety
 * boundary every surface that builds ssh argv must hold, and importing a
 * context package into the engine would invert the dependency direction.
 */

import { isAbsolute } from 'node:path';

import {
  HOST_NAME_SECRET_REFUSAL,
  HOST_NAME_TOO_LONG,
  MAX_HOST_NAME_ARGUMENT_LENGTH,
  hostNameHasSecretShape,
  isSafeSshHost,
  isValidHostName,
  redactSecretShapes,
} from '@fleet/installation';
import type {
  AgyAcknowledgement,
  AgyHostRunnerSection,
  GateSlotSection,
  HostRole,
  HostRunnerSection,
  HostSection,
  HostTransport,
  OpencodeHostRunnerSection,
  RunnerCapabilityDeclaration,
} from '@fleet/installation';

/**
 * The safe-host rule itself lives in `@fleet/installation` (`isSafeSshHost`),
 * copied there from `WorkspaceAdapter` on purpose: the loader is the first
 * gate, and importing a context package into the engine would invert the
 * dependency direction. It is re-exported here so every surface that drafts
 * hosts keeps one import path for the rule it holds.
 */
export { isSafeSshHost };

/** The roles a host may hold; the loader refuses anything else. */
const HOST_ROLES: readonly HostRole[] = [
  'orchestrator',
  'lane-runner',
  'verifier',
];

/** Size bounds the loader's own host rules hold; the draft refuses early. */
const MAX_ROLES = 16;
const MAX_ROLE_ALIASES = 16;
const MAX_PATH_LENGTH = 1024;
const MAX_ALIAS_LENGTH = 255;
const MAX_CONTAINER_NAME_LENGTH = 64;
const MAX_TUNNEL_OFFSET = 1024;
const CONTAINER_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
/** Bounds on the copy of one present value an edit keeps. */
const MAX_KEPT_DEPTH = 4;
const MAX_KEPT_ITEMS = 1024;

/** The host fields an edit merges by a rule of their own, or that a draft must carry. */
type OwnRuleHostField = 'transport' | 'worktreeRoot' | 'roles' | 'roleAliases' | 'runner' | 'hostd';

/**
 * The fields an edit keeps when the draft leaves them out. Each record names
 * every field of its type, so the compiler refuses a new field that is missing.
 */
const KEPT_HOST_FIELDS: Readonly<Record<Exclude<keyof HostSection, OwnRuleHostField>, true>> = {
  sshAlias: true,
  container: true,
  tmpDir: true,
  ciRunnerSlots: true,
};
const KEPT_RUNNER_FIELDS: {
  readonly opencode: Readonly<Record<Exclude<keyof OpencodeHostRunnerSection, 'kind'>, true>>;
  readonly agy: Readonly<Record<Exclude<keyof AgyHostRunnerSection, 'kind'>, true>>;
} = {
  opencode: {
    port: true,
    rank: true,
    availability: true,
    tunnelOffset: true,
    authFile: true,
    capabilities: true,
    maxLanes: true,
    gateSlot: true,
    optional: true,
    projects: true,
  },
  agy: {
    port: true,
    rank: true,
    availability: true,
    tunnelOffset: true,
    authFile: true,
    capabilities: true,
    maxLanes: true,
    gateSlot: true,
    optional: true,
    agyMode: true,
    agyAcknowledgement: true,
    guard: true,
    worktreeHost: true,
  },
};
/**
 * The runner fields that also survive a change of the runner kind: every field both kinds carry. The
 * compiler refuses a new common field that is missing here.
 */
const FIELDS_KEPT_ACROSS_KINDS: Readonly<
  Record<Exclude<keyof OpencodeHostRunnerSection & keyof AgyHostRunnerSection, 'kind'>, true>
> = {
  port: true,
  rank: true,
  availability: true,
  tunnelOffset: true,
  authFile: true,
  capabilities: true,
  maxLanes: true,
  gateSlot: true,
  optional: true,
};

/**
 * A plain data record: an object whose prototype is `Object.prototype` or
 * `null`. Everything a draft reads off a hostile runtime value is read through
 * this check first, so a class instance or a falsy value is refused, never run.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/**
 * Read one own data property of a plain record without running a getter: an
 * accessor property reads as absent. Wrapped in `try/catch` so a hostile
 * `Object.getOwnPropertyDescriptor` can never throw through the draft.
 */
function ownDataValue(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) {
      return undefined;
    }
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined) {
      return undefined;
    }
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      // An accessor is never run: a getter's value is untrusted by definition.
      return undefined;
    }
    return descriptor.value;
  } catch {
    return undefined;
  }
}

/**
 * True when `key` is an own accessor property of `record`. The getter is never
 * run; a descriptor that cannot be read counts as an accessor, so the caller
 * refuses it instead of treating the field as absent.
 */
function isOwnAccessor(record: object, key: string): boolean {
  try {
    if (!Object.hasOwn(record, key)) {
      return false;
    }
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    return descriptor === undefined || 'get' in descriptor || 'set' in descriptor;
  } catch {
    return true;
  }
}

/**
 * Copy one own data property by descriptor, never by assignment: an own
 * `"__proto__"` data property assigned onto a fresh `{}` triggers the
 * inherited setter and is dropped, so a key the unknown-root-key check must
 * see disappears. A null-prototype target plus `defineProperty` keeps it.
 */
function copyOwnDataProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * Copy a plain record's own data properties, skipping accessors. A hostile
 * value never throws and never runs a getter; what it carries as plain data
 * survives, everything else is omitted. A null-prototype target plus
 * `copyOwnDataProperty` keeps an own `__proto__` from setting the copy's
 * prototype.
 */
function copyOwnData(record: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(record)) {
    return undefined;
  }
  try {
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(record)) {
      if (Object.hasOwn(record, key)) {
        const descriptor = Object.getOwnPropertyDescriptor(record, key);
        if (
          descriptor !== undefined &&
          descriptor.get === undefined &&
          descriptor.set === undefined
        ) {
          copyOwnDataProperty(out, key, descriptor.value);
        }
      }
    }
    return out;
  } catch {
    return undefined;
  }
}

/** An opencode runner as the operator described it. */
export interface OpencodeHostRunnerDraft {
  readonly kind: 'opencode';
  /** The opencode server's port on its own host, 1..65535. */
  readonly port: number;
  /**
   * How far above the port the bundled runner program dials the server; absent
   * means 1. The loader owns the exact value the bundled program implements.
   */
  readonly tunnelOffset?: number;
  /** Absolute path of the auth file on the orchestrator. */
  readonly authFile?: string;
  readonly maxLanes?: number;
  readonly capabilities?: RunnerCapabilityDeclaration;
  /** The host-wide gate-slot throttle the host already declares (KF-30b). */
  readonly gateSlot?: GateSlotSection;
  /** True when the runner may be absent without blocking; absent means required. */
  readonly optional?: boolean;
}

/** An agy runner as the operator described it; `full` needs its mode typed. */
export interface AgyHostRunnerDraft {
  readonly kind: 'agy';
  readonly agyMode: 'edit-only' | 'full';
  /** The acknowledgement the security text was confirmed with, when `full`. */
  readonly agyAcknowledgement?: AgyAcknowledgement;
  readonly port: number;
  /** How far above the port the bundled runner program dials; absent means 1. */
  readonly tunnelOffset?: number;
  readonly authFile?: string;
  readonly maxLanes?: number;
  readonly capabilities?: RunnerCapabilityDeclaration;
  /** The host-wide gate-slot throttle the host already declares (KF-30b). */
  readonly gateSlot?: GateSlotSection;
  /** True when the runner may be absent without blocking; absent means required. */
  readonly optional?: boolean;
}

/** One drafted runner, discriminated by the kind that selects its fields. */
export type HostRunnerDraft = OpencodeHostRunnerDraft | AgyHostRunnerDraft;

/** Everything a surface collects before it can draft one host. */
export interface HostDraftInput {
  /** The installation host name this entry is filed under. */
  readonly name: string;
  readonly transport: HostTransport;
  /** Required for an `ssh` transport, absent for a `local` one. */
  readonly sshAlias?: string;
  /** Optional lowercase container name the host's runner runs in. */
  readonly container?: string;
  /**
   * Optional one-ssh-alias-per-held-role map: an ssh host may give a role a
   * different alias than the host's own. Every key must be a role the host
   * holds, and every value passes the loader's safe-host rule.
   */
  readonly roleAliases?: Readonly<Partial<Record<HostRole, string>>>;
  readonly worktreeRoot: string;
  readonly tmpDir?: string;
  readonly roles: readonly HostRole[];
  readonly runner?: HostRunnerDraft;
}

/** One drafted host: the name it is filed under and the entry itself. */
export interface HostDraft {
  readonly name: string;
  readonly host: HostSection;
}

/** A drafted host, or the reasons it cannot be drafted. */
export type HostDraftResult =
  | { readonly ok: true; readonly draft: HostDraft }
  | { readonly ok: false; readonly errors: readonly string[] };

/** Port range a runner may declare; the loader enforces the same bounds. */
function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * Copy the four declaration fields a v2 file may carry. A `source` is
 * derived by the loader and is never a file field (D4), so a draft that
 * carries one is refused instead of silently dropped.
 */
function copyCapabilityDeclaration(
  declaration: RunnerCapabilityDeclaration,
  path: string,
  errors: string[],
): RunnerCapabilityDeclaration | undefined {
  if (Object.hasOwn(declaration, 'source')) {
    errors.push(
      `${path}.source: is derived by the loader and is never drafted`,
    );
    return undefined;
  }
  // The declaration is read through own-data guards: a hostile value (a
  // getter-carrying field, a non-plain object) is refused, never run and
  // never a throw.
  const fields = copyOwnData(declaration);
  if (fields === undefined) {
    errors.push(`${path}: must be plain data`);
    return undefined;
  }
  const networkEgressRestricted = ownDataValue(fields, 'networkEgressRestricted');
  const cpuAndMemoryLimited = ownDataValue(fields, 'cpuAndMemoryLimited');
  const processTreeTermination = ownDataValue(fields, 'processTreeTermination');
  const filesystemScope = ownDataValue(fields, 'filesystemScope');
  if (
    networkEgressRestricted === undefined ||
    cpuAndMemoryLimited === undefined ||
    processTreeTermination === undefined ||
    filesystemScope === undefined
  ) {
    errors.push(`${path}: must carry the four capability fields`);
    return undefined;
  }
  return {
    networkEgressRestricted,
    cpuAndMemoryLimited,
    processTreeTermination,
    filesystemScope,
  } as RunnerCapabilityDeclaration;
}

/** Tunnel-offset range a runner may declare; the loader enforces the same bounds. */
function isValidTunnelOffset(value: unknown): boolean {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_TUNNEL_OFFSET
  );
}

/**
 * Validate the runner's `optional` field through the own-accessor guard: an
 * accessor is refused as a plain-data error, a non-boolean as a type error,
 * and a valid boolean is returned for the `common` block.
 */
function validateRunnerOptional(
  input: unknown,
  optional: unknown,
  path: string,
  errors: string[],
): boolean | undefined {
  if (isOwnAccessor(input as object, 'optional')) {
    errors.push(`${path}.optional: must be a plain data property`);
    return undefined;
  }
  if (optional !== undefined && typeof optional !== 'boolean') {
    errors.push(`${path}.optional: must be a boolean`);
    return undefined;
  }
  return typeof optional === 'boolean' ? optional : undefined;
}

/**
 * Accept only an absolute auth-file path; anything else supplied is recorded
 * and read as absent.
 */
function readAbsoluteAuthFile(
  rawAuthFile: unknown,
  path: string,
  errors: string[],
): string | undefined {
  const authFile =
    typeof rawAuthFile === 'string' && isAbsolute(rawAuthFile)
      ? rawAuthFile
      : undefined;
  if (rawAuthFile !== undefined && authFile === undefined) {
    errors.push(`${path}.authFile: must be an absolute path`);
  }
  return authFile;
}

/**
 * The runner fields both kinds share, assembled in the exact key order the
 * v2 writer emits; a field absent from the draft is absent from the block.
 */
function buildCommonRunnerFields(
  fields: Record<string, unknown>,
  port: unknown,
  tunnelOffset: unknown,
  authFile: string | undefined,
  capabilities: RunnerCapabilityDeclaration | undefined,
  optional: boolean | undefined,
) {
  return {
    port: port as number,
    ...(tunnelOffset !== undefined ? { tunnelOffset: tunnelOffset as number } : {}),
    ...(authFile !== undefined ? { authFile } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(fields.maxLanes !== undefined
      ? { maxLanes: fields.maxLanes as number }
      : {}),
    ...(fields.gateSlot !== undefined
      ? { gateSlot: fields.gateSlot as GateSlotSection }
      : {}),
    ...(optional !== undefined ? { optional } : {}),
  };
}

/**
 * Build the `runner` block in the key order the v2 writer emits, or record
 * why it cannot be built. The `agy` fields appear only on an agy runner, so
 * the union stays exact. The runner is read through own-data guards, so a
 * hostile runtime value is refused, never run and never a throw.
 */
function buildHostRunner(
  input: unknown,
  path: string,
  errors: string[],
): HostRunnerSection | undefined {
  const fields = copyOwnData(input);
  if (fields === undefined) {
    errors.push(`${path}: must be plain data`);
    return undefined;
  }
  const port = fields.port;
  if (typeof port !== 'number' || !isValidPort(port)) {
    errors.push(`${path}.port: must be an integer 1..65535`);
  }
  const tunnelOffset = fields.tunnelOffset;
  if (tunnelOffset !== undefined && !isValidTunnelOffset(tunnelOffset)) {
    errors.push(
      `${path}.tunnelOffset: must be an integer from 0 to ${MAX_TUNNEL_OFFSET}`,
    );
  }
  const optional = validateRunnerOptional(input, fields.optional, path, errors);
  const authFile = readAbsoluteAuthFile(fields.authFile, path, errors);
  const capabilities =
    fields.capabilities === undefined
      ? undefined
      : copyCapabilityDeclaration(
          fields.capabilities as RunnerCapabilityDeclaration,
          `${path}.capabilities`,
          errors,
        );
  const common = buildCommonRunnerFields(
    fields,
    port,
    tunnelOffset,
    authFile,
    capabilities,
    optional,
  );
  if (fields.kind === 'agy') {
    return {
      kind: 'agy',
      ...common,
      agyMode: fields.agyMode as 'edit-only' | 'full',
      ...(fields.agyAcknowledgement !== undefined
        ? { agyAcknowledgement: fields.agyAcknowledgement as AgyAcknowledgement }
        : {}),
    };
  }
  return { kind: 'opencode', ...common };
}

/**
 * Draft one host entry from collected answers.
 *
 * Refused here, before any probe runs: an input that is not plain data, an
 * alias that is not a safe ssh host, an alias on a `local` transport or a
 * missing one on an `ssh` transport, relative or oversized paths, sparse or
 * unknown roles, malformed container and role-alias maps, and runner ports or
 * tunnel offsets outside their bounds. Nothing hostile ever runs and no
 * operator value is echoed in a refusal. Everything else the file format
 * says — the loader's host rules, the dial-port collision rule, the agy
 * isolation floor — is the loader's answer, not this function's.
 */
export function draftHost(rawInput: unknown): HostDraftResult {
  // Hostile runtime input is refused, never run: no getter is invoked and
  // nothing throws, whatever the caller hands over.
  const notObject: HostDraftResult = {
    ok: false,
    errors: ['hosts: host draft is not an object'],
  };
  if (!isPlainRecord(rawInput)) {
    return notObject;
  }
  let nameDescriptor: PropertyDescriptor | undefined;
  try {
    nameDescriptor = Object.getOwnPropertyDescriptor(rawInput, 'name');
  } catch {
    return notObject;
  }
  if (
    nameDescriptor !== undefined &&
    (nameDescriptor.get !== undefined || nameDescriptor.set !== undefined)
  ) {
    return { ok: false, errors: ['hosts: host name is unreadable'] };
  }
  const fields = copyOwnData(rawInput);
  if (fields === undefined) {
    return notObject;
  }
  const name = nameDescriptor?.value;
  if (typeof name !== 'string') {
    return notObject;
  }
  if (name === '') {
    return {
      ok: false,
      errors: ['hosts: the host name must be a non-empty string'],
    };
  }
  if (name.length > MAX_HOST_NAME_ARGUMENT_LENGTH) {
    return { ok: false, errors: [HOST_NAME_TOO_LONG] };
  }
  if (hostNameHasSecretShape(name)) {
    return { ok: false, errors: [HOST_NAME_SECRET_REFUSAL] };
  }
  return validateHostFields(fields, name);
}

/** The filesystem separators `sanitizeToken` also strips. */
const SEPARATORS = /[\\/\\]/g;

/** True when `text` contains a secret shape or a filesystem separator. */
export function hasSecretShape(text: string): boolean {
  SEPARATORS.lastIndex = 0;
  return hostNameHasSecretShape(text) || SEPARATORS.test(text);
}

/** Replace every secret-shaped span and separator in `text` with `<redacted>`. */
export function sanitizeToken(text: string): string {
  return redactSecrets(text).replace(SEPARATORS, '<redacted>');
}

/** Replace every secret-shaped span in `text` (separators stay) with `<redacted>`. */
export function redactSecrets(text: string): string {
  return redactSecretShapes(text, '<redacted>');
}


/**
 * The path prefix an error names a host by. The name is operator input, so it
 * is echoed only when it is a valid host name that cannot be mistaken for a
 * secret (short, no long alphanumeric run); anything else gets a fixed label.
 */
function hostPath(name: string): string {
  return `hosts.${screenHostName(name)}`;
}

/**
 * The one screening rule for a host name an operator-facing message would
 * echo: the name itself only when it is a valid host name of at most 32
 * characters with no run of 12 or more alphanumerics and no secret shape
 * (a superset of `sanitizeToken`), otherwise the fixed label `<invalid-name>`.
 */
export function screenHostName(name: string): string {
  return typeof name === 'string' &&
    isValidHostName(name) &&
    name.length <= 32 &&
    !/[A-Za-z0-9]{12,}/.test(name) &&
    !hasSecretShape(name)
    ? name
    : '<invalid-name>';
}

/**
 * True when `value` is an alias the loader's safe-host rule accepts within the
 * draft's own length bound.
 */
function isValidSshAlias(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    isSafeSshHost(value) &&
    value.length <= MAX_ALIAS_LENGTH
  );
}

/**
 * The transport and its alias coherence: `ssh` requires a safe alias, `local`
 * forbids one. The alias value never appears in a message.
 */
function validateTransportAndAlias(
  fields: Record<string, unknown>,
  path: string,
  errors: string[],
): void {
  const transport = fields.transport;
  if (transport !== 'ssh' && transport !== 'local') {
    errors.push(`${path}.transport: must be "local" or "ssh"`);
  }
  const sshAlias = fields.sshAlias;
  if (transport === 'ssh') {
    if (sshAlias === undefined) {
      errors.push(`${path}.sshAlias: required when transport is "ssh"`);
    } else if (!isValidSshAlias(sshAlias)) {
      errors.push(
        `${path}.sshAlias: must match ^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+$ and must not start with "-", so it can never be read as an ssh option`,
      );
    }
  } else if (sshAlias !== undefined) {
    errors.push(`${path}.sshAlias: must be absent when transport is "local"`);
  }
}

/**
 * One absolute-path field: `worktreeRoot` is required, `tmpDir` optional, and
 * an accepted value is at most `MAX_PATH_LENGTH` characters.
 */
function validateHostPath(
  value: unknown,
  fieldPath: string,
  required: boolean,
  errors: string[],
): void {
  if (!required && value === undefined) {
    return;
  }
  if (typeof value !== 'string' || !isAbsolute(value)) {
    errors.push(`${fieldPath}: must be an absolute path`);
  } else if (value.length > MAX_PATH_LENGTH) {
    errors.push(`${fieldPath}: must be at most ${MAX_PATH_LENGTH} characters`);
  }
}

/**
 * The roles array: dense, bounded, and every element a known host role read
 * through the own-data guard. The roles that pass are returned in order.
 */
function validateHostRoles(
  rolesField: unknown,
  path: string,
  errors: string[],
): HostRole[] {
  const validRoles: HostRole[] = [];
  if (!Array.isArray(rolesField)) {
    errors.push(`${path}.roles: must be an array of host roles`);
    return validRoles;
  }
  if (rolesField.length === 0) {
    errors.push(`${path}.roles: at least one role is required`);
  }
  if (rolesField.length > MAX_ROLES) {
    errors.push(`${path}.roles: must hold at most ${MAX_ROLES} roles`);
  }
  // No more are read than a host may hold: the error above already refuses the draft.
  for (let index = 0; index < Math.min(rolesField.length, MAX_ROLES); index += 1) {
    if (!Object.hasOwn(rolesField, index)) {
      // A sparse array is refused: a hole would draft a silent undefined role.
      errors.push(
        `${path}.roles[${index}]: must be a dense array of known host roles`,
      );
      continue;
    }
    const role = ownDataValue(rolesField, String(index));
    if (typeof role !== 'string' || !HOST_ROLES.includes(role as HostRole)) {
      errors.push(`${path}.roles[${index}]: must be a known host role`);
      continue;
    }
    validRoles.push(role as HostRole);
  }
  return validRoles;
}

/**
 * The optional container name: non-empty, untrimmed-free, length-bounded and
 * lowercase by the container pattern. Absent means nothing to check.
 */
function validateContainerName(
  container: unknown,
  path: string,
  errors: string[],
): void {
  if (container === undefined) {
    return;
  }
  if (
    typeof container !== 'string' ||
    container === '' ||
    container !== container.trim()
  ) {
    errors.push(
      `${path}.container: must be a non-empty lowercase container name without leading or trailing whitespace`,
    );
  } else if (container.length > MAX_CONTAINER_NAME_LENGTH) {
    errors.push(
      `${path}.container: must be at most ${MAX_CONTAINER_NAME_LENGTH} characters`,
    );
  } else if (!CONTAINER_NAME_PATTERN.test(container)) {
    errors.push(
      `${path}.container: must be a lowercase container name matching ^[a-z0-9][a-z0-9-]*$`,
    );
  }
}

/**
 * The optional role-alias map: plain data, `ssh`-only, bounded in count, with
 * every key a held role and every value a safe ssh host. The guarded map is
 * returned for the drafted host, or `undefined` when it is absent or refused.
 */
function validateRoleAliases(
  roleAliasesField: unknown,
  transport: unknown,
  validRoles: readonly HostRole[],
  path: string,
  errors: string[],
): Record<string, unknown> | undefined {
  const aliases = copyOwnData(roleAliasesField);
  if (roleAliasesField !== undefined && aliases === undefined) {
    errors.push(
      `${path}.roleAliases: must be an object mapping held roles to safe ssh hosts`,
    );
    return undefined;
  }
  if (aliases === undefined) {
    return undefined;
  }
  if (transport !== 'ssh') {
    errors.push(
      `${path}.roleAliases: must be absent when transport is "local"`,
    );
  }
  const aliasKeys = Object.keys(aliases);
  if (aliasKeys.length > MAX_ROLE_ALIASES) {
    errors.push(
      `${path}.roleAliases: must hold at most ${MAX_ROLE_ALIASES} role aliases`,
    );
  }
  // As for the roles: no more are checked than a host may hold.
  for (const key of aliasKeys.slice(0, MAX_ROLE_ALIASES)) {
    if (!HOST_ROLES.includes(key as HostRole)) {
      errors.push(`${path}.roleAliases: every key must be a known host role`);
      continue;
    }
    if (!validRoles.includes(key as HostRole)) {
      errors.push(`${path}.roleAliases.${key}: the host does not hold that role`);
      continue;
    }
    const alias = aliases[key];
    if (typeof alias !== 'string' || !isSafeSshHost(alias)) {
      errors.push(
        `${path}.roleAliases: every value must match the loader's safe ssh host rule`,
      );
    }
  }
  return aliases;
}

/**
 * The one field validator: `draftHost` runs it on the operator's input and
 * `applyHostDraft` runs it again on the candidate host before `ok: true`, so
 * a hand-built draft cannot carry a field the loader would refuse.
 */
function validateHostFields(
  fields: Record<string, unknown>,
  name: string,
): HostDraftResult {
  const path = hostPath(name);
  const errors: string[] = [];

  validateTransportAndAlias(fields, path, errors);

  validateHostPath(fields.worktreeRoot, `${path}.worktreeRoot`, true, errors);
  validateHostPath(fields.tmpDir, `${path}.tmpDir`, false, errors);

  const validRoles = validateHostRoles(fields.roles, path, errors);

  validateContainerName(fields.container, path, errors);

  const aliases = validateRoleAliases(
    fields.roleAliases,
    fields.transport,
    validRoles,
    path,
    errors,
  );

  const runner =
    fields.runner === undefined
      ? undefined
      : buildHostRunner(fields.runner, `${path}.runner`, errors);

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const host: HostSection = {
    transport: fields.transport as HostTransport,
    ...(fields.transport === 'ssh'
      ? { sshAlias: fields.sshAlias as string }
      : {}),
    ...(fields.container !== undefined
      ? { container: fields.container as string }
      : {}),
    ...(aliases !== undefined
      ? { roleAliases: aliases as Partial<Record<HostRole, string>> }
      : {}),
    worktreeRoot: fields.worktreeRoot as string,
    ...(fields.tmpDir !== undefined ? { tmpDir: fields.tmpDir as string } : {}),
    roles: [...validRoles],
    ...(runner !== undefined ? { runner } : {}),
  };
  return { ok: true, draft: { name, host } };
}

/**
 * The candidate an apply produces: a v2 file value that the loader may still
 * refuse. It is deliberately not typed as `FleetInstallationV2`, because a
 * first write starts from nothing and has no forge mode, an orchestrator or a
 * lane runner yet — `parseInstallation` reports those, and the caller fills
 * them in. Typing it as an accepted file would assert a guarantee no check
 * has established yet.
 */
export interface HostDraftCandidate {
  readonly schemaVersion: 2;
  readonly hosts: Readonly<Record<string, HostSection>>;
  readonly [section: string]: unknown;
}

/**
 * An installation value whose hosts may receive a draft. A hostile `current`
 * (accessor-carrying or non-plain fields) is read through own-data guards, so
 * no getter ever runs and nothing throws.
 */
export function baseV2File(current: unknown): HostDraftCandidate | undefined {
  if (current === undefined || current === null) {
    return { schemaVersion: 2, hosts: {} };
  }
  if (typeof current !== 'object' || Array.isArray(current)) {
    return undefined;
  }
  // Read through the own data properties: an accessor never runs, so a
  // throwing getter is refused, not executed.
  if (ownDataValue(current, 'schemaVersion') !== 2) {
    return undefined;
  }
  const hostsField = ownDataValue(current, 'hosts');
  const hosts = copyOwnData(hostsField) ?? {};
  return {
    ...copyOwnData(current),
    schemaVersion: 2,
    hosts: hosts as Readonly<Record<string, HostSection>>,
  };
}

/** The candidate file, or the reason there is none, with its errors. */
export type ApplyHostDraftResult =
  | { readonly ok: true; readonly candidate: HostDraftCandidate }
  | {
      readonly ok: false;
      /**
       * Why no candidate exists: the mode refused the name (`exists` on an
       * add, `missing` on an edit) or the current file is not a v2 file the
       * draft can apply to (`not-v2`).
       */
      readonly reason: 'exists' | 'missing' | 'not-v2' | 'invalid';
      readonly errors: readonly string[];
    };

/**
 * How the draft is applied: `add` files a new host and refuses a name that
 * is already in the file; `edit` replaces an existing host and refuses a
 * name that is not there. Neither mode silently upgrades to the other.
 */
export type ApplyHostDraftMode = 'add' | 'edit';

/**
 * The alias map the merged host carries when the draft omits one: the draft's
 * own map wins as supplied; otherwise the inherited map survives only while
 * the drafted host is an ssh host, pruned to the roles the draft still holds.
 */
function pruneInheritedRoleAliases(
  guardedAliases: Record<string, unknown> | undefined,
  drafted: HostSection,
): Partial<Record<HostRole, string>> | undefined {
  if (drafted.roleAliases !== undefined) {
    // The draft's own alias map wins as supplied.
    return drafted.roleAliases;
  }
  if (guardedAliases === undefined || drafted.transport !== 'ssh') {
    return undefined;
  }
  const pruned: Partial<Record<HostRole, string>> = {};
  const draftedRoles = drafted.roles;
  const draftedRolesLength =
    Array.isArray(draftedRoles)
      ? (ownDataValue(draftedRoles, 'length') as number | undefined)
      : undefined;
  if (typeof draftedRolesLength !== 'number') {
    return undefined;
  }
  for (let index = 0; index < draftedRolesLength; index += 1) {
    const role = ownDataValue(draftedRoles as unknown as object, String(index));
    if (typeof role !== 'string') {
      continue;
    }
    const alias = guardedAliases[role];
    if (typeof alias === 'string') {
      copyOwnDataProperty(pruned as Record<string, unknown>, role, alias);
    }
  }
  return Object.keys(pruned).length > 0 ? pruned : undefined;
}

/**
 * A copy of one present value made of plain data only, read without running a
 * getter. `undefined` when any part of it is not plain data.
 */
function copyPlainValue(value: unknown, depth: number): unknown {
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
    return value;
  }
  if (depth >= MAX_KEPT_DEPTH) {
    return undefined;
  }
  try {
    return Array.isArray(value)
      ? copyPlainArray(value, depth)
      : copyPlainObject(value, depth);
  } catch {
    return undefined;
  }
}

function copyPlainArray(value: readonly unknown[], depth: number): unknown[] | undefined {
  const length = ownDataValue(value, 'length');
  if (typeof length !== 'number' || length > MAX_KEPT_ITEMS) {
    return undefined;
  }
  const out: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const item = copyPlainValue(ownDataValue(value, String(index)), depth + 1);
    if (item === undefined) {
      return undefined;
    }
    out.push(item);
  }
  return out;
}

function copyPlainObject(value: unknown, depth: number): Record<string, unknown> | undefined {
  const fields = copyOwnData(value);
  // `copyOwnData` leaves an accessor out: a shorter copy means there was one.
  if (fields === undefined || Object.keys(fields).length !== Object.keys(value as object).length) {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(fields)) {
    if (field === undefined) {
      continue;
    }
    const copy = copyPlainValue(field, depth + 1);
    if (copy === undefined) {
      return undefined;
    }
    copyOwnDataProperty(out, key, copy);
  }
  return out;
}

/** The present values of `keys` that the drafted record leaves out. */
function keptFields(
  keys: readonly string[],
  present: Record<string, unknown>,
  drafted: object,
): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const key of keys) {
    if (ownDataValue(drafted, key) !== undefined) {
      continue;
    }
    const value = copyPlainValue(ownDataValue(present, key), 0);
    if (value !== undefined) {
      copyOwnDataProperty(kept, key, value);
    }
  }
  return kept;
}

/** The host fields to keep: the ssh alias only while the host stays on ssh. */
function keptHostKeys(drafted: HostSection, present: Record<string, unknown>): readonly string[] {
  const staysSsh = drafted.transport === 'ssh' && ownDataValue(present, 'transport') === 'ssh';
  return Object.keys(KEPT_HOST_FIELDS).filter((key) => key !== 'sshAlias' || staysSsh);
}

/**
 * The runner fields to keep. A runner of another kind keeps only the fields
 * both kinds carry, and an acknowledgement belongs to the
 * agy mode it was given for.
 */
function keptRunnerKeys(
  drafted: Record<string, unknown>,
  present: Record<string, unknown>,
): readonly string[] {
  const kind = ownDataValue(drafted, 'kind');
  if ((kind !== 'opencode' && kind !== 'agy') || ownDataValue(present, 'kind') !== kind) {
    return Object.keys(FIELDS_KEPT_ACROSS_KINDS);
  }
  const keys = Object.keys(KEPT_RUNNER_FIELDS[kind]);
  const mode = ownDataValue(drafted, 'agyMode');
  return mode === undefined || mode === ownDataValue(present, 'agyMode')
    ? keys
    : keys.filter((key) => key !== 'agyAcknowledgement');
}

/**
 * The runner the merged host carries: the draft's values win, and a field the
 * draft leaves out keeps the present runner's value. `undefined` when there is
 * nothing to add, so the drafted runner (or none) stands as it is.
 */
function mergeRunnerSection(
  guardedDraftedRunner: Record<string, unknown> | undefined,
  guardedExistingRunner: Record<string, unknown> | undefined,
): HostSection['runner'] | undefined {
  if (guardedDraftedRunner === undefined || guardedExistingRunner === undefined) {
    return undefined;
  }
  const kept = keptFields(
    keptRunnerKeys(guardedDraftedRunner, guardedExistingRunner),
    guardedExistingRunner,
    guardedDraftedRunner,
  );
  if (Object.keys(kept).length === 0) {
    return undefined;
  }
  return { ...guardedDraftedRunner, ...kept } as unknown as HostSection['runner'];
}

/**
 * The host an edit files. A field the draft supplies wins and a field it
 * leaves out keeps its present value. The exceptions: a change of transport
 * drops the ssh fields, a change of runner kind drops the old kind's own fields,
 * a draft without a runner has none, and a role alias survives only for a role
 * the drafted host still holds. Every present value is read through own-data
 * guards, so no getter runs and nothing throws.
 */
function mergeDraftedHost(
  existing: HostSection,
  drafted: HostSection,
): HostSection {
  const guardedExisting = copyOwnData(existing);
  const guardedRunner =
    guardedExisting === undefined
      ? undefined
      : copyOwnData(ownDataValue(guardedExisting, 'runner'));
  const guardedAliases =
    guardedExisting === undefined
      ? undefined
      : copyOwnData(ownDataValue(guardedExisting, 'roleAliases'));

  // The draft's nested fields are the caller's runtime values, not copies:
  // the runner and the roles array are read through own-data guards so a
  // getter is never invoked and nothing throws.
  const guardedDraftedRunner =
    drafted.runner === undefined
      ? undefined
      : copyOwnData(drafted.runner);

  const kept =
    guardedExisting === undefined
      ? {}
      : keptFields(keptHostKeys(drafted, guardedExisting), guardedExisting, drafted);
  const roleAliases = pruneInheritedRoleAliases(guardedAliases, drafted);
  const runner = mergeRunnerSection(guardedDraftedRunner, guardedRunner);

  const hostd = mergeHostd(
    drafted,
    guardedExisting === undefined
      ? undefined
      : copyOwnData(ownDataValue(guardedExisting, 'hostd')),
  );
  const { hostd: _draftedHostd, ...draftedWithoutHostd } = drafted;
  void _draftedHostd;

  return {
    ...draftedWithoutHostd,
    ...kept,
    ...(roleAliases !== undefined ? { roleAliases } : {}),
    ...(runner !== undefined ? { runner } : {}),
    ...(hostd !== undefined ? { hostd } : {}),
  };
}

/**
 * The host agent setting an edit carries: only an `ssh` host holds one; the
 * draft's own wins, else the existing one read through a copied own-data
 * record (a getter is never invoked, an unexpected shape is dropped).
 */
function mergeHostd(
  drafted: HostSection,
  existing: Record<string, unknown> | undefined,
): HostSection['hostd'] {
  if (drafted.transport !== 'ssh') {
    return undefined;
  }
  if (drafted.hostd !== undefined) {
    return drafted.hostd;
  }
  if (existing === undefined) {
    return undefined;
  }
  const mode = existing['mode'];
  if (mode !== 'off' && mode !== 'shadow' && mode !== 'on') {
    return undefined;
  }
  const sshAlias = existing['sshAlias'];
  if (sshAlias !== undefined && typeof sshAlias !== 'string') {
    return undefined;
  }
  return { mode, ...(sshAlias !== undefined ? { sshAlias } : {}) };
}

/**
 * The guarded scalar read over a copied own-data record: a value that is not
 * the expected plain type is absent, never carried.
 */
function readGuardedString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Apply one draft to a copy of the current installation value and return the
 * candidate file. The current value is never mutated: the candidate is a new
 * object whose `hosts` record is the current one plus the drafted entry. In
 * `add` mode a name already in the file is refused with `reason: "exists"`;
 * in `edit` mode a name that is not there is refused with `reason: "missing"`
 * and the fields the draft leaves out survive from the existing
 * entry.
 * A file of schema version 1 carries no hosts and converting one is a mapping
 * step of its own (the conversion forces the isolation acknowledgement), so
 * it is refused here rather than half-done.
 * A hostile draft (null, a primitive, a missing name, a non-plain host entry)
 * is refused, never thrown on, and never runs a getter.
 */
export function applyHostDraft(
  current: unknown,
  draft: HostDraft,
  mode: ApplyHostDraftMode,
): ApplyHostDraftResult {
  const draftFields = copyOwnData(draft);
  const name = readGuardedString(
    draftFields === undefined ? undefined : draftFields.name,
  );
  const host =
    draftFields === undefined ? undefined : copyOwnData(draftFields.host);
  if (name === undefined || host === undefined) {
    return {
      ok: false,
      reason: 'not-v2',
      errors: [
        'hosts: the draft must carry a name and a plain host entry',
      ],
    };
  }
  const base = baseV2File(current);
  if (base === undefined) {
    return {
      ok: false,
      reason: 'not-v2',
      errors: [
        "installation: hosts can only be added to a schema version 2 file; converting an older file is the caller's step",
      ],
    };
  }
  const exists = Object.hasOwn(base.hosts, name);
  if (mode === 'add' && exists) {
    return {
      ok: false,
      reason: 'exists',
      errors: [
        `${hostPath(name)}: already in the installation file; editing is a separate mode`,
      ],
    };
  }
  if (mode === 'edit' && !exists) {
    return {
      ok: false,
      reason: 'missing',
      errors: [
        `${hostPath(name)}: not in the installation file; adding is a separate mode`,
      ],
    };
  }
  const hostsRecord = { ...base.hosts };
  const merged =
    mode === 'edit'
      ? mergeDraftedHost(base.hosts[name], host as unknown as HostSection)
      : (host as unknown as HostSection);
  // The same field validation `draftHost` runs, on the host as it will be
  // filed: `roles: ["wizard"]` or `roleAliases: null` never reaches `ok: true`.
  const checked = validateHostFields(copyOwnData(merged) ?? {}, name);
  if (!checked.ok) {
    return { ok: false, reason: 'invalid', errors: checked.errors };
  }
  copyOwnDataProperty(hostsRecord, name, merged);
  return {
    ok: true,
    candidate: {
      ...base,
      hosts: hostsRecord,
    },
  };
}

/** Why a rename cannot be planned; no reason string contains either name. */
export type PlanHostRenameReason =
  | 'not-object'
  | 'unreadable'
  | 'not-v2'
  | 'hosts-not-object'
  | 'same-name'
  | 'secret-new-name'
  | 'invalid-new-name'
  | 'name-too-long'
  | 'missing'
  | 'exists';

/** A planned rename, or the reason there is no candidate. */
export type PlanHostRenameResult =
  | { readonly ok: true; readonly candidate: HostDraftCandidate }
  | { readonly ok: false; readonly reason: PlanHostRenameReason };

/**
 * The argument-only refusals of a rename, in their exact precedence: wrong
 * types, an over-long name, the same name, a secret-shaped new name, and a
 * new name the host-name rule refuses. `undefined` means the arguments are
 * checkable further.
 */
function validateRenameArguments(
  oldName: string,
  newName: string,
): PlanHostRenameReason | undefined {
  if (typeof oldName !== 'string' || typeof newName !== 'string') {
    return 'not-object';
  }
  if (
    oldName.length > MAX_HOST_NAME_ARGUMENT_LENGTH ||
    newName.length > MAX_HOST_NAME_ARGUMENT_LENGTH
  ) {
    return 'name-too-long';
  }
  if (oldName === newName) {
    return 'same-name';
  }
  if (hostNameHasSecretShape(newName)) {
    return 'secret-new-name';
  }
  if (!isValidHostName(newName)) {
    return 'invalid-new-name';
  }
  return undefined;
}

/**
 * True when any own property of `record` is an accessor. The getter is never
 * run; a descriptor that cannot be read counts as unreadable for the caller.
 */
function hasOwnAccessorProperty(record: Record<string, unknown>): boolean {
  for (const key of Object.keys(record)) {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (
      descriptor !== undefined &&
      (descriptor.get !== undefined || descriptor.set !== undefined)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * A null-prototype copy of every own data property of `source` except
 * `excludedKey`, copied by descriptor. `undefined` when any property is
 * missing its descriptor or carries an accessor, so the caller refuses the
 * record instead of copying it partially.
 */
function copyOwnDataExcluding(
  source: Record<string, unknown>,
  excludedKey: string,
): Record<string, unknown> | undefined {
  const target: Record<string, unknown> = Object.create(
    null,
  ) as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (key === excludedKey) {
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (
      descriptor === undefined ||
      descriptor.get !== undefined ||
      descriptor.set !== undefined
    ) {
      return undefined;
    }
    copyOwnDataProperty(target, key, descriptor.value);
  }
  return target;
}

/**
 * Plan one host-key rename: a new v2 root with the old entry moved to the new
 * key, unchanged, and every other own data property copied by descriptor. It
 * never mutates the input and never walks a host entry. Accessors on the root
 * or on a host entry are `unreadable`; the getter is never called.
 */
export function planHostRename(
  value: unknown,
  oldName: string,
  newName: string,
): PlanHostRenameResult {
  const argumentReason = validateRenameArguments(oldName, newName);
  if (argumentReason !== undefined) {
    return { ok: false, reason: argumentReason };
  }
  if (!isPlainRecord(value)) {
    return { ok: false, reason: 'not-object' };
  }
  const record = value as Record<string, unknown>;
  if (hasOwnAccessorProperty(record)) {
    return { ok: false, reason: 'unreadable' };
  }
  if (record.schemaVersion !== 2) {
    return { ok: false, reason: 'not-v2' };
  }
  const hosts = record.hosts;
  // `hosts` must be a plain object too: a class instance carries behaviour a
  // rename must not inherit, and its own entries are refused with the root
  // (HN1 fix round 2).
  if (!isPlainRecord(hosts)) {
    return { ok: false, reason: 'hosts-not-object' };
  }
  const hostsRecord = hosts as Record<string, unknown>;
  if (!Object.hasOwn(hostsRecord, oldName)) {
    return { ok: false, reason: 'missing' };
  }
  if (Object.hasOwn(hostsRecord, newName)) {
    return { ok: false, reason: 'exists' };
  }
  const oldEntryDescriptor = Object.getOwnPropertyDescriptor(hostsRecord, oldName);
  if (
    oldEntryDescriptor === undefined ||
    oldEntryDescriptor.get !== undefined ||
    oldEntryDescriptor.set !== undefined
  ) {
    return { ok: false, reason: 'unreadable' };
  }
  const newHosts = copyOwnDataExcluding(hostsRecord, oldName);
  if (newHosts === undefined) {
    return { ok: false, reason: 'unreadable' };
  }
  copyOwnDataProperty(newHosts, newName, oldEntryDescriptor.value);
  const newRoot = copyOwnDataExcluding(record, 'hosts');
  if (newRoot === undefined) {
    return { ok: false, reason: 'unreadable' };
  }
  newRoot.hosts = newHosts;
  return { ok: true, candidate: newRoot as HostDraftCandidate };
}
