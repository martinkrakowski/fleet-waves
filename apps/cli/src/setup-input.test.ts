import { describe, expect, it } from 'vitest';

import {
  decodeSetupArguments,
  decodeSetupEnvironment,
  decodeSetupLine,
  DEFAULT_WEB_PORT,
  SETUP_MESSAGES,
} from './setup-input.js';

const invalidArguments = { ok: false, message: SETUP_MESSAGES.invalidArguments };
const invalidLine = { ok: false, message: SETUP_MESSAGES.invalidLine };

describe('decodeSetupArguments', () => {
  it('reads the flags, the default port and the port bounds', () => {
    expect(decodeSetupArguments(['--ui'])).toEqual({ ok: true, help: false, webPort: DEFAULT_WEB_PORT });
    expect(decodeSetupArguments(['--help'])).toEqual({ ok: true, help: true, webPort: DEFAULT_WEB_PORT });
    expect(decodeSetupArguments(['--ui', '--web-port', '1'])).toEqual({ ok: true, help: false, webPort: 1 });
    expect(decodeSetupArguments(['--ui', '--web-port=65535'])).toEqual({ ok: true, help: false, webPort: 65535 });
  });

  it('returns a typed refusal for bad, reserved and oversize arguments', () => {
    for (const argv of [
      [],
      ['--ui', '--ui'],
      ['--ui', '--bogus'],
      ['--ui', '--web-port', '65536'],
      ['--ui', '--__proto__'],
      ['--ui', '--constructor'],
      ['--ui', '--prototype'],
    ]) {
      expect(decodeSetupArguments(argv), argv.join(' ')).toEqual(invalidArguments);
    }
    expect(decodeSetupArguments(['--ui', 'a'.repeat(257)])).toEqual({
      ok: false,
      message: SETUP_MESSAGES.argumentTooLong,
    });
  });
});

describe('decodeSetupEnvironment', () => {
  it('reads the two named values and refuses a non-text one', () => {
    expect(
      decodeSetupEnvironment({ FLEET_DEPLOYMENT: 'staging', FLEET_STATE_DIR: '/a', UNKNOWN_KEY: 'x' }),
    ).toEqual({ ok: true, deployment: 'staging', stateDir: '/a' });
    expect(decodeSetupEnvironment({ FLEET_DEPLOYMENT: 12 as unknown as string })).toEqual({
      ok: false,
      message: SETUP_MESSAGES.invalidEnvironment,
    });
  });
});

describe('decodeSetupLine', () => {
  it('reads a port line and an activity line', () => {
    expect(decodeSetupLine('4123')).toEqual({ ok: true, kind: 'port', port: 4123 });
    expect(decodeSetupLine('activity')).toEqual({ ok: true, kind: 'activity' });
  });

  it('returns a typed refusal for every other line', () => {
    for (const line of ['', 'null', '0', '65536', '{"port":3000}', '__proto__', 'constructor', 'prototype']) {
      expect(decodeSetupLine(line), line).toEqual(invalidLine);
    }
    expect(decodeSetupLine('a'.repeat(257))).toEqual({ ok: false, message: SETUP_MESSAGES.lineTooLong });
  });
});
