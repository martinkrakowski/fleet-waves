/**
 * The browser client of setup mode: the one-time session exchange and the seven
 * proxied operations.
 *
 * Every answer and the URL fragment are read once, here, and checked before any
 * later read. A key an answer is not known to carry refuses it, so a new API
 * field needs the client to change with it. The setup token and the session id
 * never appear in a result, a message or a URL, and nothing here logs.
 *
 * The session id lives in `sessionStorage` only.
 *
 * Browser-safe: no `node:*` imports.
 */

import { createCodec } from "@fleet/shared";
import type { CodecEnv, CodecFields } from "@fleet/shared";

import type {
  SetupAnswers,
  SetupCallName,
  SetupChain,
  SetupCurrentDraft,
  SetupDetection,
  SetupDoctorLine,
  SetupFailureReason,
  SetupModelList,
  SetupRecommendation,
  SetupResult,
  SetupState,
  SetupValidation,
  SetupWrite,
  SetupWithheldSetting,
  SetupWriteRefusal,
} from "./setup-types";

export const SETUP_SESSION_STORAGE_KEY = "fleet.setup.sessionId";
export const SETUP_SESSION_HEADER = "x-fleet-setup-session";
export const SETUP_SESSION_PATH = "/settings/session";
export const SETUP_PROXY_PATH = "/settings/proxy/";

/** One answer may not exceed this many bytes. */
export const MAX_SETUP_TEXT_BYTES = 256 * 1024;
export const MAX_SETUP_DOCTOR_LINE_BYTES = 16 * 1024;
export const MAX_SETUP_DOCTOR_LINES = 500;
export const SETUP_CALL_TIMEOUT_MS = 15_000;
/** The proxy gives the doctor this long, so the client does not give up earlier. */
export const SETUP_DOCTOR_TIMEOUT_MS = 120_000;

export type SetupStorage = Pick<Storage, "getItem" | "setItem">;

export type SetupClientOptions = {
  readonly storage?: SetupStorage;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
};

export type OpenSetupSessionOptions = SetupClientOptions & {
  readonly location?: { readonly hash: string; readonly pathname: string; readonly search: string };
  readonly history?: { replaceState(data: unknown, unused: string, url?: string | null): void };
};

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

/** All input here is parsed JSON text, which can hold no proxy. */
const codecEnv: CodecEnv = { isProxy: () => false };

const RESERVED_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

type JsonRecord = Readonly<Record<string, unknown>>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse JSON text; `null` when it does not parse or names a reserved key at any depth. */
export function parseJson(text: string): { readonly value: unknown } | null {
  let reserved = false;
  try {
    const value: unknown = JSON.parse(text, (key, child: unknown) => {
      reserved ||= RESERVED_KEYS.has(key);
      return child;
    });
    return reserved ? null : { value };
  } catch {
    return null;
  }
}

/**
 * A decoder of one API record. The codec sees every key but those in `apart`,
 * which the caller decodes, so a key named in neither is refused.
 */
export function shape<const F extends CodecFields>(id: string, fields: F, apart: readonly string[] = []) {
  const codec = createCodec(id, { kind: "object", exact: true, fields }, codecEnv);
  return (value: unknown) => {
    if (!isRecord(value)) {
      return null;
    }
    const decoded = codec.decode(Object.fromEntries(Object.entries(value).filter(([key]) => !apart.includes(key))));
    return decoded.ok ? decoded.value : null;
  };
}

/**
 * Every item of an array, or `null` when one is refused. Lists are read here
 * and not by the codec, whose ceiling of 1,024 items a real answer may pass;
 * the byte limit on the whole answer still bounds them.
 */
function listOf<T>(value: unknown, item: (entry: unknown) => T | null): readonly T[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const out: T[] = [];
  for (const entry of value) {
    const decoded = item(entry);
    if (decoded === null) {
      return null;
    }
    out.push(decoded);
  }
  return out;
}

/** Messages and diff lines; one may be longer than the codec's string ceiling. */
export function textList(value: unknown): readonly string[] | null {
  return listOf(value, (entry) => (typeof entry === "string" ? entry : null));
}

const stateShape = shape("web.setup.state", {
  exists: { kind: "boolean" },
  hash: { kind: "string" },
  valid: { kind: "boolean" },
  schemaVersion: { optional: { kind: "integer" } },
  profile: { optional: { kind: "enum", values: ["single", "multi"] } },
}, ["errors"]);

