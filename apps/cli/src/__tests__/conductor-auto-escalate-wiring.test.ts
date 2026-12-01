// B2: the live conductor driver wires the automatic park resume; the dry-run driver does not.
import { describe, expect, it } from 'vitest';

import { createFleetCliRuntime } from '../composition.js';
import { buildLiveConductorDriver } from '../conductor-wiring.js';

interface PassInternals {
  readonly deps: { readonly autoEscalate?: { readonly afterMinutes: number; readonly newUlid: () => string } };
}

describe('conductor automatic park resume wiring (B2)', () => {
  it('the live driver passes autoEscalate with the stall threshold', () => {
    const runtime = createFleetCliRuntime();
    const driver = buildLiveConductorDriver(runtime, { maxActiveRuns: 1 });
    const autoEscalate = (driver.pass as unknown as PassInternals).deps.autoEscalate;
    expect(autoEscalate).toBeDefined();
    expect(autoEscalate?.afterMinutes).toBe(runtime.conductor.stallAfterMinutes);
    expect(autoEscalate?.newUlid()).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });
});
