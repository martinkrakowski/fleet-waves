/**
 * A pure runtime-input guard: deep-copies plain JSON-like data into frozen
 * objects and dense frozen arrays while refusing any Proxy and any own
 * accessor (`get`/`set`) without running a single Proxy trap or getter.
 *
 * Precondition of the zero-trap / zero-getter guarantee: the injected
 * `isProxy` must be a trusted, accurate, side-effect-free detector — in
 * production the `types.isProxy` predicate, passed in by infrastructure so
 * this module never imports a runtime-specific specifier. With an inaccurate
 * detector the function still never throws and still refuses accessors by
 * descriptor, but a missed Proxy's reflection traps may run.
 *
 * Like `plain-record.ts`, every bound comes from the exported limits, a
 * hostile Proxy trap or a throwing descriptor is a typed refusal (`hostile`),
 * and no input value or over-long key text is ever echoed into a refusal.
 *
 * Key-count bounds are enforced DURING enumeration, not after it: `snapRecord`
 * counts the own enumerable string keys with a `for...in` walk that exits at
 * `maxKeys + 1`, so an over-wide object is refused before any key list is
 * materialised. Only an object already known to carry at most `maxKeys`
 * enumerable string keys reaches the single `Reflect.ownKeys` read that
 * classifies hidden keys (symbols, non-enumerables) and the exact total —
 * detecting those is impossible without enumerating them. (`snapArray` checks
 * its `length` bound and runs a bounded `for...in` walk that refuses over-long
 * or non-index own enumerable keys and stops at a polluted prototype's
 * inherited keys before calling `Reflect.ownKeys`.)
 *
 * Refusal paths are bounded by `boundPath`: control characters (including
 * CR, LF, and TAB) are replaced with `?`, and a path longer than
 * `MAX_REFUSAL_PATH_LENGTH` (256) is truncated to 253 characters plus
 * `'...'`.
 */

export type IsProxy = (value: unknown) => boolean;

export interface PlainDataLimits {
  readonly maxDepth: number;
  readonly maxKeys: number;
  readonly maxArrayLength: number;
  readonly maxNodes: number;
  readonly maxStringLength: number;
}

// Frozen so a caller cannot mutate the shared defaults at runtime (e.g.
// `maxNodes = Infinity`) and silently bypass the resource bounds; the resolver
// below spreads this into a fresh, private copy per call.
export const DEFAULT_PLAIN_DATA_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 16,
  maxKeys: 128,
  maxArrayLength: 1024,
  maxNodes: 4096,
  maxStringLength: 16_384,
});

export type PlainDataRefusalReason =
  | 'proxy'
  | 'accessor'
  | 'not-plain'
  | 'not-enumerable'
  | 'symbol-key'
  | 'sparse-array'
  | 'too-deep'
  | 'too-many-keys'
  | 'too-many-items'
  | 'too-many-nodes'
  | 'too-long'
  | 'cycle'
  | 'unsupported-type'
  | 'detector-threw'
  | 'hostile'
  | 'invalid-limits'
  | 'non-finite-number'
  | 'negative-zero';

export type PlainDataSnapshot =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: PlainDataRefusalReason; readonly path: string | null };

const LIMIT_KEYS: readonly string[] = [
  'maxDepth',
  'maxKeys',
  'maxArrayLength',
  'maxNodes',
  'maxStringLength',
];

const CANONICAL_INDEX = /^(0|[1-9][0-9]*)$/;

const INVALID_LIMITS: PlainDataSnapshot = Object.freeze({
  ok: false,
  reason: 'invalid-limits',
  path: null,
});

interface SnapshotState {
  /** The path whose traversal was in flight, `null` before any object read. */
  inFlight: string | null;
}

interface NodeCount {
  nodes: number;
}

const MAX_REFUSAL_PATH_LENGTH = 256;

/** Sanitizes a refusal path: control characters become `?`, over-long paths
 * are truncated to keep the result at or under 256 characters. */
function boundPath(path: string | null): string | null {
  if (path === null) {
    return null;
  }
  // eslint-disable-next-line no-control-regex -- the sanitizer's job is replacing control characters, not matching text containing them
  const sanitized = path.replace(/[\u0000-\u001f\u007f]/g, '?');
  if (sanitized.length > MAX_REFUSAL_PATH_LENGTH) {
    return `${sanitized.slice(0, MAX_REFUSAL_PATH_LENGTH - 3)}...`;
  }
  return sanitized;
}