function decodeState(value: unknown): SetupState | null {
  if (!isRecord(value)) {
    return null;
  }
  // Both must be present: an absent one is passed on as `undefined`, which the codec refuses.
  const { schemaVersion, profile, ...rest } = value;
  const head = stateShape({
    ...rest,
    ...(schemaVersion === null ? {} : { schemaVersion }),
    ...(profile === null ? {} : { profile }),
  });
  if (head === null) {
    return null;
  }
  const state = { ...head, schemaVersion: head.schemaVersion ?? null, profile: head.profile ?? null };
  if (value.errors === undefined) {
    return state;
  }
  const messages = textList(value.errors);
  return messages === null ? null : { ...state, errors: messages };
}

const platformToolShape = shape("web.setup.platform-tool", {
  name: { kind: "string" },
  present: { kind: "boolean" },
  version: { optional: { kind: "string" } },
});

const toolShape = shape("web.setup.tool", {
  id: { kind: "enum", values: ["claude-code", "opencode", "grok", "agy"] },
  installed: { kind: "boolean" },
  detectOutput: { kind: "string" },
  signIn: { kind: "enum", values: ["signed-in", "signed-out", "unknown"] },
}, ["models"]);

const modelShape = shape("web.setup.model", { id: { kind: "string" } }, ["variants"]);
const fallbackShape = shape("web.setup.fallback-models", { source: { kind: "literal", value: "fallback" } }, ["models"]);

function decodeModel(value: unknown) {
  const model = modelShape(value);
  if (model === null || !isRecord(value) || value.variants === undefined) {
    return model;
  }
  const variants = textList(value.variants);
  return variants === null ? null : { id: model.id, variants };
}

function decodeModels(value: unknown): SetupModelList | null {
  if (value === "unknown") {
    return value;
  }
  if (Array.isArray(value)) {
    return listOf(value, decodeModel);
  }
  if (!isRecord(value) || fallbackShape(value) === null) {
    return null;
  }
  const models = listOf(value.models, decodeModel);
  return models === null ? null : { source: "fallback", models };
}

function decodeTool(value: unknown) {
  const tool = toolShape(value);
  if (tool === null || !isRecord(value)) {
    return null;
  }
  const models = decodeModels(value.models);
  return models === null ? null : { ...tool, models };
}

const detectionShape = shape(
  "web.setup.detection",
  { platform: { kind: "string" }, cwd: { kind: "string" } },
  ["platformTools", "enabledTools"],
);

function decodeDetection(value: unknown): SetupDetection | null {
  const head = detectionShape(value);
  if (head === null || !isRecord(value)) {
    return null;
  }
  const platformTools = listOf(value.platformTools, platformToolShape);
  const enabledTools = listOf(value.enabledTools, decodeTool);
  return platformTools === null || enabledTools === null
    ? null
    : { ...head, platformTools, enabledTools };
}

const seatShape = shape("web.setup.seat", {
  id: { kind: "string" },
  tool: { kind: "string" },
  model: { kind: "string" },
  variant: { optional: { kind: "string" } },
  roles: {
    kind: "array",
    items: { kind: "enum", values: ["implementer", "reviewer", "high-risk-reviewer"] },
  },
  costClass: { kind: "enum", values: ["free", "plan-quota", "paid"] },
});

const chainStepShape = shape("web.setup.chain-step", { seatId: { kind: "string" } });

const CHAIN_NAMES = ["implementer", "reviewer", "high-risk-reviewer", "fix"] as const;

const chainsShape = shape("web.setup.chains", {}, CHAIN_NAMES);

function decodeChains(value: unknown) {
  if (!isRecord(value) || chainsShape(value) === null) {
    return null;
  }
  const chains: Partial<Record<(typeof CHAIN_NAMES)[number], SetupChain>> = {};
  for (const name of CHAIN_NAMES) {
    if (!Object.hasOwn(value, name)) {
      continue;
    }
    const steps = listOf(value[name], chainStepShape);
    if (steps === null) {
      return null;
    }
    chains[name] = steps;
  }
  return chains;
}

/** A map from seat id to one line of text. */
function decodeSeatReasons(value: unknown): Readonly<Record<string, string>> | null {
  if (!isRecord(value) || textList(Object.values(value)) === null) {
    return null;
  }
  return value as Readonly<Record<string, string>>;
}

