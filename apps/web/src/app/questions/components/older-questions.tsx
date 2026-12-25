/**
 * Links between the newest questions and older pages of them. View controls:
 * they only change the page address, so they act at once.
 */

import Link from "next/link";
import { olderCursor, questionsHref, type StateFilter } from "../question-view";
import styles from "../questions.module.css";

export function OlderQuestions({
  state,
  nextBefore,
  fromCursor,
}: {
  readonly state: StateFilter;
  readonly nextBefore: string | null;
  readonly fromCursor: boolean;
}) {
  const cursor = olderCursor(state, nextBefore);
  if (cursor === null && !fromCursor) {
    return null;
  }
  return (
    <nav className={styles.tools} aria-label="Older and newer questions">
      {fromCursor ? (
        <Link href={questionsHref(state, null)}>
          Back to the newest questions
        </Link>
      ) : null}
      {cursor !== null ? (
        <Link href={questionsHref(state, cursor)}>Show older questions</Link>
      ) : null}
    </nav>
  );
}