function refusal(reason: PlainDataRefusalReason, path: string | null): PlainDataSnapshot {
  return { ok: false, reason, path: boundPath(path) };
}

export function snapshotPlainData(
  value: unknown,
  isProxy: IsProxy,
  limits?: Partial<PlainDataLimits>,
): PlainDataSnapshot {
  const state: SnapshotState = { inFlight: null };
  try {
    if (typeof isProxy !== 'function') {
      return refusal('detector-threw', null);
    }
    let resolvedLimits = DEFAULT_PLAIN_DATA_LIMITS;
    if (limits !== undefined) {
      const normalized = normalizeLimits(limits, isProxy);
      if (!normalized.ok) {
        return INVALID_LIMITS;
      }
      resolvedLimits = normalized.limits;
    }
    const count: NodeCount = { nodes: 0 };
    return snap(value, isProxy, resolvedLimits, 0, null, new Set<object>(), state, count);
  } catch {
    return { ok: false, reason: 'hostile', path: boundPath(state.inFlight) };
  }
}

/**
 * Whether a candidate `limits` argument may be trusted enough to read bounds
 * from it. The FIRST operation on it is the injected detector: a hostile or
 * revoked Proxy as `limits` is `invalid-limits`, never `hostile`, because a
 * caller-supplied argument is malformed input, not a hostile runtime value.
 */
function normalizeLimits(
  limits: unknown,
  isProxy: IsProxy,
): { ok: true; limits: PlainDataLimits } | { ok: false } {
  let notProxy: boolean;
  try {
    notProxy = isProxy(limits) === false;
  } catch {
    return { ok: false };
  }
  if (!notProxy) {
    return { ok: false };
  }
  // Every reflection operation below (`Array.isArray`, the prototype read,
  // `Reflect.ownKeys`, the descriptor reads) can itself throw on a hostile
  // value — a revoked Proxy, for instance, may return `false` from the
  // detector yet throw on any other operation. Such a failure is malformed
  // input, so it must surface as `invalid-limits`, never escape to the outer
  // catch and become `hostile`.
  try {
    return normalizeTrustedLimits(limits);
  } catch {
    return { ok: false };
  }
}

function normalizeTrustedLimits(
  limits: unknown,
): { ok: true; limits: PlainDataLimits } | { ok: false } {
  if (typeof limits !== 'object' || limits === null || Array.isArray(limits)) {
    return { ok: false };
  }
  const prototype = Object.getPrototypeOf(limits);
  if (prototype !== Object.prototype && prototype !== null) {
    return { ok: false };
  }
  const resolved = { ...DEFAULT_PLAIN_DATA_LIMITS };
  for (const key of Reflect.ownKeys(limits)) {
    if (typeof key === 'symbol' || !LIMIT_KEYS.includes(key)) {
      return { ok: false };
    }
    const descriptor = Object.getOwnPropertyDescriptor(limits, key);
    if (descriptor === undefined
      || descriptor.get !== undefined
      || descriptor.set !== undefined
      || !descriptor.enumerable) {
      return { ok: false };
    }
    const raw: unknown = descriptor.value;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) {
      return { ok: false };
    }
    if (key === 'maxNodes' && raw < 1) {
      return { ok: false };
    }
    resolved[key as keyof PlainDataLimits] = raw;
  }
  return { ok: true, limits: resolved };
}

function snapNumber(value: number, path: string | null): PlainDataSnapshot {
  if (!Number.isFinite(value)) {
    return refusal('non-finite-number', path);
  }
  if (Object.is(value, -0)) {
    return refusal('negative-zero', path);
  }
  return { ok: true, value };
}

