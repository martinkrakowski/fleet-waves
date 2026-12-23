import { describe, expect, it } from 'vitest';
import { effectiveDispatchMode, parseRunnerRegistry, RUNNER_DISPATCH_MODES } from '../runner-registry.js';

const entry = { runnerId: 'runner-a', host: 'box1', leaseScope: 'gates', credentialFile: '/etc/fleet/runner-a.digest' };
const parse = (runner: unknown) => parseRunnerRegistry({ schemaVersion: 1, runners: [runner] });
const INVALID = { ok: false, reason: 'invalid-entry' };

describe('the dispatch mode of a runner registry entry', () => {
  it('is ssh for an entry that does not name one, which parses as before', () => {
    const parsed = parse(entry);
    const [read] = parsed.ok ? parsed.registry.runners : [];
    expect(read && 'dispatchMode' in read).toBe(false);
    expect(read && effectiveDispatchMode(read)).toBe('ssh');
  });

  it('is kept when it is ssh, shadow or pull', () => {
    for (const dispatchMode of RUNNER_DISPATCH_MODES) {
      const parsed = parse({ ...entry, dispatchMode });
      expect(parsed.ok && parsed.registry.runners.map(effectiveDispatchMode)).toEqual([dispatchMode]);
    }
  });

  it('refuses the whole registry for any other value, and the key set stays closed', () => {
    for (const dispatchMode of ['Pull', '', 'pull ', 'off', null, 1, {}, ['pull']]) expect(parse({ ...entry, dispatchMode }), JSON.stringify(dispatchMode)).toEqual(INVALID);
    expect(parse({ ...entry, dispatchmode: 'pull' })).toEqual(INVALID);
    expect(parse(Object.defineProperty({ ...entry }, 'dispatchMode', { get: () => 'pull', enumerable: true }))).toEqual({ ok: false, reason: 'hostile-input' });
  });
});