const catalogueShape = shape(
  "web.setup.catalogue",
  { version: { kind: "literal", value: "1" }, outcome: { kind: "literal", value: "catalogue" } },
  ["seats", "chains", "reasons", "skipped"],
);

const noCatalogueShape = shape(
  "web.setup.no-catalogue",
  { version: { kind: "literal", value: "1" }, outcome: { kind: "literal", value: "no-valid-catalogue" } },
  ["reasons", "skipped"],
);

function decodeRecommendation(value: unknown): SetupRecommendation | null {
  const head = catalogueShape(value) ?? noCatalogueShape(value);
  if (head === null || !isRecord(value)) {
    return null;
  }
  const skipped = textList(value.skipped);
  if (skipped === null) {
    return null;
  }
  if (head.outcome === "no-valid-catalogue") {
    const reasons = textList(value.reasons);
    return reasons === null ? null : { version: head.version, outcome: head.outcome, reasons, skipped };
  }
  const seats = listOf(value.seats, seatShape);
  const chains = decodeChains(value.chains);
  const reasons = decodeSeatReasons(value.reasons);
  return seats === null || chains === null || reasons === null
    ? null
    : { version: head.version, outcome: head.outcome, seats, chains, reasons, skipped };
}

const validationShape = shape(
  "web.setup.validation",
  { ok: { kind: "boolean" }, currentHash: { kind: "string" } },
  ["errors", "diff"],
);
const diffShape = shape("web.setup.diff", {}, ["removed", "added"]);

function decodeValidation(value: unknown): SetupValidation | null {
  const head = validationShape(value);
  if (head === null || !isRecord(value) || !isRecord(value.diff) || diffShape(value.diff) === null) {
    return null;
  }
  const errors = textList(value.errors);
  const removed = textList(value.diff.removed);
  const added = textList(value.diff.added);
  return errors === null || removed === null || added === null
    ? null
    : { ...head, errors, diff: { removed, added } };
}

const writeShape = shape("web.setup.write", {
  status: { kind: "literal", value: "written" },
  file: { kind: "string" },
  hash: { kind: "string" },
});

const writeRefusalShape = shape("web.setup.write-refusal", {
  status: { kind: "literal", value: "refused" },
  file: { kind: "string" },
  reason: { kind: "enum", values: ["changed", "locked", "invalid", "unreadable", "write-failed"] },
  currentHash: { kind: "string" },
}, ["errors"]);

function decodeWriteRefusal(value: unknown): SetupWriteRefusal | null {
  const head = writeRefusalShape(value);
  if (head === null || !isRecord(value)) {
    return null;
  }
  const errors = textList(value.errors);
  return errors === null ? null : { reason: head.reason, currentHash: head.currentHash, errors };
}

const draftFields = { hash: { kind: "string" } } as const;

const currentDraftShape = shape(
  "web.setup.current-draft",
  { ...draftFields, kind: { kind: "literal", value: "current" } },
  ["candidate", "withheld"],
);

const convertedDraftShape = shape(
  "web.setup.converted-draft",
  {
    ...draftFields,
    kind: { kind: "literal", value: "converted" },
    isolationRequired: { kind: "literal", value: true },
  },
  ["candidate", "withheld", "notCarried"],
);

/** The one known name, at most once; anything else refuses the list. */
function decodeWithheld(value: unknown): readonly SetupWithheldSetting[] | null {
  const names = listOf(value, (entry): SetupWithheldSetting | null =>
    entry === "policy.telemetry.salt" ? entry : null,
  );
  return names === null || names.length > 1 ? null : names;
}

function decodeDraft(value: unknown): SetupCurrentDraft | null {
  const head = currentDraftShape(value) ?? convertedDraftShape(value);
  if (head === null || !isRecord(value) || !isRecord(value.candidate)) {
    return null;
  }
  const { candidate } = value;
  const withheld = decodeWithheld(value.withheld);
  if (withheld === null) {
    return null;
  }
  if (head.kind === "current") {
    return { hash: head.hash, kind: head.kind, candidate, withheld };
  }
  const notCarried = textList(value.notCarried);
  return notCarried === null
    ? null
    : { hash: head.hash, kind: head.kind, candidate, withheld, isolationRequired: true, notCarried };
}

const noDraftShape = shape("web.setup.no-draft", {
  error: { kind: "literal", value: "no installation file" },
});

