/** The `questions` command group of the CLI driver; its entries moved verbatim from the command table. */

import { types } from 'node:util';

import type { AnswerOwnerQuestionRequest, ListOwnerQuestionsRequest, OwnerQuestionState } from '@fleet/operator-coordination';
import { createCodec } from '@fleet/shared';
import { optStr, num, OWNER_QUESTION_STATES, TERMINAL_WAIT_STATES, ISO_WITH_ZONE, DEFAULT_WAIT_MAX_MS, DEFAULT_WAIT_INTERVAL_MS, questionIdPositional, readQuestionFile, parseDurationOption, sleep, CliUsageError } from './payload.js';
import type { CommandHandler, Payload } from './payload.js';
import { digestCommand } from './questions-digest.js';

/** The page `questions list` asks for when no `--limit` is given. */
const DEFAULT_LIST_LIMIT = 100;
/** The largest page `questions list --limit` asks for, as the use case allows. */
const MAX_LIST_LIMIT = 500;
/** The largest `--json` text `questions list` accepts, in bytes. */
export const MAX_LIST_JSON_BYTES = 16_384;
/**
 * The longest cursor `questions list` passes on. A cursor the use case finds
 * too long is its own refusal (exit 1); this bound only keeps one payload
 * bounded.
 */
const MAX_LIST_CURSOR_CHARS = 16_384;
/** The hint every refused `--since` carries. */
const SINCE_HINT =
  "questions list '--since' must be an ISO timestamp with an explicit zone (e.g. 2026-10-16T08:00:00Z or +02:00)";

/**
 * The one schema `questions list` decodes its payload through: the exact keys
 * the command accepts, one type per key, and no reserved name. `limit` is the
 * whole number of questions one page holds, `before` the cursor of the next
 * page, `state` one known state and `since` an ISO timestamp with an
 * explicit zone. A refused shape is a usage error (exit 2): the use case is
 * never called with a page it would have to refuse itself.
 */
const LIST_PAYLOAD = createCodec('fleet.questions.list', {
  kind: 'object',
  exact: true,
  fields: {
    state: { optional: { kind: 'string', maxLength: 32 } },
    since: { optional: { kind: 'string', maxLength: 64, pattern: ISO_WITH_ZONE.source } },
    limit: { kind: 'integer', min: 1, max: MAX_LIST_LIMIT },
    before: { optional: { kind: 'string', maxLength: MAX_LIST_CURSOR_CHARS } },
  },
}, { isProxy: types.isProxy });

/**
 * The payload as the schema sees it: every own key of the parsed payload,
 * with the flag form of `--limit` (a string of digits) turned into the number
 * it names and the default page size filled in when the flag is absent.
 * Nothing else is read from the raw payload.
 */
