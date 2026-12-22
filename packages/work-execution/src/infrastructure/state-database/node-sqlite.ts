/**
 * Node's built-in SQLite module, loaded only when a caller asks for it.
 *
 * Never import `node:sqlite` by value: that would load SQLite for every command, print Node's
 * experimental warning before the filter below is installed, and stop a Node without the module
 * from starting. Type-only references are fine.
 */

export type NodeSqlite = typeof import('node:sqlite');

type EmitWarning = (...args: unknown[]) => void;

/** The part of `process` the loader reads. */
export interface BuiltinModuleHost {
  readonly getBuiltinModule?: (id: string) => unknown;
}

/** The part of `process` the warning filter replaces. */
export interface WarningHost {
  emitWarning: EmitWarning;
}

const SQLITE_WARNING_TYPE = 'ExperimentalWarning';
const SQLITE_WARNING_TEXT = 'SQLite is an experimental feature';

const filteredHosts = new WeakSet<WarningHost>();

/**
 * Loads `node:sqlite` at the moment of the call. Returns `null` when the running Node has no
 * usable module; it never throws and never returns a partial module, so the caller can refuse.
 */
export function loadNodeSqlite(host: BuiltinModuleHost = process): NodeSqlite | null {
  try {
    const loaded = host.getBuiltinModule?.('node:sqlite') as Partial<NodeSqlite> | undefined;
    return typeof loaded?.DatabaseSync === 'function' ? (loaded as NodeSqlite) : null;
  } catch {
    return null;
  }
}

/** Matches the call Node itself makes: a text and a type name. Every other form is unknown. */
function isSqliteWarning(warning: unknown, type: unknown): boolean {
  return type === SQLITE_WARNING_TYPE && typeof warning === 'string' && warning.startsWith(SQLITE_WARNING_TEXT);
}

/**
 * Drops Node's experimental warning about SQLite and passes every other warning on unchanged.
 * A second installation on the same host has no effect.
 */
export function installSqliteWarningFilter(host: WarningHost = process as WarningHost): void {
  if (filteredHosts.has(host)) return;
  filteredHosts.add(host);
  const original = host.emitWarning;
  host.emitWarning = function (this: unknown, ...args: unknown[]): void {
    if (isSqliteWarning(args[0], args[1])) return;
    original.apply(this, args);
  };
}
