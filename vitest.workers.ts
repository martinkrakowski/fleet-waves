// The test worker cap every vitest run in this repository honours. Vitest's own
// default is the host's core count minus one, which on a large shared host
// multiplies with every concurrent gate; FLEET_V2_TEST_WORKERS bounds it. Unset
// or empty means the default; a set value that is not a positive integer is
// refused rather than ignored, so a typo cannot silently lift the cap.
export const DEFAULT_TEST_WORKERS = 4;

export function resolveTestWorkers(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env.FLEET_V2_TEST_WORKERS;
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_TEST_WORKERS;
  }
  const text = raw.trim();
  if (!/^[1-9][0-9]{0,3}$/.test(text)) {
    throw new Error('FLEET_V2_TEST_WORKERS must be a positive integer (1 to 9999)');
  }
  return Number(text);
}
