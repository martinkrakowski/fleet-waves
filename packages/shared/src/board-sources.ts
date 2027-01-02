/** Every store or read the work board depends on, in the one order used everywhere. */
export const BOARD_SOURCES = [
  'plans', 'work-orders', 'attempts', 'runs', 'declarations', 'pr-links', 'link-conflicts',
  'merge-records', 'forge-observation', 'owner-items', 'questions', 'attention', 'review-evidence',
  'reservations', 'project-profiles', 'brief-reads', 'installation',
] as const;
export type BoardSource = (typeof BOARD_SOURCES)[number];

/** Whether a reading is older than the limit at the time of the board. A time that cannot be read counts as old. */
export function isOldReading(readAtIso: string, boardAtIso: string, staleMinutes: number): boolean {
  return !(Date.parse(boardAtIso) - Date.parse(readAtIso) <= staleMinutes * 60_000);
}
