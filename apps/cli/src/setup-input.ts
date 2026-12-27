/**
 * Boundary text of `fleet-v2 setup --ui`: the command arguments, the named
 * environment values and the web child's pipe lines are decoded once by one
 * `createCodec` schema and return typed results (never a thrown error for
 * hostile text). No value read from the boundary is echoed in a refusal.
 */

import { types } from 'node:util';

import { createCodec, type RootCodecSchema } from '@fleet/shared';

export const DEFAULT_WEB_PORT = 3000;
export const MAX_BOUNDARY_BYTES = 256;
export const MAX_SOCKET_PATH_BYTES = 104;
export const SETUP_BUILD_COMMAND = 'yarn build';

export const SETUP_MESSAGES = {
  argumentTooLong: 'setup: argument exceeds 256 bytes',
  invalidArguments: 'setup: invalid arguments',
  invalidEnvironment: 'setup: invalid environment',
  deploymentSet: 'setup: FLEET_DEPLOYMENT must not be set',
  buildMissing: `setup: build not found; run ${SETUP_BUILD_COMMAND}`,
  tempDirectoryFailed: 'setup: could not create the temporary directory',
  socketPathTooLong: 'setup: socket path is too long',
  tokenWriteFailed: 'setup: could not write the token file',
  spawnFailed: 'setup: could not start a child process',
  lineTooLong: 'setup: web pipe line exceeds 256 bytes',
  invalidLine: 'setup: invalid web pipe line',
  readyTimeout: 'setup: start limit exceeded',
  childEnded: 'setup: child process ended',
} as const;

const SETUP_INPUT_SCHEMA = {
  kind: 'object',
  exact: true,
  fields: {
    arguments: {
      optional: {
        kind: 'object',
        exact: true,
        fields: {
          ui: { optional: { kind: 'literal', value: true } },
          help: { optional: { kind: 'literal', value: true } },
          'web-port': { optional: { kind: 'string', maxLength: 5, pattern: '[1-9][0-9]{0,4}' } },
        },
      },
    },
    environment: {
      optional: {
        kind: 'object',
        exact: true,
        fields: {
          FLEET_DEPLOYMENT: { optional: { kind: 'string', maxLength: 4096 } },
          FLEET_STATE_DIR: { optional: { kind: 'string', maxLength: 4096 } },
        },
      },
    },
    line: { optional: { kind: 'string', maxLength: MAX_BOUNDARY_BYTES } },
  },
} as const satisfies RootCodecSchema;

const SETUP_INPUT_CODEC = createCodec('cli.setup.input', SETUP_INPUT_SCHEMA, { isProxy: types.isProxy });

export type RawRecord = Record<string, unknown>;

export function defineOwn(target: RawRecord, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

export type SetupArgumentsResult =
  | { readonly ok: true; readonly help: boolean; readonly webPort: number }
  | { readonly ok: false; readonly message: string };

type ArgumentToken =
  | { readonly ok: false }
  | {
      readonly ok: true;
      readonly key: string;
      readonly value: unknown;
      readonly consumesNext: boolean;
    };

function readArgumentToken(token: string): ArgumentToken {
  if (token === 'help' || token === '-h' || token === '--help') {
    return { ok: true, key: 'help', value: true, consumesNext: false };
  }
  if (!token.startsWith('--') || token === '--') {
    return { ok: false };
  }
  const body = token.slice(2);
  const separator = body.indexOf('=');
  const key = separator === -1 ? body : body.slice(0, separator);
  if (key.length === 0) {
    return { ok: false };
  }
  if (separator !== -1) {
    return { ok: true, key, value: body.slice(separator + 1), consumesNext: false };
  }
  if (key === 'ui' || key === 'help') {
    return { ok: true, key, value: true, consumesNext: false };
  }
  if (key === 'web-port') {
    return { ok: true, key, value: undefined, consumesNext: true };
  }
  // Keep unknown and reserved flag names visible to the schema so they are
  // refused by its exact-key and reserved-key rules, never assigned to a map.
  return { ok: true, key, value: true, consumesNext: false };
}

function withinArgumentBound(token: unknown): token is string {
  return typeof token === 'string' && Buffer.byteLength(token, 'utf8') <= MAX_BOUNDARY_BYTES;
}

/**
 * Decode the command arguments once through the shared schema. A typed refusal
 * (never an exception): bad shape, oversize text, unknown key, reserved key,
 * missing `--ui`, repeated flag or a port outside 1-65535 are all refused with
 * one fixed usage message (the size bound has its own fixed message).
 */
export function decodeSetupArguments(argv: readonly string[]): SetupArgumentsResult {
  if (!Array.isArray(argv)) {
    return { ok: false, message: SETUP_MESSAGES.invalidArguments };
  }
  const boundMessage = checkArgumentBounds(argv);
  if (boundMessage !== undefined) {
    return { ok: false, message: boundMessage };
  }
  const parsed = parseArgumentList(argv);
  if (!parsed.ok) {
    return parsed;
  }
  const decoded = SETUP_INPUT_CODEC.decode({ arguments: parsed.raw });
  if (!decoded.ok || decoded.value.arguments === undefined) {
    return { ok: false, message: SETUP_MESSAGES.invalidArguments };
  }
  const args = decoded.value.arguments;
  if (args.help === true) {
    return { ok: true, help: true, webPort: DEFAULT_WEB_PORT };
  }
  if (args.ui !== true) {
    return { ok: false, message: SETUP_MESSAGES.invalidArguments };
  }
  const portText = args['web-port'];
  if (portText === undefined) {
    return { ok: true, help: false, webPort: DEFAULT_WEB_PORT };
  }
  return parseWebPort(portText);
}

function checkArgumentBounds(argv: readonly string[]): string | undefined {
  for (const token of argv) {
    if (!withinArgumentBound(token)) {
      if (typeof token !== 'string') {
        return SETUP_MESSAGES.invalidArguments;
      }
      return SETUP_MESSAGES.argumentTooLong;
    }
  }
  return undefined;
}

function consumeNextArgument(
  argv: readonly string[],
  index: number,
): { readonly ok: true; readonly value: string; readonly index: number } | { readonly ok: false; readonly message: string } {
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('--')) {
    return { ok: false, message: SETUP_MESSAGES.invalidArguments };
  }
  return { ok: true, value: next, index: index + 1 };
}

