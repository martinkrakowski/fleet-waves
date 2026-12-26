/**
 * What a client of the `/v1` API may rely on.
 *
 * Every parser takes parsed JSON (the caller limits its size), checks the promised fields and returns
 * a new object with only these, or `null`. A field it does not know is ignored on purpose: refusing it
 * would break every client each time the server adds one.
 */

export const SCOPES = ['read', 'message', 'hook', 'verdict', 'operate', 'orchestrate', 'tail', 'halt'] as const;
export type Scope = (typeof SCOPES)[number];

export const ROUTES = [
  { method: 'GET', path: '/v1/runs', scope: 'read' },
  { method: 'GET', path: '/v1/questions', scope: 'read' },
  { method: 'POST', path: '/v1/questions/:id/answers', scope: 'message' },
] as const satisfies ReadonlyArray<{ method: 'GET' | 'POST'; path: string; scope: Scope }>;

/**
 * The most entries of a list. It does not hold for the questions of `GET /v1/questions`: without `limit`
 * the API caps nothing there, so only the caller's limit on the size of the answer applies. A caller may
 * ask for a page.
 */
export const MAX_LIST_ENTRIES = 1000;
export const MAX_TEXT_CHARS = 8192;

export interface Envelope {
  readonly operationId: string;
  readonly code: string;
  /** Not checked: give it to the parser of the route. */
  readonly result: unknown;
}

export interface Run {
  readonly runId: string;
  readonly workOrderId: string;
  readonly baseBranch: string;
  readonly state: string;
  readonly tier: number;
  readonly round: number;
  readonly revision: number;
  readonly attemptCount: number;
  readonly prNumber: number | null;
  readonly parked: { readonly reason: string; readonly questionId: string | null } | null;
}

export type RunsResult =
  | { readonly outcome: 'unknown' }
  | { readonly outcome: 'listed'; readonly runsTruncated: boolean; readonly runs: Run[] };

export const QUESTION_STATES = ['open', 'answered', 'rejected', 'expired', 'acknowledged'] as const;
export const DOOR_KINDS = ['one-way', 'two-way'] as const;

export interface QuestionOption {
  readonly id: string;
  readonly label: string;
  readonly consequence: string;
}

export interface Question {
  readonly questionId: string;
  readonly askedBy: string;
  readonly title: string;
  readonly body: string;
  readonly askedAt: string;
  readonly expiresAt: string | null;
  readonly revision: number;
  readonly state: (typeof QUESTION_STATES)[number];
  readonly doorKind: (typeof DOOR_KINDS)[number];
  readonly options: QuestionOption[];
  readonly recommendation: { readonly optionId: string; readonly because: string };
}

export interface QuestionsResult {
  readonly questions: Question[];
}

export interface AnsweredResult {
  readonly outcome: 'answered';
  readonly replayed: boolean;
  readonly question: Question;
}

/** A check of one value: the checked copy, or `undefined` when the value is refused. */
type Check<T> = (value: unknown) => T | undefined;

const text: Check<string> = (value) =>
  typeof value === 'string' && value.length <= MAX_TEXT_CHARS ? value : undefined;

const integer: Check<number> = (value) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const flag: Check<boolean> = (value) => (typeof value === 'boolean' ? value : undefined);

const anything: Check<unknown> = (value) => value;

const oneOf =
  <const T extends string>(values: readonly T[]): Check<T> =>
  (value) =>
    values.find((candidate) => candidate === value);

const nullable =
  <T>(check: Check<T>): Check<T | null> =>
  (value) =>
    value === null ? null : check(value);

const list =
  <T>(check: Check<T>, max: number = MAX_LIST_ENTRIES): Check<T[]> =>
  (value) => {
    if (!Array.isArray(value) || value.length > max) return undefined;
    const entries: T[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const entry = check(value[index]);
      if (entry === undefined) return undefined;
      entries.push(entry);
    }
    return entries;
  };

/** An object with every field of `shape` as its own property; other fields are left out. */
const object =
  <T>(shape: { readonly [K in keyof T]: Check<T[K]> }): Check<T> =>
  (value) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const copy: Record<string, unknown> = {};
    for (const [name, check] of Object.entries(shape) as [string, Check<unknown>][]) {
      if (!Object.hasOwn(value, name)) return undefined;
      const field = check((value as Record<string, unknown>)[name]);
      if (field === undefined) return undefined;
      copy[name] = field;
    }
    return copy as T;
  };

const envelope = object<Envelope>({ operationId: text, code: text, result: anything });

const run = object<Run>({
  runId: text,
  workOrderId: text,
  baseBranch: text,
  state: text,
  tier: integer,
  round: integer,
  revision: integer,
  attemptCount: integer,
  prNumber: nullable(integer),
  parked: nullable(object<NonNullable<Run['parked']>>({ reason: text, questionId: nullable(text) })),
});

const unknownRuns = object<{ outcome: 'unknown' }>({ outcome: oneOf(['unknown']) });

const listedRuns = object<Extract<RunsResult, { outcome: 'listed' }>>({
  outcome: oneOf(['listed']),
  runsTruncated: flag,
  runs: list(run),
});

const question = object<Question>({
  questionId: text,
  askedBy: text,
  title: text,
  body: text,
  askedAt: text,
  expiresAt: nullable(text),
  revision: integer,
  state: oneOf(QUESTION_STATES),
  doorKind: oneOf(DOOR_KINDS),
  options: list(object<QuestionOption>({ id: text, label: text, consequence: text })),
  recommendation: object<Question['recommendation']>({ optionId: text, because: text }),
});

const questions = object<QuestionsResult>({
  questions: list(question, Number.POSITIVE_INFINITY),
});

const answered = object<AnsweredResult>({
  outcome: oneOf(['answered']),
  replayed: flag,
  question,
});

export function parseEnvelope(value: unknown): Envelope | null {
  return envelope(value) ?? null;
}

/** The `result` of `GET /v1/runs`. */
export function parseRunsResult(value: unknown): RunsResult | null {
  return unknownRuns(value) ?? listedRuns(value) ?? null;
}

/** The `result` of `GET /v1/questions`. */
export function parseQuestionsResult(value: unknown): QuestionsResult | null {
  return questions(value) ?? null;
}

/** The `result` of `POST /v1/questions/:id/answers`. */
export function parseAnsweredResult(value: unknown): AnsweredResult | null {
  return answered(value) ?? null;
}
