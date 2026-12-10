// The per-test and per-hook timeout every vitest run in this repository honours
// when FLEET_V2_TEST_TIMEOUT_MS is set. Vitest's own 5000 ms default fails real-git,
// filesystem and subprocess tests at random when several gates share one host; the
// conducted gate command sets 30000. Unset or empty keeps Vitest's default, so a
// local developer run is unchanged; a set value that is not a positive integer is
// refused rather than ignored, so a typo cannot silently restore the default.
export function resolveTestTimeoutMs(env: Readonly<Record<string, string | undefined>>): number | undefined {
  if (env === null || typeof env !== 'object') {
    throw new Error('FLEET_V2_TEST_TIMEOUT_MS environment record must be an object');
  }
  const descriptor = Object.getOwnPropertyDescriptor(env, 'FLEET_V2_TEST_TIMEOUT_MS');
  if (
    descriptor !== undefined &&
    (descriptor.get !== undefined ||
      descriptor.set !== undefined ||
      (descriptor.value !== undefined && typeof descriptor.value !== 'string'))
  ) {
    throw new Error('FLEET_V2_TEST_TIMEOUT_MS must be a string');
  }
  const raw = descriptor?.value as string | undefined;
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const text = raw.trim();
  if (!/^[1-9][0-9]{0,6}$/.test(text)) {
    throw new Error('FLEET_V2_TEST_TIMEOUT_MS must be a positive integer (1 to 9999999)');
  }
  return Number(text);
}
