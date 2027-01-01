/** Pure parsing and comparison of check sandbox versions against `origin/main`.
 * Every answer is a typed result, never a throw, and carries versions and fixed
 * words only — never a host path or file text. */
import type { DoctorStatus } from './types.js';
export const GATE_SANDBOX_CONF_PATH = '/etc/fleet-v2/gate-sandbox.conf';
export const MAX_SANDBOX_TEXT_BYTES = 65536;
export const NO_GATE_SANDBOX_VERSIONS_PROBE = Symbol('no-gate-sandbox-versions-probe');
export interface GateSandboxVersionsProbeResult { readonly outcome: 'pass' | 'fail' | 'unknown'; readonly reason: string }
export type NamedSandboxVersions =
  | { readonly outcome: 'ok'; readonly node: string; readonly yarn: string }
  | { readonly outcome: 'unknown'; readonly reason: string };
const PLAIN_PATH = /^(\/[A-Za-z0-9._@+-]+)+$/;
const NO_DOT_SEGMENT = /\/\.\.?(?:\/|$)/;
const EXCLUDED_MOUNTS = new Set(['/usr', '/bin', '/sbin']);
const VERSION_CHARS = /^[0-9]+(?:\.[0-9]+)*$/;
const plainPath = (v: string): boolean => PLAIN_PATH.test(v) && !NO_DOT_SEGMENT.test(v);
const overLimit = (t: string): boolean => Buffer.byteLength(t, 'utf8') > MAX_SANDBOX_TEXT_BYTES;
const versionParts = (text: string | undefined, min: number, max: number): readonly bigint[] | undefined => {
  if (text === undefined || text.length > 20 || !VERSION_CHARS.test(text)) return undefined;
  const pieces = text.split('.');
  return pieces.length >= min && pieces.length <= max ? pieces.map(BigInt) : undefined;
};
const fits = (named: string, wanted: string): boolean => {
  const listed = versionParts(named, 3, 3), asked = versionParts(wanted, 1, 3);
  return listed !== undefined && asked !== undefined && asked.every((p, i) => p === listed[i]);
};
const plainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
const ownString = (value: object, key: string): string | undefined => {
  const d = Object.getOwnPropertyDescriptor(value, key);
  return d !== undefined && 'value' in d && typeof d.value === 'string' ? d.value : undefined;
};
type NamedVersion =
  | { readonly outcome: 'known'; readonly version: string }
  | { readonly outcome: 'unknown'; readonly reason: string };
interface NamedVersionDetails { readonly node: NamedVersion; readonly yarn: NamedVersion }
const namedVersion = (tool: string, versions: readonly string[]): NamedVersion => {
  const [version] = versions;
  if (version === undefined) return { outcome: 'unknown', reason: `no ${tool} version in the sandbox configuration` };
  if (versions.length > 1) return { outcome: 'unknown', reason: `more than one ${tool} version in the sandbox configuration` };
  return { outcome: 'known', version };
};
/**
 * The lines that count, in the grammar of `bin/gate-sandbox` (`blank` is a space or a tab, as
 * in its `read -r word rest`; a carriage return is no blank and so belongs to the value):
 *
 *   entry = [blanks] word blanks value [blanks]
 *   mount = ("ro" | "rw") plain-path
 *   yarn  = a mount whose path ends in "/yarn/" number "." number "." number
 *   repo  = "ro" and a plain path that ends in "/.git"
 *   path  = "path" plain-path *(":" plain-path); the last line of this word counts
 *
 * A matcher takes a whole line or ignores it. Comments, other words and any other path are ignored.
 */
interface ConfigEntry { readonly word: string; readonly value: string }
const configEntries = (text: string): readonly ConfigEntry[] => text.split('\n').map((line) => {
  const [word = '', ...rest] = line.split(/[ \t]+/).filter((piece) => piece !== '');
  return { word, value: rest.join(' ') };
});
const mountPath = ({ word, value }: ConfigEntry): string | undefined =>
  (word === 'ro' || word === 'rw') && plainPath(value) ? value : undefined;
const yarnMountVersion = (entry: ConfigEntry): string | undefined => {
  const [folder, version] = mountPath(entry)?.split('/').slice(-2) ?? [];
  return folder === 'yarn' && versionParts(version, 3, 3) !== undefined ? version : undefined;
};
const repositoryMount = (entry: ConfigEntry): string | undefined =>
  entry.word === 'ro' && entry.value.endsWith('/.git') ? mountPath(entry) : undefined;
