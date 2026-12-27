// The per-test and per-hook timeout every vitest run in this repository honours
// when FLEET_V2_TEST_TIMEOUT_MS is set. Vitest's own 5000 ms default fails real-git,
// filesystem and subprocess tests at random when several gates share one host; the
// conducted gate's unit test command sets 30000. The e2e command sets no value, so
// with FLEET_E2E_SSH=1, which every e2e run carries, the same 30000 is the default.
// Otherwise unset or empty keeps Vitest's default, so a local developer run is
// unchanged; a set value that is not a positive integer is
// refused rather than ignored, so a typo cannot silently restore the default.
const E2E_TEST_TIMEOUT_MS = 30_000;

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
    return Object.getOwnPropertyDescriptor(env, 'FLEET_E2E_SSH')?.value === '1' ? E2E_TEST_TIMEOUT_MS : undefined;
  }
  const text = raw.trim();
  if (!/^[1-9][0-9]{0,6}$/.test(text)) {
    throw new Error('FLEET_V2_TEST_TIMEOUT_MS must be a positive integer (1 to 9999999)');
  }
  return Number(text);
}