function snap(
  value: unknown,
  isProxy: IsProxy,
  limits: PlainDataLimits,
  depth: number,
  path: string | null,
  ancestors: Set<object>,
  state: SnapshotState,
  count: NodeCount,
): PlainDataSnapshot {
  count.nodes += 1;
  if (count.nodes > limits.maxNodes) {
    return refusal('too-many-nodes', path);
  }
  state.inFlight = path;
  if (value === null) {
    return { ok: true, value };
  }
  if (typeof value === 'boolean') {
    return { ok: true, value };
  }
  if (typeof value === 'number') {
    return snapNumber(value, path);
  }
  if (typeof value === 'string') {
    return value.length > limits.maxStringLength
      ? refusal('too-long', path)
      : { ok: true, value };
  }
  if (typeof value !== 'object') {
    // `function`, `bigint`, `symbol`, `undefined`
    return refusal('unsupported-type', path);
  }
  // The detector runs FIRST, before `Array.isArray`, the prototype read, the
  // own-keys read, or any other operation that could observe a trap.
  let notProxy: boolean;
  try {
    notProxy = isProxy(value) === false;
  } catch {
    return refusal('detector-threw', path);
  }
  if (!notProxy) {
    return refusal('proxy', path);
  }
  if (ancestors.has(value)) {
    return refusal('cycle', path);
  }
  const isArray = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  const plain = isArray
    ? prototype === Array.prototype
    : prototype === Object.prototype || prototype === null;
  if (!plain) {
    return refusal('not-plain', path);
  }
  if (depth + 1 > limits.maxDepth) {
    return refusal('too-deep', path);
  }
  ancestors.add(value);
  try {
    return isArray
      ? snapArray(value, isProxy, limits, depth, path, ancestors, state, count)
      : snapRecord(value, isProxy, limits, depth, path, ancestors, state, count);
  } finally {
    ancestors.delete(value);
  }
}

