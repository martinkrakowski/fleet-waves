/**
 * Server-side loader for the Questions page's live data layer.
 *
 * Reads `GET /v1/questions` twice side by side: every open question, and one
 * page of all states. There is no fixture: questions exist only on a station,
 * so an unconfigured boundary and every failed read render an error view with
 * the reason verbatim, never sample data and never half of the two reads.
 */

import {
  createFleetWebApiClient,
  type FleetWebApiClient,
  type LiveEndpointResult,
} from "../../lib/api-client";
import { NOT_CONFIGURED_REASON } from "../attempt/live";
import {
  parseQuestionListEnvelope,
  type QuestionView,
} from "./map-question";

const PAGE_SIZE = 100;
/** The longest cursor the API takes. */
const MAX_CURSOR_CHARS = 256;

export type QuestionsView =
  | {
      readonly view: "listed";
      readonly questions: readonly QuestionView[];
      /** False when questions other than open ones may be missing from the list. */
      readonly allLoaded: boolean;
      /** Cursor of the next older page, or null when there is none. */
      readonly nextBefore: string | null;
    }
  | { readonly view: "error"; readonly reason: string }
  | { readonly view: "not-configured" };

export type QuestionsData = QuestionsView & {
  readonly source: "api" | "fixture-fallback";
  readonly fallbackReason: string | null;
  readonly observedAtIso: string;
  /** True when the page address carries a `before`. */
  readonly fromCursor: boolean;
};

type ListRead =
  | {
      readonly ok: true;
      readonly questions: readonly QuestionView[];
      /** The decoded answer, known to hold a `result` object. */
      readonly answer: { readonly result: object };
    }
  | { readonly ok: false; readonly failure: Failure };

type Failure = Pick<QuestionsData, "source" | "fallbackReason"> &
  Exclude<QuestionsView, { readonly view: "listed" }>;

const SHAPE_REASON =
  "api boundary returned an unexpected questions shape for /v1/questions";

function shapeReason(data: unknown): string {
  const code =
    typeof data === "object" && data !== null
      ? (data as Record<string, unknown>).code
      : undefined;
  return typeof code === "string" && code !== "OK"
    ? `api boundary answered ${code} for /v1/questions`
    : SHAPE_REASON;
}

function readList(endpoint: LiveEndpointResult<unknown>): ListRead {
  const { source, fallbackReason } = endpoint;
  const from = { source, fallbackReason };
  if (source === "fixture-fallback") {
    const failure: Failure =
      fallbackReason === NOT_CONFIGURED_REASON
        ? { view: "not-configured", ...from }
        : {
            view: "error",
            reason: fallbackReason ?? "the api client gave no fallback reason",
            ...from,
          };
    return { ok: false, failure };
  }
  const questions = parseQuestionListEnvelope(endpoint.data);
  if (questions === null) {
    return {
      ok: false,
      failure: { view: "error", reason: shapeReason(endpoint.data), ...from },
    };
  }
  return { ok: true, questions, answer: endpoint.data as { result: object } };
}

/**
 * Decodes the `page` field of a list answer. No field means the whole list
 * was answered; a field of any other form than a page is refused.
 */
function parsePage(
  result: object,
): { readonly paged: boolean; readonly nextBefore: string | null } | null {
  if (!Object.hasOwn(result, "page")) {
    return { paged: false, nextBefore: null };
  }
  const page: unknown = (result as { readonly page?: unknown }).page;
  if (typeof page !== "object" || page === null) {
    return null;
  }
  const { outcome, nextBefore } = page as Record<string, unknown>;
  if (outcome !== "page") {
    return null;
  }
  if (nextBefore !== null && typeof nextBefore !== "string") {
    return null;
  }
  return { paged: true, nextBefore };
}

/** Each question once; when both reads hold it, the higher revision wins. */
function joinById(
  first: readonly QuestionView[],
  second: readonly QuestionView[],
): readonly QuestionView[] {
  const byId = new Map<string, QuestionView>();
  for (const question of [...first, ...second]) {
    const held = byId.get(question.questionId);
    if (held === undefined || question.revision > held.revision) {
      byId.set(question.questionId, question);
    }
  }
  return [...byId.values()];
}

/** The `before` of the page address: absent, a usable cursor, or refused. */
function readCursor(
  before: unknown,
): { readonly before?: string } | null {
  if (before === undefined) {
    return {};
  }
  if (
    typeof before !== "string" ||
    before.length > MAX_CURSOR_CHARS ||
    before.trim() === ""
  ) {
    return null;
  }
  return { before };
}

async function readQuestions(
  client: Pick<FleetWebApiClient, "fetchQuestionList">,
  cursor: { readonly before?: string },
): Promise<QuestionsView & Pick<QuestionsData, "source" | "fallbackReason">> {
  const [openEndpoint, pageEndpoint] = await Promise.all([
    client.fetchQuestionList({ state: "open" }, null),
    client.fetchQuestionList({ limit: PAGE_SIZE, ...cursor }, null),
  ]);
  const open = readList(openEndpoint);
  if (!open.ok) {
    return open.failure;
  }
  const paged = readList(pageEndpoint);
  if (!paged.ok) {
    return paged.failure;
  }
  const from = { source: "api", fallbackReason: null } as const;
  const page = parsePage(paged.answer.result);
  if (page === null) {
    return { view: "error", reason: SHAPE_REASON, ...from };
  }
  const firstAndLast = cursor.before === undefined && page.nextBefore === null;
  return {
    view: "listed",
    questions: joinById(open.questions, paged.questions),
    allLoaded: !page.paged || firstAndLast,
    nextBefore: page.nextBefore,
    ...from,
  };
}

export async function loadQuestions(
  client: Pick<FleetWebApiClient, "fetchQuestionList"> =
    createFleetWebApiClient(),
  now: () => Date = () => new Date(),
  before?: unknown,
): Promise<QuestionsData> {
  const observedAtIso = now().toISOString();
  const fromCursor = before !== undefined;
  const cursor = readCursor(before);
  if (cursor === null) {
    return {
      view: "error",
      reason: "the before in the page address cannot be a question id",
      source: "api",
      fallbackReason: null,
      observedAtIso,
      fromCursor,
    };
  }
  return {
    ...(await readQuestions(client, cursor)),
    observedAtIso,
    fromCursor,
  };
}
