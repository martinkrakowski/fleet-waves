import { describe, expect, it } from 'vitest';
import { isSafeSshHost } from '../index.js';

describe('isSafeSshHost (ssh destination rule)', () => {
  it.each([
    ['lanehost'],
    ['runner.local'],
    ['host-1.example.com'],
    ['192.168.1.50'],
    ['user@lanehost'],
    ['user.name_x-1@host-1'],
  ])('accepts %j', (host) => {
    expect(isSafeSshHost(host)).toBe(true);
  });

  it('refuses unsafe ssh destinations including user@-option, shell metacharacters, whitespace, and non-strings', () => {
    const refused: unknown[] = [
      '',
      '-h',
      '-oProxyCommand=x',
      'user@-oProxyCommand=x',
      'user@-host',
      '-user@host',
      'user@',
      '@host',
      'a@b@c',
      'host;id',
      'host$(id)',
      'host`id`',
      'host|id',
      'host&id',
      'host name',
      ' host',
      'host\n',
      'host\t',
      'host\u0000',
      'host\u001b',
      'host_name',
      'host:22',
      '[::1]',
      undefined,
      null,
      22,
      ['host'],
      { toString: () => 'host' },
    ];
    for (const value of refused) {
      expect(isSafeSshHost(value as string), JSON.stringify(value)).toBe(false);
    }
  });
});