function parseArgumentList(
  argv: readonly string[],
): { readonly ok: true; readonly raw: RawRecord } | { readonly ok: false; readonly message: string } {
  const raw: RawRecord = {};
  const seen = new Set<string>();
  let index = 0;
  while (index < argv.length) {
    const parsed = readArgumentToken(argv[index] ?? '');
    if (!parsed.ok) {
      return { ok: false, message: SETUP_MESSAGES.invalidArguments };
    }
    if (seen.has(parsed.key)) {
      return { ok: false, message: SETUP_MESSAGES.invalidArguments };
    }
    seen.add(parsed.key);
    let value = parsed.value;
    if (parsed.consumesNext) {
      const consumed = consumeNextArgument(argv, index);
      if (!consumed.ok) {
        return consumed;
      }
      index = consumed.index;
      value = consumed.value;
    }
    defineOwn(raw, parsed.key, value);
    index += 1;
  }
  return { ok: true, raw };
}

function parseWebPort(portText: string): SetupArgumentsResult {
  const webPort = Number(portText);
  if (webPort < 1 || webPort > 65535 || String(webPort) !== portText) {
    return { ok: false, message: SETUP_MESSAGES.invalidArguments };
  }
  return { ok: true, help: false, webPort };
}

export type SetupEnvironmentResult =
  | { readonly ok: true; readonly deployment: string | undefined; readonly stateDir: string | undefined }
  | { readonly ok: false; readonly message: string };

const NAMED_ENVIRONMENT_KEYS = ['FLEET_DEPLOYMENT', 'FLEET_STATE_DIR'] as const;

export function readOwnData(source: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}

/**
 * Decode the named environment values the command reads once through the same
 * schema. A typed refusal (never an exception): a wrong type, a non-text value
 * or an oversize named value is invalid. Other environment names are not part
 * of this record; they are copied or deleted for the children as step 4 says.
 */
export function decodeSetupEnvironment(env: NodeJS.ProcessEnv): SetupEnvironmentResult {
  if (typeof env !== 'object' || env === null) {
    return { ok: false, message: SETUP_MESSAGES.invalidEnvironment };
  }
  const raw: RawRecord = {};
  for (const name of NAMED_ENVIRONMENT_KEYS) {
    const value = readOwnData(env, name);
    if (value !== undefined) {
      defineOwn(raw, name, value);
    }
  }
  const decoded = SETUP_INPUT_CODEC.decode({ environment: raw });
  if (!decoded.ok || decoded.value.environment === undefined) {
    return { ok: false, message: SETUP_MESSAGES.invalidEnvironment };
  }
  const environment = decoded.value.environment;
  return {
    ok: true,
    deployment: environment.FLEET_DEPLOYMENT,
    stateDir: environment.FLEET_STATE_DIR,
  };
}

export type SetupLineResult =
  | { readonly ok: true; readonly kind: 'activity' }
  | { readonly ok: true; readonly kind: 'port'; readonly port: number }
  | { readonly ok: false; readonly message: string };

const PORT_TEXT_PATTERN = /^[1-9][0-9]{0,4}$/;

/**
 * Decode one web pipe line once through the same schema. A typed refusal
 * (never an exception): over 256 bytes has its own fixed message, and every
 * unparseable, empty/null/wrong-type or reserved line is one fixed refusal.
 */
export function decodeSetupLine(rawLine: string): SetupLineResult {
  if (typeof rawLine !== 'string') {
    return { ok: false, message: SETUP_MESSAGES.invalidLine };
  }
  if (Buffer.byteLength(rawLine, 'utf8') > MAX_BOUNDARY_BYTES) {
    return { ok: false, message: SETUP_MESSAGES.lineTooLong };
  }
  const decoded = SETUP_INPUT_CODEC.decode({ line: rawLine });
  if (!decoded.ok || decoded.value.line === undefined) {
    return { ok: false, message: SETUP_MESSAGES.invalidLine };
  }
  const line = decoded.value.line;
  if (line === 'activity') {
    return { ok: true, kind: 'activity' };
  }
  if (PORT_TEXT_PATTERN.test(line)) {
    const port = Number(line);
    if (port >= 1 && port <= 65535) {
      return { ok: true, kind: 'port', port };
    }
  }
  return { ok: false, message: SETUP_MESSAGES.invalidLine };
}