function snapRecord(
  value: object,
  isProxy: IsProxy,
  limits: PlainDataLimits,
  depth: number,
  path: string | null,
  ancestors: Set<object>,
  state: SnapshotState,
  count: NodeCount,
): PlainDataSnapshot {
  // The `maxKeys` bound is enforced during enumeration, never after: the own
  // enumerable string keys are counted with a `for...in` walk that exits as
  // soon as the bound is exceeded, so an over-wide object is refused without
  // ever materialising its key list. `Object.prototype` carries no enumerable
  // properties and the prototype has already been checked, so the walk sees
  // own enumerable string keys; a key that is not an own property (possible
  // only through a polluted `Object.prototype`) is skipped, not counted.
  // Cost: O(maxKeys + 1) walk steps, no retained key list.
  //
  // If the walk itself throws — a lying detector let a hostile Proxy through,
  // and its enumerability probe threw — the full own-key read below runs and
  // surfaces the same typed refusal with the same in-flight path as before.
  let seen = 0;
  try {
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) {
        continue;
      }
      seen += 1;
      if (seen > limits.maxKeys) {
        return refusal('too-many-keys', path);
      }
    }
  } catch {
    // Fall through to the full own-key read below; it owns the classification.
  }
  // Hidden keys (symbols, non-enumerables) are invisible to `for...in`, so the
  // exact classification needs one full own-key read. It runs only on an
  // object already known to hold at most `maxKeys` enumerable string keys (or
  // on a value whose bounded walk threw), and the loop below still exits at
  // the first offending key. O(maxKeys) here.
  const keys = Reflect.ownKeys(value);
  if (keys.length > limits.maxKeys) {
    return refusal('too-many-keys', path);
  }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    // `Reflect.ownKeys` yields only string and symbol keys, so a non-string
    // key is a symbol key.
    if (typeof key !== 'string') {
      return refusal('symbol-key', path);
    }
    // The key text itself is bounded, and an over-long key is never echoed.
    if (key.length > limits.maxStringLength) {
      return refusal('too-long', path);
    }
    const childPath = path === null ? key : `${path}.${key}`;
    state.inFlight = childPath;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined) {
      return refusal('hostile', path);
    }
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      return refusal('accessor', childPath);
    }
    if (!descriptor.enumerable) {
      return refusal('not-enumerable', childPath);
    }
    const child = snap(
      descriptor.value,
      isProxy,
      limits,
      depth + 1,
      childPath,
      ancestors,
      state,
      count,
    );
    if (!child.ok) {
      return child;
    }
    // `defineProperty` keeps a `'__proto__'` key an own data property instead
    // of mutating the fresh output's prototype.
    Object.defineProperty(out, key, {
      value: child.value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  Object.freeze(out);
  return { ok: true, value: out };
}

/**
 * Bounded `for...in` preflight for arrays. It refuses an over-long or
 * non-index own enumerable key before the full own-key list is materialised.
 * Arrays are bounded by `length` (already checked against `maxArrayLength`),
 * not by `maxKeys`, so the own-key walk stops after `length + 1` steps.
 *
 * A polluted prototype contributes inherited enumerable keys to the walk.
 * They are not own keys of the array, so they are never classified as array
 * keys and never refused on their own — but they still cost walk steps, so
 * the walk tolerates at most `maxKeys` of them and treats a prototype that
 * carries more as hostile input. Own keys and inherited keys are counted
 * separately: the own-key count stays bound to `length`, so a dense array
 * longer than `maxKeys` stays accepted.
 *
 * A throwing walk falls through to `snapArray`'s `Reflect.ownKeys` loop, which
 * owns the classification and the existing `state.inFlight` path when a lying
 * detector let a hostile Proxy through.
 */
function preflightEnumerableArrayKeys(
  value: object,
  length: number,
  limits: PlainDataLimits,
  path: string | null,
): PlainDataSnapshot | null {
  let ownSeen = 0;
  let inheritedSeen = 0;
  try {
    for (const key in value) {
      // A polluted prototype's enumerable key is not an own key of the array:
      // it is never classified, but it is counted against the inherited-key
      // budget so a polluted prototype cannot make the walk unbounded.
      if (!Object.prototype.hasOwnProperty.call(value, key)) {
        inheritedSeen += 1;
        if (inheritedSeen > limits.maxKeys) {
          return refusal('hostile', path);
        }
        continue;
      }
      // Check length first to keep `too-long` precedence over `not-plain`.
      if (key.length > limits.maxStringLength) {
        return refusal('too-long', path);
      }
      if (!(CANONICAL_INDEX.test(key) && Number(key) < length)) {
        return refusal('not-plain', path);
      }
      ownSeen += 1;
      if (ownSeen > length) {
        return refusal('hostile', path);
      }
    }
  } catch {
    // Fall through to the full own-key read; it owns the classification.
  }
  return null;
}

function snapArray(
  value: object,
  isProxy: IsProxy,
  limits: PlainDataLimits,
  depth: number,
  path: string | null,
  ancestors: Set<object>,
  state: SnapshotState,
  count: NodeCount,
): PlainDataSnapshot {
  // Even `length` is read through its own data-property descriptor: no
  // accessor on the input (an index, `length`, anything) is ever read.
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
  if (lengthDescriptor === undefined
    || lengthDescriptor.get !== undefined
    || lengthDescriptor.set !== undefined
    || typeof lengthDescriptor.value !== 'number'
    || !Number.isInteger(lengthDescriptor.value)
    || lengthDescriptor.value < 0) {
    return refusal('hostile', path);
  }
  const length = lengthDescriptor.value;
  // The length bound is checked BEFORE the own-keys enumeration, so a very
  // large dense array is refused without ever allocating or walking its keys.
  if (length > limits.maxArrayLength) {
    return refusal('too-many-items', path);
  }
  // The bounded enumerable walk refuses over-long and non-index keys before
  // any own-key list is materialised; hidden keys still need `Reflect.ownKeys`.
  const preflight = preflightEnumerableArrayKeys(value, length, limits, path);
  if (preflight !== null) {
    return preflight;
  }
  const keys = Reflect.ownKeys(value);
  for (const key of keys) {
    // `Reflect.ownKeys` yields only string and symbol keys, so a non-string
    // key is a symbol key.
    if (typeof key !== 'string') {
      return refusal('symbol-key', path);
    }
    if (key.length > limits.maxStringLength) {
      return refusal('too-long', path);
    }
    // Only the canonical indices below `length` and `length` itself may be
    // own keys; any other key (an extra property, a padded index, an index at
    // or past `length`) is refused.
    if (key !== 'length' && !(CANONICAL_INDEX.test(key) && Number(key) < length)) {
      return refusal('not-plain', path);
    }
  }
  const out: unknown[] = new Array(length);
  for (let i = 0; i < length; i += 1) {
    const itemPath = path === null ? `[${i}]` : `${path}[${i}]`;
    state.inFlight = itemPath;
    const descriptor = Object.getOwnPropertyDescriptor(value, i);
    if (descriptor === undefined) {
      return refusal('sparse-array', itemPath);
    }
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      return refusal('accessor', itemPath);
    }
    if (!descriptor.enumerable) {
      return refusal('not-enumerable', itemPath);
    }
    const child = snap(
      descriptor.value,
      isProxy,
      limits,
      depth + 1,
      itemPath,
      ancestors,
      state,
      count,
    );
    if (!child.ok) {
      return child;
    }
    Object.defineProperty(out, i, {
      value: child.value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  Object.freeze(out);
  return { ok: true, value: out };
}
