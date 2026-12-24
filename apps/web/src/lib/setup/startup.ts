// Setup-mode start-up (onboarding settings UI plan, U3, third part): the pure
// environment check, the one bounded read of the setup token file and the
// start-up sequence that `instrumentation.ts` runs before the first request.
// The environment is copied into one record of the named variables and decoded
// once; every later read uses the decoded value. A refusal names the variable,
// never its value. No `console.*`.
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, writeSync } from "node:fs";
import { types } from "node:util";

import { createCodec } from "@fleet/shared";
import type { CodecEnv } from "@fleet/shared";

import { configureSetupRuntime } from "./runtime";

/** The longest environment value and the longest token file, in bytes. */
const MAX_BYTES = 4096;
const MIN_PORT_FD = 3;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,}$/;
const DECIMAL_PATTERN = /^[0-9]{1,9}$/;

const SETUP_ENV_NAMES = [
  "FLEET_SETUP_MODE",
  "FLEET_DEPLOYMENT",
  "FLEET_API_TOKEN_FILE",
  "FLEET_API_SERVICE_TOKEN_FILE",
  "__NEXT_PRIVATE_ORIGIN",
  "PORT",
  "FLEET_SETUP_API_SOCKET",
  "FLEET_SETUP_TOKEN_FILE",
  "FLEET_SETUP_PORT_FD",
] as const;

type Name = (typeof SETUP_ENV_NAMES)[number];

const optionalText = { optional: { kind: "string", maxLength: MAX_BYTES } } as const;

const codecEnv: CodecEnv = { isProxy: types.isProxy };

/** Every named variable is an optional string of at most 4,096 characters. */
const environmentCodec = createCodec("web.setup.startup-environment", {
  kind: "object",
  exact: true,
  fields: {
    FLEET_SETUP_MODE: optionalText,
    FLEET_DEPLOYMENT: optionalText,
    FLEET_API_TOKEN_FILE: optionalText,
    FLEET_API_SERVICE_TOKEN_FILE: optionalText,
    __NEXT_PRIVATE_ORIGIN: optionalText,
    PORT: optionalText,
    FLEET_SETUP_API_SOCKET: optionalText,
    FLEET_SETUP_TOKEN_FILE: optionalText,
    FLEET_SETUP_PORT_FD: optionalText,
  },
}, codecEnv);

/** The environment a caller hands in: strings or absent. */
export type SetupEnvironment = { [name: string]: string | undefined };

/** The verdict of `evaluateSetupStartup`; a refusal names a variable only. */
export type SetupStartupVerdict =
  | { readonly mode: "normal" }
  | {
      readonly mode: "setup";
      readonly port: number;
      readonly socketPath: string;
      readonly tokenFile: string;
      readonly portFd: number | null;
    }
  | { readonly mode: "refused"; readonly variable: string };

type Decoded = { readonly [N in Name]?: string };

function copyNamed(env: SetupEnvironment): Record<string, string> {
  const record: Record<string, string> = {};
  for (const name of SETUP_ENV_NAMES) {
    const value = Object.hasOwn(env, name) ? env[name] : undefined;
    if (typeof value === "string") {
      record[name] = value;
    }
  }
  return record;
}