const isDefined = (value: string | undefined): value is string => value !== undefined;
/** The versions in the first `path` folder that lies in a listed folder of its own. */
const nodePathVersions = (entries: readonly ConfigEntry[]): readonly string[] => {
  const folders = entries.filter((entry) => entry.word === 'path').at(-1)?.value.split(':') ?? [];
  if (!folders.every(plainPath)) return [];
  const mounts = entries.map(mountPath).filter(isDefined).filter((mount) => !EXCLUDED_MOUNTS.has(mount));
  const first = folders.find((folder) => mounts.some((mount) => `${folder}/`.startsWith(`${mount}/`)));
  return (first ?? '').split('/').map((segment) => segment.replace(/^v/, ''))
    .filter((segment) => versionParts(segment, 3, 3) !== undefined);
};
const parseNamedSandboxVersions = (text: string): NamedVersionDetails => {
  const entries = configEntries(text);
  return {
    node: namedVersion('node', nodePathVersions(entries)),
    yarn: namedVersion('yarn', entries.map(yarnMountVersion).filter(isDefined)),
  };
};
export function namedSandboxVersions(text: string): NamedSandboxVersions {
  if (overLimit(text)) return { outcome: 'unknown', reason: 'the sandbox configuration cannot be read' };
  const named = parseNamedSandboxVersions(text);
  if (named.node.outcome === 'unknown') return { outcome: 'unknown', reason: named.node.reason };
  if (named.yarn.outcome === 'unknown') return { outcome: 'unknown', reason: named.yarn.reason };
  return { outcome: 'ok', node: named.node.version, yarn: named.yarn.version };
}
export const repositoryGitDir = (text: string): string | undefined => {
  if (overLimit(text)) return undefined;
  const dirs = configEntries(text).map(repositoryMount).filter(isDefined);
  return dirs.length === 1 ? dirs[0] : undefined;
};
const nvmrcVersion = (text: string | undefined): string | undefined => {
  if (text === undefined || overLimit(text)) return undefined;
  const trimmed = text.trim(), version = trimmed.startsWith('v') ? trimmed.slice(1) : trimmed;
  return versionParts(version, 1, 3) !== undefined ? version : undefined;
};
const packageManagerVersion = (text: string | undefined): string | undefined => {
  if (text === undefined || overLimit(text)) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (!plainRecord(parsed)) return undefined;
  const value = ownString(parsed, 'packageManager');
  const match = value === undefined ? null : /^yarn@([0-9.]+)$/.exec(value);
  return match !== null && versionParts(match[1], 3, 3) !== undefined ? match[1] : undefined;
};
const same = (named: string, wanted: string): boolean => named === wanted;
interface ToolVerdict { readonly kind: 'fit' | 'differ' | 'unknown'; readonly phrase: string }
const toolVerdict = (
  tool: string, named: string, wanted: string | undefined, missing: string, matches: (a: string, b: string) => boolean,
): ToolVerdict => {
  if (wanted === undefined) return { kind: 'unknown', phrase: missing };
  if (matches(named, wanted)) return { kind: 'fit', phrase: `${tool} ${named} fits ${wanted}` };
  return { kind: 'differ', phrase: `${tool} ${named} is listed, the repository asks for ${wanted}` };
};
const namedToolVerdict = (
  tool: string, named: NamedVersion, wanted: string | undefined, missing: string,
  matches: (a: string, b: string) => boolean,
): ToolVerdict => {
  if (named.outcome === 'unknown') return { kind: 'unknown', phrase: named.reason };
  return toolVerdict(tool, named.version, wanted, missing, matches);
};
/** Compare the three bounded host texts; a proven difference wins over unknown. */
export function compareSandboxVersions(
  config: string | undefined, nvmrc?: string, packageJson?: string,
): GateSandboxVersionsProbeResult {
  if (config === undefined) return { outcome: 'unknown', reason: 'no sandbox configuration' };
  if (overLimit(config)) return { outcome: 'unknown', reason: 'the sandbox configuration cannot be read' };
  const named = parseNamedSandboxVersions(config);
  const verdicts = [
    namedToolVerdict('node', named.node, nvmrcVersion(nvmrc), 'no usable node version in the repository', fits),
    namedToolVerdict('yarn', named.yarn, packageManagerVersion(packageJson), 'no usable yarn version in the repository', same),
  ];
  if (verdicts.every((v) => v.kind === 'fit'))
    return { outcome: 'pass', reason: verdicts.map((v) => v.phrase).join(', ') };
  return {
    outcome: verdicts.some((v) => v.kind === 'differ') ? 'fail' : 'unknown',
    reason: verdicts.filter((v) => v.kind !== 'fit').map((v) => v.phrase).join('; '),
  };
}
/** Status and detail of the `gate-sandbox-versions` line; no host alias or path. */
export function gateSandboxVersionsVerdict(raw: unknown): readonly [DoctorStatus, string] {
  if (raw === NO_GATE_SANDBOX_VERSIONS_PROBE)
    return ['UNKNOWN', 'gate sandbox versions probe not available'];
  let read: GateSandboxVersionsProbeResult | undefined;
  try {
    if (plainRecord(raw)) {
      const d = Object.getOwnPropertyDescriptor(raw, 'outcome');
      const outcome = d !== undefined && 'value' in d ? d.value : undefined;
      const reason = ownString(raw, 'reason');
      if ((outcome === 'pass' || outcome === 'fail' || outcome === 'unknown') &&
          reason !== undefined && reason.length <= 300 && /^[A-Za-z0-9., ;:-]+$/.test(reason)) {
        read = { outcome, reason };
      }
    }
  } catch { read = undefined; }
  return read === undefined
    ? ['UNKNOWN', 'gate sandbox versions probe result could not be read']
    : [read.outcome.toUpperCase() as DoctorStatus, read.reason];
}
