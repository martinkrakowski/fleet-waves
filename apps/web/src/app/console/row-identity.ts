/**
 * What a shown row is known by. The buffer keeps the same row object for as
 * long as it holds the row, while a row's position moves up whenever the oldest
 * rows are dropped. An attempt, source and sequence number do not name one row
 * either: a gap may stand at the number of the row before it, and a control
 * carries no number. So the object itself is the identity.
 */

import { isErrorRow, type TailRow } from "./console-view";

/** Gives each row object its own key, the same one every time it is asked. */
export function createRowKeys(): (row: TailRow) => string {
  const keys = new WeakMap<TailRow, string>();
  let next = 0;
  return (row) => {
    const known = keys.get(row);
    if (known !== undefined) {
      return known;
    }
    const key = String(next);
    next += 1;
    keys.set(row, key);
    return key;
  };
}

/**
 * The next or previous shown error row, seen from the `marked` one. `held` is
 * every row of the buffer and `shown` those the filters leave, in the same
 * order. Without a mark, or once the marked row is no longer held, a jump goes to
 * the oldest or the newest error.
 */
export function findErrorJump(
  held: readonly TailRow[],
  shown: readonly TailRow[],
  marked: TailRow | null,
  forward: boolean,
): TailRow | null {
  const errors = shown.filter((row) => isErrorRow(row));
  const from = marked === null ? -1 : held.indexOf(marked);
  if (from === -1) {
    return (forward ? errors[0] : errors.at(-1)) ?? null;
  }
  const position = new Map(held.map((row, index) => [row, index]));
  const at = (row: TailRow): number => position.get(row) ?? -1;
  const found = forward
    ? errors.find((row) => at(row) > from)
    : errors.findLast((row) => at(row) < from);
  return found ?? null;
}