function present(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

function parsePort(text: string | undefined): number | null {
  if (text === undefined || !DECIMAL_PATTERN.test(text)) {
    return null;
  }
  const port = Number(text);
  return port >= 1 && port <= 65535 && String(port) === text ? port : null;
}

function parsePortFd(text: string): number | null {
  if (!DECIMAL_PATTERN.test(text)) {
    return null;
  }
  const fd = Number(text);
  return fd >= MIN_PORT_FD && String(fd) === text ? fd : null;
}

function refusedName(decoded: Decoded, port: number | null): Name | null {
  if (present(decoded.FLEET_DEPLOYMENT)) {
    return "FLEET_DEPLOYMENT";
  }
  if (present(decoded.FLEET_API_TOKEN_FILE)) {
    return "FLEET_API_TOKEN_FILE";
  }
  if (present(decoded.FLEET_API_SERVICE_TOKEN_FILE)) {
    return "FLEET_API_SERVICE_TOKEN_FILE";
  }
  if (port === null) {
    return "PORT";
  }
  if (decoded.__NEXT_PRIVATE_ORIGIN !== `http://127.0.0.1:${port}`) {
    return "__NEXT_PRIVATE_ORIGIN";
  }
  if (!present(decoded.FLEET_SETUP_API_SOCKET)) {
    return "FLEET_SETUP_API_SOCKET";
  }
  if (!present(decoded.FLEET_SETUP_TOKEN_FILE)) {
    return "FLEET_SETUP_TOKEN_FILE";
  }
  return null;
}

/**
 * Decide whether this process may start. The switch starts setup mode when it is
 * exactly `1`. A value that is `1` only after trimming is refused, because the
 * API reads it as `1`. With any other value the answer is `normal`.
 */
export function evaluateSetupStartup(env: SetupEnvironment): SetupStartupVerdict {
  const record = copyNamed(env);
  if (record.FLEET_SETUP_MODE?.trim() !== "1") {
    return { mode: "normal" };
  }
  if (record.FLEET_SETUP_MODE !== "1") {
    return { mode: "refused", variable: "FLEET_SETUP_MODE" };
  }
  const result = environmentCodec.decode(record);
  if (!result.ok) {
    return { mode: "refused", variable: result.path ?? "environment" };
  }
  const decoded: Decoded = result.value;
  const port = parsePort(decoded.PORT);
  const refused = refusedName(decoded, port);
  if (refused !== null || port === null) {
    return { mode: "refused", variable: refused ?? "PORT" };
  }
  const fdText = decoded.FLEET_SETUP_PORT_FD;
  const portFd = fdText === undefined ? null : parsePortFd(fdText);
  if (fdText !== undefined && portFd === null) {
    return { mode: "refused", variable: "FLEET_SETUP_PORT_FD" };
  }
  return {
    mode: "setup",
    port,
    socketPath: decoded.FLEET_SETUP_API_SOCKET ?? "",
    tokenFile: decoded.FLEET_SETUP_TOKEN_FILE ?? "",
    portFd,
  };
}

/** The file operations the token read needs; each is one descriptor call. */
export type SetupFileAccess = {
  open(file: string): number;
  fstat(fd: number): { isFile: boolean; mode: number; size: number };
  read(fd: number, buffer: Buffer): number;
  close(fd: number): void;
};

const nodeFiles: SetupFileAccess = {
  // A link and a pipe do not open or do not pass the type check below.
  open: (file) => openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
  fstat: (fd) => {
    const stats = fstatSync(fd);
    return { isFile: stats.isFile(), mode: stats.mode, size: stats.size };
  },
  read: (fd, buffer) => readSync(fd, buffer, 0, buffer.length, 0),
  close: (fd) => closeSync(fd),
};

function readBounded(files: SetupFileAccess, fd: number): string | null {
  const stats = files.fstat(fd);
  if (!stats.isFile || (stats.mode & 0o777) !== 0o600 || stats.size > MAX_BYTES) {
    return null;
  }
  // One byte more than allowed, so a file that grew since the check is noticed.
  const bytes = Buffer.alloc(MAX_BYTES + 1);
  const length = files.read(fd, bytes);
  if (length > MAX_BYTES) {
    return null;
  }
  const text = bytes.toString("utf8", 0, length).replace(/\r?\n$/, "");
  return TOKEN_PATTERN.test(text) ? text : null;
}

/**
 * Read the setup token once: one open, every check on that descriptor (regular
 * file, mode 600, at most 4 KiB, token text). Any failure is `null`.
 */
export function readSetupToken(file: string, files: SetupFileAccess = nodeFiles): string | null {
  let fd: number | null = null;
  try {
    fd = files.open(file);
    return readBounded(files, fd);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        files.close(fd);
      } catch {
        // The descriptor is already gone; nothing is left to release.
      }
    }
  }
}

/** The injectable parts of the start-up sequence. */
export type SetupStartupDeps = {
  readonly env?: SetupEnvironment;
  readonly exit?: (code: number) => void;
  readonly files?: SetupFileAccess;
  readonly writeLine?: (line: string) => void;
  readonly writeFd?: (fd: number, text: string) => void;
  readonly randomId?: () => string;
};

function refuse(deps: SetupStartupDeps, variable: string): void {
  const writeLine = deps.writeLine ?? ((line: string) => process.stderr.write(`${line}\n`));
  writeLine(`setup mode refused to start: check ${variable}`);
  (deps.exit ?? ((code: number) => process.exit(code)))(1);
}

/**
 * Run the set-up sequence: evaluate, read the token once, scrub the file and
 * descriptor variables, configure the runtime, report the port. A refusal
 * writes one line naming the variable and exits with code 1.
 */
export function runSetupStartup(deps: SetupStartupDeps = {}): void {
  const env = deps.env ?? process.env;
  const verdict = evaluateSetupStartup(env);
  if (verdict.mode === "normal") {
    return;
  }
  if (verdict.mode === "refused") {
    refuse(deps, verdict.variable);
    return;
  }
  delete env.FLEET_SETUP_TOKEN_FILE;
  delete env.FLEET_SETUP_PORT_FD;
  const token = readSetupToken(verdict.tokenFile, deps.files);
  if (token === null) {
    refuse(deps, "FLEET_SETUP_TOKEN_FILE");
    return;
  }
  configureAndReport(deps, verdict, token);
}

function configureAndReport(
  deps: SetupStartupDeps,
  verdict: Extract<SetupStartupVerdict, { mode: "setup" }>,
  token: string,
): void {
  const writeFd = deps.writeFd ?? ((fd: number, text: string) => void writeSync(fd, text));
  let activityFd = verdict.portFd;
  const onActivity = (): void => {
    if (activityFd === null) {
      return;
    }
    try {
      writeFd(activityFd, "activity\n");
    } catch {
      activityFd = null;
    }
  };
  configureSetupRuntime({
    token,
    socketPath: verdict.socketPath,
    webPort: verdict.port,
    randomId: deps.randomId ?? (() => randomBytes(32).toString("base64url")),
    ...(verdict.portFd === null ? {} : { onActivity }),
  });
  if (verdict.portFd === null) {
    return;
  }
  try {
    writeFd(verdict.portFd, `${verdict.port}\n`);
  } catch {
    activityFd = null;
    refuse(deps, "FLEET_SETUP_PORT_FD");
  }
}