const DECODERS: { readonly [K in SetupCallName]: (value: unknown) => SetupAnswers[K] | null } = {
  state: decodeState,
  detect: decodeDetection,
  recommend: decodeRecommendation,
  validate: decodeValidation,
  write: (value): SetupWrite | null => writeShape(value),
  draft: decodeDraft,
};

const doctorLineShape = shape("web.setup.doctor-line", {
  scope: {
    kind: "enum",
    values: [
      "installation",
      "host",
      "tool",
      "seat",
      "credential",
      "runner-binary",
      "gh-binary",
      "state",
    ],
  },
  subject: { kind: "string" },
  check: { kind: "string" },
  status: { kind: "enum", values: ["PASS", "FAIL", "UNKNOWN"] },
  detail: { kind: "string" },
});

const sessionShape = shape("web.setup.session", {
  sessionId: { kind: "string", maxLength: 512, pattern: "[!-~]+" },
});

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

type Failure = Extract<SetupResult<never>, { readonly ok: false }>;

function fail(reason: SetupFailureReason): Failure {
  return { ok: false, reason };
}

/** `null` when the value cannot be written as JSON. */
function toJson(value: unknown): string | null {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

function jsonPost(body: string, headers: Readonly<Record<string, string>> = {}): RequestInit {
  return { method: "POST", headers: { ...headers, "content-type": "application/json" }, body };
}

type StatusReasons = Readonly<Partial<Record<number, SetupFailureReason>>>;

const EXCHANGE_STATUS_REASONS: StatusReasons = {
  401: "unauthorized",
  404: "not-setup-mode",
  409: "already-open",
  502: "unreachable",
};

const CALL_STATUS_REASONS: StatusReasons = {
  401: "session-expired",
  404: "not-setup-mode",
  409: "conflict",
  422: "invalid",
  502: "unreachable",
};

/** A failing `cancel` never changes the answer already chosen. */
async function cancelQuietly(stream: { cancel(): Promise<void> } | null): Promise<void> {
  try {
    await stream?.cancel();
  } catch {
    return;
  }
}

/** A refused status says all there is to say: its body is cancelled unread. */
async function dropBody(response: Response, _signal: AbortSignal, reason: SetupFailureReason): Promise<Failure> {
  await cancelQuietly(response.body);
  return fail(reason);
}

/**
 * Send one same-origin request under a time limit that also covers reading the
 * answer. Only a 200 reaches `read`; any other status goes to `refuse`.
 */
async function send<T>(
  options: SetupClientOptions,
  path: string,
  init: RequestInit,
  statusReasons: StatusReasons,
  timeoutMs: number,
  read: (response: Response, signal: AbortSignal) => Promise<SetupResult<T>>,
  refuse: typeof dropBody = dropBody,
): Promise<SetupResult<T>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? timeoutMs);
  try {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const response = await fetchImpl(path, {
      ...init,
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
    });
    if (response.status !== 200) {
      const fallback = response.status >= 500 ? "server-error" : "refused";
      return await refuse(response, controller.signal, statusReasons[response.status] ?? fallback);
    }
    return await read(response, controller.signal);
  } catch {
    return fail("unreachable");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Hand each arriving chunk to `accept`. A refused chunk or a passed time limit
 * cancels the stream. A stream that breaks throws.
 */
async function readChunks(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  accept: (chunk: Uint8Array) => boolean,
): Promise<"complete" | "refused" | "timed-out"> {
  const reader = body.getReader();
  const stop = (): void => void cancelQuietly(reader);
  signal.addEventListener("abort", stop);
  try {
    for (;;) {
      if (signal.aborted) {
        stop();
        return "timed-out";
      }
      const { done, value } = await reader.read();
      // A chunk may still arrive when the limit passed during the wait.
      if (signal.aborted) {
        return "timed-out";
      }
      if (done) {
        return "complete";
      }
      if (!accept(value)) {
        stop();
        return "refused";
      }
    }
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

function joinBytes(parts: readonly Uint8Array[], length: number): Uint8Array {
  const joined = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
}

/** `null` when the bytes are not UTF-8. */
function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** One bounded JSON answer, decoded once. */
async function readAnswer<T>(
  response: Response,
  signal: AbortSignal,
  decode: (value: unknown) => T | null,
): Promise<SetupResult<T>> {
  if (response.body === null) {
    return fail("malformed");
  }
  const parts: Uint8Array[] = [];
  let length = 0;
  const end = await readChunks(response.body, signal, (chunk) => {
    length += chunk.byteLength;
    parts.push(chunk);
    return length <= MAX_SETUP_TEXT_BYTES;
  });
  if (end !== "complete") {
    return fail(end === "refused" ? "malformed" : "unreachable");
  }
  const text = decodeUtf8(joinBytes(parts, length));
  const parsed = text === null ? null : parseJson(text);
  const value = parsed === null ? null : decode(parsed.value);
  return value === null ? fail("malformed") : { ok: true, value };
}

const WRITE_REFUSAL_STATUSES: ReadonlySet<number> = new Set([409, 422, 500]);

/**
 * Add what the write route says about its refusal, read under the same limits
 * as any answer. A body that cannot be read leaves the plain reason.
 */
async function explainWrite(response: Response, signal: AbortSignal, reason: SetupFailureReason): Promise<Failure> {
  if (!WRITE_REFUSAL_STATUSES.has(response.status)) {
    return dropBody(response, signal, reason);
  }
  try {
    const body = await readAnswer(response, signal, decodeWriteRefusal);
    return body.ok ? { ...fail(reason), detail: body.value } : fail(reason);
  } catch {
    return fail(reason);
  }
}

/**
 * A 404 of the draft read is either a missing installation file or a page
 * outside setup mode; only the exact answer of the former is named as such.
 */
async function explainDraft(response: Response, signal: AbortSignal, reason: SetupFailureReason): Promise<Failure> {
  if (response.status !== 404) {
    return dropBody(response, signal, reason);
  }
  try {
    const body = await readAnswer(response, signal, noDraftShape);
    return fail(body.ok ? "no-installation-file" : reason);
  } catch {
    return fail(reason);
  }
}

/** The operations that read more of a refused answer than its status. */
const REFUSERS: Readonly<Partial<Record<SetupCallName, typeof dropBody>>> = {
  write: explainWrite,
  draft: explainDraft,
};

function decodeDoctorLine(bytes: Uint8Array): SetupDoctorLine | null {
  const text = decodeUtf8(bytes);
  const parsed = text === null ? null : parseJson(text);
  return parsed === null ? null : doctorLineShape(parsed.value);
}

/** The doctor report: newline-terminated JSON lines, all of them good or none returned. */
async function readDoctorLines(
  response: Response,
  signal: AbortSignal,
): Promise<SetupResult<readonly SetupDoctorLine[]>> {
  if (response.body === null) {
    return fail("malformed");
  }
  const lines: SetupDoctorLine[] = [];
  let parts: Uint8Array[] = [];
  let length = 0;
  const takeLine = (): boolean => {
    const room = lines.length < MAX_SETUP_DOCTOR_LINES;
    const line = room ? decodeDoctorLine(joinBytes(parts, length)) : null;
    if (line === null) {
      return false;
    }
    lines.push(line);
    parts = [];
    length = 0;
    return true;
  };
  const end = await readChunks(response.body, signal, (chunk) => {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline === -1 ? chunk.byteLength : newline);
      length += part.byteLength;
      if (length > MAX_SETUP_DOCTOR_LINE_BYTES) {
        return false;
      }
      parts.push(part);
      if (newline === -1) {
        return true;
      }
      if (!takeLine()) {
        return false;
      }
      start = newline + 1;
    }
  });
  if (end === "timed-out") {
    return fail("unreachable");
  }
  // A report with no line, or one cut inside a line, is not a report.
  const whole = end === "complete" && length === 0 && lines.length > 0;
  return whole ? { ok: true, value: lines } : fail("malformed");
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

const FRAGMENT_PATTERN = /^#token=([A-Za-z0-9_-]{32,512})$/;

/**
 * Read the token from the fragment and remove the fragment from the address
 * bar. A token that would stay there is not handed out.
 */
function takeFragmentToken(options: OpenSetupSessionOptions): string | Failure | null {
  let token: string | null = null;
  try {
    const location = options.location ?? globalThis.location;
    token = FRAGMENT_PATTERN.exec(location.hash)?.[1] ?? null;
    const history = options.history ?? globalThis.history;
    history.replaceState(null, "", location.pathname + location.search);
    // A browser may also ignore the call without throwing.
    return location.hash === "" || token === null ? token : fail("fragment-kept");
  } catch {
    return token === null ? null : fail("fragment-kept");
  }
}

function storeSessionId(sessionId: string, storage?: SetupStorage): boolean {
  try {
    (storage ?? globalThis.sessionStorage).setItem(SETUP_SESSION_STORAGE_KEY, sessionId);
    return true;
  } catch {
    return false;
  }
}

function readSessionId(storage?: SetupStorage): string | null {
  try {
    const stored = (storage ?? globalThis.sessionStorage).getItem(SETUP_SESSION_STORAGE_KEY);
    return sessionShape({ sessionId: stored })?.sessionId ?? null;
  } catch {
    return null;
  }
}

/**
 * Exchange the token of the URL fragment for a session id, kept in this tab.
 * The fragment is removed before anything else happens; when it cannot be, no
 * request is made and the reason is `fragment-kept`. `null` means the URL
 * carried no usable token; a session stored earlier stays as it is.
 *
 * A page calls this at module scope, before hydration. `already-open` can come
 * back to the very tab that holds the live session, for example when the URL is
 * opened there again, so the stored session stays and may still work.
 */
export async function openSetupSession(
  options: OpenSetupSessionOptions = {},
): Promise<SetupResult<null> | null> {
  const token = takeFragmentToken(options);
  if (token === null || typeof token !== "string") {
    return token;
  }
  const init = jsonPost(JSON.stringify({ token }));
  const store = async (response: Response, signal: AbortSignal): Promise<SetupResult<null>> => {
    const answer = await readAnswer(response, signal, sessionShape);
    if (!answer.ok) {
      return answer;
    }
    return storeSessionId(answer.value.sessionId, options.storage)
      ? { ok: true, value: null }
      : fail("storage-unavailable");
  };
  return send(options, SETUP_SESSION_PATH, init, EXCHANGE_STATUS_REASONS, SETUP_CALL_TIMEOUT_MS, store);
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/**
 * One of the six operations that answer with one JSON document. `state` and
 * `draft` take no body. A `write` changes the installation file and this function asks for no
 * confirmation: the page must open AlertBox and call it only after an explicit
 * confirm.
 */
export async function callSetupOperation<K extends SetupCallName>(
  operation: K,
  body: Readonly<Record<string, unknown>> = {},
  options: SetupClientOptions = {},
): Promise<SetupResult<SetupAnswers[K]>> {
  if (!Object.hasOwn(DECODERS, operation)) {
    return fail("refused");
  }
  const sessionId = readSessionId(options.storage);
  if (sessionId === null) {
    return fail("missing-session");
  }
  const text = toJson(body);
  if (text === null) {
    return fail("refused");
  }
  const session = { [SETUP_SESSION_HEADER]: sessionId };
  const reads = operation === "state" || operation === "draft";
  const init = reads ? { method: "GET", headers: session } : jsonPost(text, session);
  const read = (response: Response, signal: AbortSignal) => readAnswer(response, signal, DECODERS[operation]);
  const refuse = REFUSERS[operation] ?? dropBody;
  return send(options, SETUP_PROXY_PATH + operation, init, CALL_STATUS_REASONS, SETUP_CALL_TIMEOUT_MS, read, refuse);
}

/**
 * The editable draft of the current installation file. `no-installation-file`
 * means there is none to draft from.
 */
export async function readCurrentDraft(options: SetupClientOptions = {}): Promise<SetupResult<SetupCurrentDraft>> {
  return callSetupOperation("draft", {}, options);
}

/**
 * Run the doctor and read its report line by line. A bad line, or a stream that
 * breaks or stalls, fails the whole call. `ok: true` means that every line
 * received was good, not that the report is complete.
 */
export async function streamSetupDoctor(
  body: { readonly probeSeats?: boolean; readonly probeServers?: boolean } = {},
  options: SetupClientOptions = {},
): Promise<SetupResult<readonly SetupDoctorLine[]>> {
  const sessionId = readSessionId(options.storage);
  if (sessionId === null) {
    return fail("missing-session");
  }
  const text = toJson(body);
  if (text === null) {
    return fail("refused");
  }
  const init = jsonPost(text, { [SETUP_SESSION_HEADER]: sessionId });
  const path = `${SETUP_PROXY_PATH}doctor`;
  return send(options, path, init, CALL_STATUS_REASONS, SETUP_DOCTOR_TIMEOUT_MS, readDoctorLines);
}
