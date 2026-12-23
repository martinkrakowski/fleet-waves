import { describe, expect, it } from 'vitest';

import { parseInstallation } from '../parse.js';

const withDispatch = (dispatch: unknown): unknown => ({
  schemaVersion: 2,
  forge: { mode: 'none' },
  tools: ['opencode'],
  hosts: {
    lane: {
      transport: 'local',
      worktreeRoot: '/srv/fleet/worktrees',
      roles: ['orchestrator', 'lane-runner'],
      runner: { kind: 'opencode', port: 46000 },
    },
  },
  policy: { dispatch },
});

describe('policy.dispatch', () => {
  it.each([{ holdOnRedBase: true }, { holdOnRedBase: false }, {}])('keeps %j as written', (dispatch) => {
    const parsed = parseInstallation(withDispatch(dispatch));
    expect(parsed.ok ? parsed.installation.policy : parsed.errors).toEqual({ dispatch });
  });

  it.each([
    [true, 'policy.dispatch: must be an object'],
    [{ holdOnRedBase: 'yes' }, 'policy.dispatch.holdOnRedBase: must be a boolean'],
  ])('refuses %j', (dispatch, message) => {
    const parsed = parseInstallation(withDispatch(dispatch));
    expect(parsed.ok ? [] : parsed.errors).toEqual([message]);
  });

  it('refuses an unknown key', () => {
    expect(parseInstallation(withDispatch({ holdOnRed: true })).ok).toBe(false);
  });
});
