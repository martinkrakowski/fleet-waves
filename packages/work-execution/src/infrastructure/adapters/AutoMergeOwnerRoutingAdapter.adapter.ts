// Implemented adapter — auto-merge consumer (cross-context step).
/**
 * AutoMergeOwnerRoutingAdapter implements AutoMergeOwnerRoutingPort by
 * in-process delegation to operator-coordination's AskOwnerQuestionPort and
 * RecordAttentionItemPort, bound by the composition root. Each mapping is
 * owned here; nothing is thrown. An unbound delegate answers refused with
 * 'not-configured'.
 */

import { createHash } from 'node:crypto';

import {
  CONTROL_CHARACTER,
  OWNER_QUESTION_KEY_PATTERN,
  OWNER_QUESTION_TITLE_MAX_BYTES,
} from '@fleet/operator-coordination';
import type {
  AskOwnerQuestionPort,
  AskOwnerQuestionRequest,
  AskOwnerQuestionResult,
  RecordAttentionItemBody,
  RecordAttentionItemPort,
  RecordAttentionItemResult,
} from '@fleet/operator-coordination';
import { containsSecretShape } from '@fleet/shared';

import type {
  AutoMergeNotice,
  AutoMergeNoticeResult,
  AutoMergeOwnerRoutingPort,
} from '../../application/ports/out/AutoMergeOwnerRoutingPort.out-port.js';

export interface AutoMergeOwnerRoutingDelegates {
  readonly askOwnerQuestion?: Pick<AskOwnerQuestionPort, 'askOwnerQuestion'>;
  readonly recordAttentionItem?: Pick<RecordAttentionItemPort, 'recordAttentionItem'>;
  /** Mints owner-question ids; injected by the composition root. */
  readonly newQuestionId?: () => string;
}

/** A notice line on one line: line breaks and other control characters become spaces. */
function oneLine(text: string): string {
  return Array.from(text, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f ? ' ' : char;
  }).join('');
}

/** `reason`, then each line after `' | '`, cut to 1000 characters. */
function summaryOf(notice: AutoMergeNotice): string {
  let summary = notice.reason;
  for (const line of notice.lines) {
    summary = summary + ' | ' + oneLine(line);
  }
  return summary.slice(0, 1000);
}

/** The owner-question body: a title line, reason, head and each notice line, joined with newlines, cut to 8000 characters. */
function bodyOf(notice: AutoMergeNotice): string {
  const lines: string[] = [
    'Auto-merge did not merge attempt ' + notice.attemptId + ' (work order ' + notice.workOrderId + ').',
    'Reason: ' + notice.reason,
    'Head: ' + (notice.headSha ?? 'none'),
  ];
  for (const line of notice.lines) {
    lines.push('- ' + oneLine(line));
  }
  return lines.join('\n').slice(0, 8000);
}

/**
 * The owner-question title. A composed title the ask would refuse gives way to
 * a fixed one, so the question that gates the work order is still asked.
 */
function questionTitle(notice: AutoMergeNotice): string {
  const title = ('Auto-merge held attempt ' + notice.attemptId + ': ' + notice.reason).slice(0, 200);
  const askable =
    !CONTROL_CHARACTER.test(title) &&
    !containsSecretShape(title) &&
    new TextEncoder().encode(title).byteLength <= OWNER_QUESTION_TITLE_MAX_BYTES;
  return askable ? title : 'Auto-merge held an attempt';
}

/**
 * The key the question is found again by. The routing key embeds the attempt
 * id; one the question store would not take is replaced by its digest, which is
 * the same on every repeat.
 */
function questionKey(key: string): string {
  if (OWNER_QUESTION_KEY_PATTERN.test(key) && !containsSecretShape(key)) return key;
  return 'auto-merge/sha256:' + createHash('sha256').update(key).digest('hex');
}

/** The most characters an escaped block ref keeps: the question's byte bound on a ref. */
const BLOCK_REF_MAX_CHARS = 256;

/**
 * The work order as a block ref the ask takes. An id with characters a new
 * question may not show is named with each of them escaped.
 */
function workOrderRef(workOrderId: string): string {
  if (!CONTROL_CHARACTER.test(workOrderId)) return workOrderId;
  return workOrderId
    .replace(new RegExp(CONTROL_CHARACTER, 'g'), (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
    .slice(0, BLOCK_REF_MAX_CHARS);
}

export class AutoMergeOwnerRoutingAdapter implements AutoMergeOwnerRoutingPort {
  constructor(private readonly delegate?: AutoMergeOwnerRoutingDelegates) {}

  async recordAttention(notice: AutoMergeNotice): Promise<AutoMergeNoticeResult> {
    const attention = this.delegate?.recordAttentionItem;
    if (!attention) {
      return { outcome: 'refused', reason: 'not-configured' };
    }
    const body: RecordAttentionItemBody = {
      projectId: notice.projectId,
      kind: 'auto-merge',
      subject: { kind: 'attempt', ref: notice.attemptId },
      workOrderId: notice.workOrderId,
      summary: summaryOf(notice),
    };
    let answer: RecordAttentionItemResult;
    try {
      answer = await attention.recordAttentionItem(body, 'auto-merge');
    } catch {
      return { outcome: 'refused', reason: 'attention item could not be recorded' };
    }
    switch (answer.outcome) {
      case 'raised':
      case 'reopened':
        return { outcome: 'recorded' };
      case 'refreshed':
        return { outcome: 'exists' };
      case 'refused':
        return { outcome: 'refused', reason: 'attention item refused: ' + answer.code };
      default:
        return { outcome: 'refused', reason: 'unexpected attention answer' };
    }
  }

  async askOwner(notice: AutoMergeNotice): Promise<AutoMergeNoticeResult> {
    const questions = this.delegate?.askOwnerQuestion;
    const newQuestionId = this.delegate?.newQuestionId;
    if (!questions || !newQuestionId) {
      return { outcome: 'refused', reason: 'not-configured' };
    }
    let questionId: string;
    try {
      questionId = newQuestionId();
    } catch {
      return { outcome: 'refused', reason: 'owner question id could not be minted' };
    }
    const title = questionTitle(notice);
    const request: AskOwnerQuestionRequest = {
      questionId,
      askedBy: 'auto-merge',
      title,
      body: bodyOf(notice),
      doorKind: 'two-way',
      blocks: [{ kind: 'work-order', ref: workOrderRef(notice.workOrderId) }],
      idempotencyKey: questionKey(notice.key),
      options: [
        {
          id: 'merge-by-hand',
          label: 'Merge it by hand',
          consequence:
            'You review and merge the pull request yourself; auto-merge does nothing more for this head.',
        },
        {
          id: 'hold',
          label: 'Leave it held',
          consequence:
            'Nothing merges; run fleet-v2 attempt auto-merge for this attempt after the cause is fixed.',
        },
      ],
      recommendation: {
        optionId: 'hold',
        because: 'Auto-merge stopped for a reason it could not resolve itself.',
      },
    };
    let answer: AskOwnerQuestionResult;
    try {
      answer = await questions.askOwnerQuestion(request);
    } catch {
      return { outcome: 'refused', reason: 'owner question could not be asked' };
    }
    switch (answer.outcome) {
      case 'asked':
        return { outcome: 'recorded' };
      case 'exists':
        return { outcome: 'exists' };
      case 'refused':
        return { outcome: 'refused', reason: 'owner question refused' };
      default:
        return { outcome: 'refused', reason: 'unexpected owner question answer' };
    }
  }
}
