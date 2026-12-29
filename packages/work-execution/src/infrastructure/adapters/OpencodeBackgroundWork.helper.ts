/**
 * Whether a session that is idle right now still has work of its own ahead of it, read from the
 * message list `ocm-run --usage <session-id>` prints (the session on the first line, the newest page
 * of messages, newest first, on the second).
 *
 * An opencode 2.x tool call that goes to the background returns at once (`metadata.status`
 * `running`, with the shell's or the subagent's id) and the turn may end while the command runs. When
 * the command ends, the server adds a `synthetic` notice to that session and the session works on. The
 * server lists only sessions inside a turn as active, so the message list is what shows the rest.
 */

import type { SubprocessResult } from './ExecutionRunnerAdapter.adapter.js';

export type BackgroundWork =
  /** The session has nothing left that would start another turn. */
  | { readonly kind: 'settled' }
  /** `ids`: the background work the session still waits for; empty when only a notice is unanswered. */
  | { readonly kind: 'pending'; readonly ids: readonly string[] }
  | { readonly kind: 'unreadable'; readonly reason: string };

/** The sources of the notices the server adds when background work ends. */
const NOTICE_SOURCES: ReadonlySet<unknown> = new Set(['shell', 'subagent', 'image']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ownValue(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** The ids of the shells and subagents one assistant message left running, or null when one has no id. */
function startedIn(message: Record<string, unknown>): string[] | null {
  const ids: string[] = [];
  for (const part of Array.isArray(message.content) ? message.content : []) {
    if (!isRecord(part) || part.type !== 'tool' || !isRecord(part.state)) continue;
    const metadata = part.state.metadata;
    // A call that has not returned yet is an active turn, which the server lists itself.
    if (part.state.status !== 'completed' || !isRecord(metadata) || ownValue(metadata, 'status') !== 'running') continue;
    const id = nonEmptyString(ownValue(metadata, 'shellID')) ?? nonEmptyString(ownValue(metadata, 'sessionID'));
    if (id === null) return null;
    ids.push(id);
  }
  return ids;
}

/** `messages` is one page, newest first. Linear in the page. */
export function backgroundWorkOf(messages: readonly unknown[]): BackgroundWork {
  const running = new Set<string>();
  let unansweredNotice = false;
  for (const message of [...messages].reverse()) {
    if (!isRecord(message)) return { kind: 'unreadable', reason: 'a session message is not an object' };
    if (message.type === 'assistant') {
      const ids = startedIn(message);
      if (ids === null) return { kind: 'unreadable', reason: 'a running background tool call has no id' };
      for (const id of ids) running.add(id);
    } else if (message.type === 'idle') {
      unansweredNotice = false;
    } else if (message.type === 'synthetic' && isRecord(message.metadata) && NOTICE_SOURCES.has(message.metadata.source)) {
      const { shellID, childID } = message.metadata;
      for (const id of [shellID, childID]) if (typeof id === 'string') running.delete(id);
      // The notice starts a turn, and only the end of that turn (an `idle` marker) settles it.
      unansweredNotice = true;
    }
  }
  return running.size > 0 || unansweredNotice ? { kind: 'pending', ids: [...running] } : { kind: 'settled' };
}

function dataOf(line: string | undefined): unknown {
  if (line === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The answer of one finished `ocm-run --usage <session-id>`. Anything not understood is `unreadable`. */
export function readBackgroundWork(result: SubprocessResult, sessionId: string): BackgroundWork {
  if (result.exitCode === 1 && result.stderr.includes(`no session ${sessionId} on the server`)) {
    return { kind: 'settled' };
  }
  // A 1.x server has no background commands.
  if (result.exitCode === 3 && result.stderr.includes('--usage needs a v2 server')) {
    return { kind: 'settled' };
  }
  if (result.exitCode !== 0) {
    return { kind: 'unreadable', reason: `the session's messages could not be read (exit ${result.exitCode})` };
  }
  const lines = result.stdout.split('\n').filter((line) => line.trim() !== '');
  const session = dataOf(lines[0]);
  const messages = dataOf(lines[1]);
  if (!isRecord(session) || session.id !== sessionId || !Array.isArray(messages)) {
    return { kind: 'unreadable', reason: "the session's messages could not be read" };
  }
  return backgroundWorkOf(messages);
}