function listPayloadCandidate(p: Payload): Record<string, unknown> {
  const candidate: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    const value = p[key];
    const limit = key === 'limit' && typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    Object.defineProperty(candidate, key, {
      value: limit,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (!Object.hasOwn(candidate, 'limit')) {
    candidate['limit'] = DEFAULT_LIST_LIMIT;
  }
  return candidate;
}

/** The usage error for a refused payload field; the message names the field, never a value. */
function listPayloadRefusal(path: string | null): CliUsageError {
  switch (path) {
    case 'limit':
      return new CliUsageError(`questions list '--limit' must be a whole number from 1 to ${MAX_LIST_LIMIT}`);
    case 'before':
      return new CliUsageError("questions list '--before' must be a question id");
    case 'state':
      return new CliUsageError(`questions list state must be one of: ${OWNER_QUESTION_STATES.join(', ')}`);
    case 'since':
      return new CliUsageError(SINCE_HINT);
    default:
      return new CliUsageError('questions list was given an option it does not accept');
  }
}

/** Whether a state name is one of the states a question can hold. */
function isQuestionState(value: string): value is OwnerQuestionState {
  return (OWNER_QUESTION_STATES as readonly string[]).includes(value);
}

/** The state a question can hold; an unknown name is a usage error. */
function questionStateOrRefuse(value: string): OwnerQuestionState {
  if (!isQuestionState(value)) {
    throw new CliUsageError(`questions list state must be one of: ${OWNER_QUESTION_STATES.join(', ')}`);
  }
  return value;
}

/**
 * The list request: the decoded payload, with the rules the schema cannot
 * express (a known state, a real instant, a non-blank cursor). The page is
 * always bounded: an omitted `--limit` asks for the default page.
 */
function readListRequest(p: Payload): ListOwnerQuestionsRequest {
  const decoded = LIST_PAYLOAD.decode(listPayloadCandidate(p));
  if (!decoded.ok) {
    throw listPayloadRefusal(decoded.path);
  }
  const { state: rawState, since, limit, before } = decoded.value;
  const state = rawState === undefined ? undefined : questionStateOrRefuse(rawState);
  if (since !== undefined && Number.isNaN(Date.parse(since))) {
    throw new CliUsageError(SINCE_HINT);
  }
  if (before !== undefined && before.trim() === '') {
    throw new CliUsageError("questions list '--before' must be a question id");
  }
  return {
    ...(state !== undefined ? { state } : {}),
    ...(since !== undefined ? { since } : {}),
    limit,
    ...(before !== undefined ? { before } : {}),
  };
}

export const questionsCommands: Readonly<Record<string, CommandHandler>> = {
    ask: async (p, rt) => {
      const filePath = optStr(p, 'file');
      if (filePath === undefined) {
        throw new CliUsageError(
          "questions ask requires '--file <path>' pointing at one JSON question record",
        );
      }
      return rt.coordination.askOwnerQuestion.askOwnerQuestion(readQuestionFile(filePath));
    },
    list: async (p, rt) =>
      rt.coordination.listOwnerQuestions.listOwnerQuestions(readListRequest(p)),
    digest: digestCommand,
    show: async (p, rt) =>
      rt.coordination.readOwnerQuestion.readOwnerQuestion({
        questionId: questionIdPositional(p, 'show'),
      }),
    answer: async (p, rt) => {
      const questionId = questionIdPositional(p, 'answer');
      const revision = num(p, 'revision', Number.NaN);
      if (!Number.isInteger(revision) || revision < 1) {
        throw new CliUsageError(
          "questions answer requires '--revision <n>' naming the question revision you are answering",
        );
      }
      const accepts = p['accept'] === true;
      const rejects = p['reject'] === true;
      const optionId = optStr(p, 'option');
      const text = optStr(p, 'text');
      const reason = optStr(p, 'reason');
      const shapeCount = (accepts ? 1 : 0) + (rejects ? 1 : 0) + (optionId !== undefined ? 1 : 0);
      if (shapeCount !== 1) {
        throw new CliUsageError(
          "questions answer requires exactly one of '--accept', '--reject' or '--option <id>'",
        );
      }
      if (accepts && (reason !== undefined || text !== undefined)) {
        throw new CliUsageError("'--accept' records the recommendation and takes no '--reason' or '--text'");
      }
      if (rejects && (optionId !== undefined || text !== undefined)) {
        throw new CliUsageError("'--reject' takes an optional '--reason' only");
      }
      if (optionId === undefined && text !== undefined) {
        throw new CliUsageError("'--text' answers alongside '--option <id>'");
      }
      const request: AnswerOwnerQuestionRequest = {
        questionId,
        questionRevision: revision,
        shape: accepts ? 'accept' : rejects ? 'reject' : 'answer',
        answeredVia: 'cli',
        ...(optionId !== undefined ? { optionId } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(reason !== undefined ? { reason } : {}),
      };
      return rt.coordination.answerOwnerQuestion.answerOwnerQuestion(request);
    },
    sync: async (_p, rt) => rt.coordination.syncOneWayOwnerQuestions.syncOneWayOwnerQuestions(),
    expire: async (_p, rt) => rt.coordination.expireOwnerQuestions.expireOwnerQuestions(),
    acknowledge: async (p, rt) => {
      const by = optStr(p, 'by');
      if (by === undefined) {
        throw new CliUsageError("questions acknowledge requires '--by <name>' naming who acted on the answer");
      }
      return rt.coordination.acknowledgeOwnerAnswer.acknowledgeOwnerAnswer({
        questionId: questionIdPositional(p, 'acknowledge'),
        by,
      });
    },
    wait: async (p, rt) => {
      const questionId = questionIdPositional(p, 'wait');
      const maxMs = parseDurationOption(p, 'max', DEFAULT_WAIT_MAX_MS);
      const intervalMs = parseDurationOption(p, 'interval', DEFAULT_WAIT_INTERVAL_MS);
      if (intervalMs <= 0) {
        throw new CliUsageError("'--interval' must be greater than zero");
      }
      const deadline = Date.now() + maxMs;
      for (;;) {
        // Every round syncs first: a one-way question is settled by the signed
        // owner decision its linked request carries, never by this poll.
        await rt.coordination.syncOneWayOwnerQuestions.syncOneWayOwnerQuestions();
        const read = await rt.coordination.readOwnerQuestion.readOwnerQuestion({ questionId });
        if (read.outcome === 'found' && TERMINAL_WAIT_STATES.includes(read.question.state)) {
          return { outcome: read.question.state, question: read.question };
        }
        if (Date.now() >= deadline) {
          return {
            outcome: 'timeout',
            ...(read.outcome === 'found' ? { question: read.question } : {}),
            reason:
              read.outcome === 'found'
                ? `the question is still ${read.question.state} after the waited time`
                : 'no owner question is recorded for that id',
          };
        }
        await sleep(Math.min(intervalMs, deadline - Date.now()));
      }
    },
};
