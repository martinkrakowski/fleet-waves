/** UTF-16 code-unit order: the order the default `sort()` gives strings, stated explicitly. */
export function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
