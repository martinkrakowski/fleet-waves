import { describe, expect, it } from 'vitest';

import {
  ORCHESTRATOR_REDACTION_RULES,
  redactOrchestratorText,
} from '../orchestrator-redaction.js';

const samples: ReadonlyArray<{
  readonly rule: string;
  readonly value: string;
}> = [
  {
    rule: 'bearer-token',
    value: `Bearer ${'a'.repeat(24)}`,
  },
  {
    rule: 'basic-credential',
    value: `Authorization: ${'Basic'} ${'A'.repeat(24)}`,
  },
  {
    rule: 'named-value',
    value: `"service ${'password'}"${': "opaque-value"'}`,
  },
  {
    rule: 'github-token',
    value: `gh${'p_'}${'A'.repeat(30)}`,
  },
  {
    rule: 'github-fine-grained-token',
    value: `github_${'pat_'}${'A'.repeat(30)}`,
  },
  {
    rule: 'gitlab-token',
    value: `gl${'pat-'}${'A'.repeat(24)}`,
  },
  {
    rule: 'aws-access-key',
    value: `AKI${'A'.repeat(17)}`,
  },
  {
    rule: 'private-key-block',
    value: `-----BEGIN ${'RSA '}PRIVATE KEY-----\nsecret-body\n-----END ${'RSA '}PRIVATE KEY-----`,
  },
  {
    rule: 'google-oauth-access-token',
    value: `ya29.${'a'.repeat(24)}`,
  },
  {
    rule: 'google-api-key',
    value: `AI${'za'}${'A'.repeat(30)}`,
  },
  {
    rule: 'openai-style-key',
    value: `sk${'-'}${'A'.repeat(24)}`,
  },
  {
    rule: 'openrouter-key',
    value: `sk${'-or-v1-'}${'a'.repeat(24)}`,
  },
  {
    rule: 'slack-token',
    value: `xox${'b-'}${'A'.repeat(12)}`,
  },
  {
    rule: 'jwt',
    value: `eyJ${'A'.repeat(24)}.${'B'.repeat(12)}.${'C'.repeat(12)}`,
  },
  {
    rule: 'ssh-public-key-material',
    value: `ssh-${'rsa '}AAAA${'A'.repeat(24)}`,
  },
  {
    rule: 'agy-oauth-file',
    value: `antigravity-${'oauth-token'}`,
  },
  {
    rule: 'opencode-server-password',
    value: `OPENCODE_${'SERVER_PASSWORD='}opaque-value`,
  },
  {
    rule: 'password-assignment',
    value: `service-${'password'}${': "opaque-value"'}`,
  },
  {
    rule: 'token-assignment',
    value: `service-${'token'}${': "opaque-value"'}`,
  },
  {
    rule: 'credential-assignment',
    value: `db_${'pass'}${': "opaque-value"'}`,
  },
  {
    rule: 'basic-auth-url',
    value: `${'https'}${'://user'}${':'}${'pass1234'}${'@'}example.test/path`,
  },
  {
    rule: 'basic-auth-url',
    value: `${'postgres'}${'://user:pass1234@db.example/path'}`,
  },
  {
    rule: 'secret-env-assignment',
    value: `SERVICE_${'TOKEN='}opaque-value`,
  },
  {
    rule: 'home-path',
    value: `/home/${'lane'}/.ssh/id_rsa`,
  },
  {
    rule: 'email-address',
    value: `lane-${'tester@example.test'}`,
  },
  {
    rule: 'authorization-header',
    value: `Authorization: ${['Di', 'gest'].join('')} ${'x'.repeat(24)}`,
  },
  {
    rule: 'url-query-credential',
    value: `https://example.test/path?${'X-Amz-Sig'}${'nature'}=${['opaque', 'value', '4821'].join('-')}`,
  },
  {
    rule: 'long-hex',
    value: `zzz${'a1b2c3d4'.repeat(5)}`,
  },
  {
    rule: 'long-opaque-blob',
    value: ['mixed', 'Case1'].join('').repeat(5),
  },
];

describe('orchestrator redaction', () => {
  it('redacts every credential-shaped value and never echoes it', () => {
    expect([...new Set(samples.map((sample) => sample.rule))].sort()).toEqual(
      ORCHESTRATOR_REDACTION_RULES.map((rule) => rule.name).sort(),
    );

    for (const sample of samples) {
      const result = redactOrchestratorText(sample.value, 4096);

      expect(result.text).not.toContain(sample.value.replace('Authorization: ', ''));
      expect(result.text).toContain(`[redacted:${sample.rule}]`);
      expect(result.redactions).toBeGreaterThan(0);
      expect(result.truncated).toBe(false);
      expect(ORCHESTRATOR_REDACTION_RULES.some((rule) => rule.name === sample.rule)).toBe(true);
    }
  });

  it('fails closed when a credential exceeds a rule bound', () => {
    const overlongBearer = `Bearer ${'a'.repeat(513)}`;
    const overlongGithub = `gh${'p_'}${'A'.repeat(513)}`;
    const overlongPrivateKey = `-----BEGIN ${'RSA '}PRIVATE KEY-----\n${'x'.repeat(65_537)}`;
    const overlongUrl = `${'postgres'}://user:${'p'.repeat(257)}@db.example`;
    const overlongSchemeUrl = `${'a'.repeat(65)}://user:pass1234@db.example`;

    for (const [value, rule] of [
      [overlongBearer, 'bearer-token'],
      [overlongGithub, 'github-token'],
      [overlongPrivateKey, 'private-key-block'],
      [overlongUrl, 'basic-auth-url'],
      [overlongSchemeUrl, 'basic-auth-url'],
    ] as const) {
      const result = redactOrchestratorText(value, 4096);

      expect(result.text).toBe(`[redacted:${rule}]`);
      expect(result.text).not.toContain(value);
    }
  });

  it('redacts quoted assignment values with spaces and fails closed when overlong', () => {
    const openCodePassword = `OPENCODE_${'SERVER_PASSWORD="alpha beta"'}`;
    const serviceToken = `SERVICE_${'TOKEN="alpha beta"'}`;
    const overlongToken = `SERVICE_${'TOKEN="'}${'x'.repeat(4097)}`;
    const slash = String.fromCharCode(92);
    const escapedDoubleQuote = `SERVICE_${'TOKEN="alpha'}${slash}"secret"`;
    const escapedSingleQuote = `SERVICE_${"TOKEN='alpha"}${slash}'secret'`;
    const escapedWhitespace = `SERVICE_${'TOKEN=alpha'}${slash} beta`;
    const overlongName = `${'A'.repeat(1025)}TOKEN=opaque-value`;

    for (const [value, rule] of [
      [openCodePassword, 'opencode-server-password'],
      [serviceToken, 'secret-env-assignment'],
      [overlongToken, 'secret-env-assignment'],
      [escapedDoubleQuote, 'secret-env-assignment'],
      [escapedSingleQuote, 'secret-env-assignment'],
      [escapedWhitespace, 'secret-env-assignment'],
      [overlongName, 'secret-env-assignment'],
    ] as const) {
      const result = redactOrchestratorText(value, 4096);

      expect(result.text).toBe(`[redacted:${rule}]`);
      expect(result.text).not.toContain('alpha');
      expect(result.text).not.toContain('beta');
    }
  });

  it('redacts secret environment assignments for every sensitive name', () => {
    for (const name of ['TOKEN', 'SECRET', 'PASSWORD', 'KEY']) {
      const value = `SERVICE_${name}=${'opaque-value'}`;
      const result = redactOrchestratorText(value, 4096);

      expect(result.text).not.toContain(value);
      expect(result.text).toContain('[redacted:secret-env-assignment]');
    }
  });

  it('redacts home paths outside the repository roots', () => {
    const homePath = `/home/${'lane'}/.ssh/id_rsa`;
    const underscoreHomePath = '/home/_svc/.ssh/id_rsa';
    const dottedHomePath = `/home/${'lane.tester'}/.ssh/id_rsa`;
    const repositoryPath = 'packages/work-execution/src/domain/orchestrator-snapshot.ts';

    const result = redactOrchestratorText(
      `${homePath} ${underscoreHomePath} ${dottedHomePath} ${repositoryPath}`,
      4096,
    );

    expect(result.text).not.toContain(homePath);
    expect(result.text).not.toContain(underscoreHomePath);
    expect(result.text).not.toContain(dottedHomePath);
    expect(result.text).not.toContain('lane.tester');
    expect(result.text).toContain('[redacted:home-path]');
    expect(result.text).toContain(repositoryPath);
  });

  it('redacts a dotted home path as one marker and keeps the text around it', () => {
    const dottedHomePath = `/home/${'lane.tester'}/.ssh/id_rsa`;
    const text = `lane failed at ${dottedHomePath} today`;

    const result = redactOrchestratorText(text, 4096);

    expect(result.text).toBe('lane failed at [redacted:home-path] today');
    expect(result.text).not.toContain(dottedHomePath);
    expect(result.text).not.toContain('lane.tester');
    expect(result.redactions).toBe(1);
    expect(result.truncated).toBe(false);
  });

  it('cuts redacted text on a code-point boundary at the byte cap', () => {
    const result = redactOrchestratorText('a\u{1f600}b', 3);

    expect(result.text).toBe('a');
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThanOrEqual(3);
    expect(result.text.endsWith('\ud83d')).toBe(false);
  });

  it('refuses a byte cap that is not a positive safe integer', () => {
    expect(redactOrchestratorText('value', 64)).toEqual({ text: 'value', redactions: 0, truncated: false });
    for (const cap of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => redactOrchestratorText('value', cap)).not.toThrow();
      expect(redactOrchestratorText('value', cap)).toEqual({
        text: '',
        redactions: 0,
        truncated: true,
      });
    }
  });

  it('refuses text that is not a string without throwing', () => {
    expect(redactOrchestratorText('value', 64)).toEqual({ text: 'value', redactions: 0, truncated: false });
    expect(redactOrchestratorText(`zzz${'a1b2c3d4'.repeat(5)}`, 4096)).toEqual({
      text: 'zzz[redacted:long-hex]',
      redactions: 1,
      truncated: false,
    });
    for (const value of [null, undefined, 7, {}, [], { length: 4, 0: 'a', 1: 'b', 2: 'c', 3: 'd' }]) {
      expect(() => redactOrchestratorText(value as never, 64)).not.toThrow();
      expect(redactOrchestratorText(value as never, 64)).toEqual({
        text: '',
        redactions: 0,
        truncated: true,
      });
    }
  });

  // Built from parts so that no credential shape is written in this file.
  const hidden = ['opaque', 'value', '4821'].join('-');
  const encoded = Buffer.from(['user', hidden].join(':')).toString('base64');
  const password = ['pass', 'word'].join('');
  const token = ['to', 'ken'].join('');
  const secret = ['sec', 'ret'].join('');
  const apiKey = ['api', 'key'].join('_');

  it('redacts a quoted name and its quoted value', () => {
    for (const [value, expected] of [
      [`"${password}": "${hidden}"`, '[redacted:named-value]'],
      [`{"${token}":"${hidden}"}`, '{[redacted:named-value]}'],
      [`'${token}': '${hidden}'`, '[redacted:named-value]'],
      [`"${password}" : "two ${hidden}" kept`, '[redacted:named-value] kept'],
      [`"${apiKey}"="${hidden}"`, '[redacted:named-value]'],
    ] as const) {
      expect(redactOrchestratorText(value, 4096)).toEqual({ text: expected, redactions: 1, truncated: false });
    }
  });

  it('treats a quoted token count like the unquoted one', () => {
    const count = ['input', 'Tokens'].join('');
    expect(redactOrchestratorText(`${count}: 1234`, 4096).text).toBe('[redacted:token-assignment]');
    expect(redactOrchestratorText(`"${count}": 1234`, 4096).text).toBe('[redacted:named-value]');
  });

  it('redacts secret, client secret and api key names before a colon', () => {
    const names = [
      secret,
      `client_${secret}`,
      apiKey,
      apiKey.replace('_', ''),
      apiKey.replace('_', '-'),
      ['access', 'key'].join('_'),
      ['private', 'key'].join('_'),
      [secret, 'key'].join('_'),
    ];
    for (const name of names) {
      for (const value of [`${name}: ${hidden}`, `"${name}": "${hidden}"`, `'${name}': '${hidden}'`]) {
        expect(redactOrchestratorText(value, 4096).text).toBe('[redacted:named-value]');
      }
    }
  });

  it('redacts basic credentials', () => {
    const scheme = 'Basic';
    for (const [value, expected] of [
      [`Authorization: ${scheme} ${encoded}`, 'Authorization: [redacted:basic-credential]'],
      [`"Authorization": "${scheme} ${encoded}"`, '"Authorization": "[redacted:basic-credential]"'],
      [`Proxy-Authorization=${scheme} ${encoded}`, 'Proxy-Authorization=[redacted:basic-credential]'],
    ] as const) {
      expect(redactOrchestratorText(value, 4096).text).toBe(expected);
    }
    const overlong = `Authorization: ${scheme} ${'A'.repeat(513)}`;
    expect(redactOrchestratorText(overlong, 4096).text).toBe('[redacted:basic-credential]');
  });

  it('leaves ordinary prose with a colon as it is', () => {
    for (const value of [
      'key: value',
      '"key": "value"',
      'the primary key: the run id',
      'monkey: banana',
      'a Basic understanding of the layout',
      'note "quoted": text',
      `an unpaired quote ${secret}': kept`,
    ]) {
      expect(redactOrchestratorText(value, 4096)).toEqual({ text: value, redactions: 0, truncated: false });
    }
  });

  it('an overlong quoted name fails closed', () => {
    const name = `${'a'.repeat(1025)}${token}`;
    const result = redactOrchestratorText(`before "${name}": "${hidden}" after`, 4096);

    expect(result).toEqual({ text: '[redacted:named-value]', redactions: 1, truncated: false });
  });

  /** The text as it stands inside `levels` JSON strings. */
  const nested = (text: string, levels: number): string =>
    levels === 0 ? text : nested(JSON.stringify(text).slice(1, -1), levels - 1);
  const marker = '[redacted:named-value]';

  it('redacts quoted names and values behind any level of escaping', () => {
    const plain = JSON.stringify({ [password]: `two ${hidden}`, kept: 'yes' });
    for (const levels of [0, 1, 2, 3, 4]) {
      const result = redactOrchestratorText(nested(plain, levels), 4096);
      expect(result.text).toBe(nested(`{${marker},"kept":"yes"}`, levels));
    }
    for (const value of [`two "${hidden}" three`, `${hidden} "`, `"${hidden}`, `a\\ ${hidden} \\`]) {
      for (const levels of [0, 1, 2, 3]) {
        const text = nested(JSON.stringify({ [password]: value, kept: 'yes' }), levels);
        expect(redactOrchestratorText(text, 4096).text).toBe(nested(`{${marker},"kept":"yes"}`, levels));
      }
    }
  });

  it('redacts names with blanks and names in brackets', () => {
    for (const [value, expected] of [
      [`"db ${password}": "two ${hidden}" kept`, `${marker} kept`],
      [`x["${password}"] = "two ${hidden}"; kept`, `x${marker}; kept`],
      [`x[ '${token}' ]='${hidden}'`, `x${marker}`],
      [nested(`x["${password}"] = "two ${hidden}"; kept`, 1), `x${marker}; kept`],
      [`'${token}' => '${hidden}'`, marker],
    ] as const) {
      expect(redactOrchestratorText(value, 4096).text).toBe(expected);
    }
  });

  it('redacts key names in camel, kebab, snake and spaced spelling before a colon', () => {
    for (const first of ['api', 'access', 'private', 'signing']) {
      for (const name of [`${first}Key`, `${first}-key`, `${first}_key`, `${first.toUpperCase()}_KEY`]) {
        for (const value of [`${name}: ${hidden}`, `"${name}": "${hidden}"`, nested(`"${name}": "${hidden}"`, 1)]) {
          expect(redactOrchestratorText(value, 4096).text).toBe(marker);
        }
      }
      expect(redactOrchestratorText(`"${first} key": "${hidden}"`, 4096).text).toBe(marker);
    }
  });

  it('redacts a value after a name with only a closing quote', () => {
    const name = ['SERVICE', password.toUpperCase()].join('_');
    expect(redactOrchestratorText(`${name}"=${hidden}`, 4096).text).toBe(marker);
  });

  it('redacts every value of a compact object', () => {
    const text = JSON.stringify({ [`${token}Count`]: 12, [password]: `two ${hidden}`, [secret]: `x ${hidden}` });
    expect(redactOrchestratorText(text, 4096).text).toBe(`{${marker},${marker}}`);
  });

  it('redacts basic credentials behind escapes and after many blanks', () => {
    const field = JSON.stringify({ Authorization: `Basic ${encoded}` });
    for (const levels of [0, 1, 2, 3]) {
      expect(redactOrchestratorText(nested(field, levels), 4096).text).toBe(
        nested('{"Authorization":"[redacted:basic-credential]"}', levels),
      );
    }
    for (const blanks of [9, 40, 64]) {
      const result = redactOrchestratorText(`Authorization:${' '.repeat(blanks)}Basic ${encoded}`, 4096);
      expect(result.text).toBe(`Authorization:${' '.repeat(blanks)}[redacted:basic-credential]`);
    }
  });

  it('leaves case labels as they are and redacts a literal behind one', () => {
    for (const body of [' return x;', ' break;', ' {', '', '\n  return x;']) {
      const code = `case '${token}':${body}`;
      expect(redactOrchestratorText(code, 4096)).toEqual({ text: code, redactions: 0, truncated: false });
    }
    for (const code of [`case '${token}': '${hidden}'`, `case '${token}': ${hidden}`, `'${token}': return`]) {
      expect(redactOrchestratorText(code, 4096).text).toContain(marker);
      expect(redactOrchestratorText(code, 4096).text).not.toContain(hidden);
    }
  });

  it('reads long input in time that grows with its length', () => {
    const units = [
      '":', '\\', '\\":', `"${token}":`, `"${token}":a`, `${token}:\\`, `"${token}":\\"`, `x["${token}"] = `, ' ', "a '", '"a ',
      '`:', '\\`', `\`${token}\`:`, `${token}=\`a `, `${token}=\\\`a `, `${`${token}=\`a\\ `.repeat(200)} `,
      `${token}=${'\\'.repeat(99)}\`a `, '\uE000\\',
      `case '${token}': `, 'Authorization:', `Authorization:${' '.repeat(60)}`, `Authorization\\\\": `, 'Basic ', `"${token}"=a `, ']=', '[ "',
      `${`"${token}":a`.repeat(300)} `, `${`${secret}:\\`.repeat(400)} `,
    ];
    const elapsed = (unit: string, length: number): number => {
      const text = unit.repeat(Math.ceil(length / unit.length));
      const started = performance.now();
      redactOrchestratorText(text, 4096);
      return performance.now() - started;
    };
    for (const unit of units) {
      const short = Math.min(elapsed(unit, 65_536), elapsed(unit, 65_536));
      const long = Math.min(elapsed(unit, 524_288), elapsed(unit, 524_288));
      // Eight times the length: linear work stays near 8, quadratic work near 64.
      expect(long, JSON.stringify(unit.slice(0, 40))).toBeLessThan(Math.max(short, 10) * 30);
    }
  }, 60_000);

  it('treats a backtick like the other quotes for names and values', () => {
    const quotes = ['"', "'", '`'];
    for (const left of quotes) {
      for (const right of quotes) {
        for (const levels of [0, 1, 2, 3]) {
          const slashes = '\\'.repeat(2 ** levels - 1);
          const [open, close] = [`${slashes}${left}`, `${slashes}${right}`];
          for (const name of [password, `db ${password}`, `${apiKey}`]) {
            const text = `see ${open}${name}${open}: ${close}two ${hidden}${close} kept`;
            expect(redactOrchestratorText(text, 4096).text).toBe(`see ${marker} kept`);
          }
          const unended = `see ${open}${password}${open}: ${close}two ${hidden} x`;
          expect(redactOrchestratorText(unended, 4096).text).toBe(`see ${marker}`);
        }
      }
    }
    expect(redactOrchestratorText(`x[\`${token}\`] = \`two ${hidden}\`; kept`, 4096).text).toBe(`x${marker}; kept`);
    expect(redactOrchestratorText(`\`Authorization\`: \`Basic ${encoded}\``, 4096).text).toBe(
      '`Authorization`: `[redacted:basic-credential]`',
    );
  });

  it('redacts a backtick value with blanks after a bare name', () => {
    for (const [name, rule] of [
      [`${password}: `, 'password-assignment'],
      [`SERVICE_${token.toUpperCase()}=`, 'secret-env-assignment'],
      [`${token}: ${password}=`, 'token-assignment'],
      [`${apiKey}: `, 'named-value'],
    ] as const) {
      for (const slashes of ['', '\\', '\\\\\\']) {
        const value = `${slashes}\`two ${hidden}${slashes}\``;
        expect(redactOrchestratorText(`${name}${value} kept`, 4096).text).toBe(`[redacted:${rule}] kept`);
      }
      expect(redactOrchestratorText(`${name}\`two ${hidden}`, 4096).text).toBe(`[redacted:${rule}]`);
      const overlong = `before ${name}\`two ${'x '.repeat(2100)}${hidden}`;
      expect(redactOrchestratorText(overlong, 4096).text).toBe(marker);
    }
  });

  it('keeps Markdown prose around code spans', () => {
    for (const value of [
      'Run `yarn build`: it writes `dist`, then `yarn test` reads it.',
      `Set the \`${token}\` field, see \`docs/a.md\`: the \`key\`: one of \`a b\`.`,
      '`note`: `two words` and `more words`',
    ]) {
      expect(redactOrchestratorText(value, 4096)).toEqual({ text: value, redactions: 0, truncated: false });
    }
    expect(redactOrchestratorText(`Use \`${password}\`: \`a b\`, then \`c d\` and \`e\`.`, 4096).text).toBe(
      `Use ${marker}, then \`c d\` and \`e\`.`,
    );
  });

  it('redacts a backtick value behind any number of backslashes', () => {
    const name = ['SERVICE', token.toUpperCase()].join('_');
    for (const count of [1, 63, 64, 65, 127, 5000]) {
      const quote = `${'\\'.repeat(count)}\``;
      for (const operator of ['=', ': ']) {
        const { text } = redactOrchestratorText(`${name}${operator}${quote}two ${hidden}${quote}`, 65_536);
        expect(text).not.toContain(hidden);
        expect(text).toMatch(/^\[redacted:[a-z-]+\]$/);
      }
    }
  });

  it('counts the word secret before a colon, not a longer word that starts with it', () => {
    const [upper, capital] = [secret.toUpperCase(), `S${secret.slice(1)}`];
    for (const name of [
      secret, `${secret}s`, capital, upper, `${upper}S`, `client_${secret}`, `client${capital}`, `client${capital}s`, `client${capital}Value`,
      `${upper}_KEY`, `${upper}KEY`, `${secret}key`, `${secret}Key`, `x-${secret}`, `${secret}_id`, `${secret}2`,
    ]) {
      expect(redactOrchestratorText(`${name}: ${hidden}`, 4096).text).toBe(marker);
      expect(redactOrchestratorText(`"${name}": "${hidden}"`, 4096).text).toBe(marker);
    }
    for (const name of [`${secret}ary`, `${capital}ary`, `${upper}ARY`, `${secret}ariat`, `${secret}ly`, `press_${secret}ary`]) {
      for (const text of [`${name}: Alice runs the front desk`, `"${name}": "Alice"`]) {
        expect(redactOrchestratorText(text, 4096)).toEqual({ text, redactions: 0, truncated: false });
      }
    }
  });

  it('redacts the additional token prefixes and never echoes them', () => {
    const body = 'A'.repeat(24);
    const long = 'A'.repeat(513);

    for (const [prefix, rule] of [
      [`pk${'-'}`, 'openai-style-key'],
      [`rk${'-'}`, 'openai-style-key'],
      [`xox${'s-'}`, 'slack-token'],
      [`gl${'pat-'}`, 'gitlab-token'],
    ] as const) {
      const token = `${prefix}${body}`;
      const result = redactOrchestratorText(`before ${token} after`, 4096);
      expect(result).toEqual({ text: `before [redacted:${rule}] after`, redactions: 1, truncated: false });
      expect(result.text).not.toContain(token);
      expect(result.text).not.toContain(body);

      const overlong = redactOrchestratorText(`${prefix}${long}`, 4096);
      expect(overlong).toEqual({ text: `[redacted:${rule}]`, redactions: 1, truncated: false });
    }

    const short = `gl${'pat-'}${'A'.repeat(19)}`;
    expect(redactOrchestratorText(short, 4096)).toEqual({ text: short, redactions: 0, truncated: false });
  });

  it('redacts an authorization header of any scheme and keeps the bearer and basic markers', () => {
    const digest = ['Di', 'gest'].join('');
    const tokenScheme = ['To', 'ken'].join('');
    const custom = ['Cus', 'tom'].join('');
    const value = ['opaque', 'value'].join('-');
    const marker = '[redacted:authorization-header]';

    for (const name of ['Authorization', 'Proxy-Authorization']) {
      for (const left of ['', '"', "'", '`']) {
        const header = `${left}${name}${left}`;
        for (const operator of [':', '=']) {
          const bare = `${header}${operator} ${custom} ${value} kept`;
          expect(redactOrchestratorText(bare, 4096)).toEqual({
            text: `${header}${operator} ${marker}`,
            redactions: 1,
            truncated: false,
          });
          for (const quote of ['"', "'", '`']) {
            const quoted = `${header}${operator} ${quote}${tokenScheme} two ${value}${quote}\nkept`;
            expect(redactOrchestratorText(quoted, 4096)).toEqual({
              text: `${header}${operator} ${quote}${marker}${quote}\nkept`,
              redactions: 1,
              truncated: false,
            });
          }
        }
      }
    }
    const escaped = nested(`{"Authorization":"${digest} ${value}"}`, 2);
    expect(redactOrchestratorText(escaped, 4096).text).toBe(nested(`{"Authorization":"${marker}"}`, 2));

    for (const [credential, rule] of [
      [`Bearer ${'a'.repeat(24)}`, 'bearer-token'],
      [`Basic ${encoded}`, 'basic-credential'],
    ] as const) {
      for (const [input, expected] of [
        [`Authorization: ${credential}`, `Authorization: [redacted:${rule}]`],
        [`"Authorization": "${credential}"`, `"Authorization": "[redacted:${rule}]"`],
        [`Proxy-Authorization=${credential}`, `Proxy-Authorization=[redacted:${rule}]`],
      ] as const) {
        expect(redactOrchestratorText(input, 4096)).toEqual({
          text: expected,
          redactions: 1,
          truncated: false,
        });
      }
    }

    const prefixedBearer = `Authorization: ${custom} ${['Bea', 'rer'].join('')} ${'a'.repeat(24)}`;
    expect(redactOrchestratorText(prefixedBearer, 4096)).toEqual({
      text: 'Authorization: [redacted:bearer-token]',
      redactions: 2,
      truncated: false,
    });
  });

  it('redacts the names passwd, pwd, passphrase and pass', () => {
    const names = [
      'passwd',
      'pwd',
      'passphrase',
      'pass',
      'db_pass',
      'db-pass',
      'db.pass',
      'dbPass',
      ['first', 'pass'].join('-'),
    ];
    for (const name of names) {
      for (const operator of ['=', ':']) {
        const input = `${name}${operator} ${hidden}`;
        const result = redactOrchestratorText(input, 4096);
        if ((name === 'pass' || name === 'first-pass') && operator === ':') {
          expect(result).toEqual({ text: input, redactions: 0, truncated: false });
          continue;
        }
        expect(result).toEqual({ text: '[redacted:credential-assignment]', redactions: 1, truncated: false });
        expect(result.text).not.toContain(hidden);
      }
    }
    const overlong = `passwd=${'x'.repeat(4097)}`;
    expect(redactOrchestratorText(overlong, 65_536)).toEqual({
      text: '[redacted:credential-assignment]',
      redactions: 1,
      truncated: false,
    });
  });

  it('leaves prose about a pass with a colon as it is', () => {
    for (const text of [
      'first pass: 3 findings',
      'first-pass: 3 findings',
      'pass: 3 findings',
      'the first-pass: 3 findings',
      'first pass: 3 findings, second pass: 4 findings',
    ]) {
      expect(redactOrchestratorText(text, 4096)).toEqual({ text, redactions: 0, truncated: false });
    }
    expect(redactOrchestratorText(`db_pass: ${hidden}`, 4096)).toEqual({
      text: '[redacted:credential-assignment]',
      redactions: 1,
      truncated: false,
    });
  });

  it('fails closed on an authorization value past its bound', () => {
    const digest = ['Di', 'gest'].join('');
    const marker = '[redacted:authorization-header]';
    const exactValue = `${digest} ${'x'.repeat(4096 - digest.length - 1)}`;
    const overlongValue = `${exactValue}x`;
    expect(redactOrchestratorText(`Authorization: ${exactValue}`, 65_536)).toEqual({
      text: `Authorization: ${marker}`,
      redactions: 1,
      truncated: false,
    });
    for (const value of [
      `Authorization: ${overlongValue}`,
      `"Authorization": "${overlongValue}"`,
    ]) {
      const result = redactOrchestratorText(value, 65_536);
      expect(result).toEqual({ text: marker, redactions: 1, truncated: false });
      expect(result.text).not.toContain(digest);
    }
  });

  it('removes control and invisible characters before any rule runs and keeps tab and line breaks', () => {
    const removed = [
      ...Array.from({ length: 0x20 }, (_, code) => code).filter((code) => code !== 0x09 && code !== 0x0a && code !== 0x0d),
      ...Array.from({ length: 0x21 }, (_, code) => code + 0x7f),
      0x00ad, 0x061c, 0x180e, 0xfeff,
      ...Array.from({ length: 5 }, (_, code) => code + 0x200b),
      ...Array.from({ length: 5 }, (_, code) => code + 0x202a),
      ...Array.from({ length: 5 }, (_, code) => code + 0x2060),
      ...Array.from({ length: 4 }, (_, code) => code + 0x2066),
    ];
    const body = 'A'.repeat(24);
    for (const code of removed) {
      const invisible = String.fromCharCode(code);
      const token = `gl${'pat-'}${body.slice(0, 12)}${invisible}${body.slice(12)}`;
      expect(redactOrchestratorText(`before ${token} after`, 4096), `code ${code}`).toEqual({
        text: 'before [redacted:gitlab-token] after',
        redactions: 1,
        truncated: false,
      });
      const header = `Author${invisible}ization${invisible}: Custom ${hidden}`;
      expect(redactOrchestratorText(header, 4096).text, `code ${code}`).toBe('Authorization: [redacted:authorization-header]');
      const assignment = `db_pa${invisible}ss${invisible}: ${hidden}`;
      expect(redactOrchestratorText(assignment, 4096).text, `code ${code}`).toBe('[redacted:credential-assignment]');
    }
    expect(redactOrchestratorText(`x${String.fromCharCode(0x200b)}y`, 4096)).toEqual({
      text: 'xy',
      redactions: 0,
      truncated: false,
    });
    const breaks = 'a\tb\nc\rd';
    expect(redactOrchestratorText(breaks, 4096)).toEqual({ text: breaks, redactions: 0, truncated: false });
  });

  it('refuses input larger than the one-megabyte scan bound', () => {
    const bound = 1024 * 1024;
    const token = `gl${'pat-'}${'A'.repeat(24)}`;
    const prefix = `${'x'.repeat(bound - token.length - 1)} `;
    const atBound = `${prefix}${token}`;
    const exact = redactOrchestratorText(atBound, bound * 2);
    expect(exact).toEqual({
      text: `${prefix}[redacted:gitlab-token]`,
      redactions: 1,
      truncated: false,
    });
    expect(exact.text).not.toContain(token);

    expect(() => redactOrchestratorText(`${atBound}x`, bound * 2)).not.toThrow();
    const overBound = redactOrchestratorText(`${atBound}x`, bound * 2);
    expect(overBound).toEqual({ text: '', redactions: 0, truncated: true });
    expect(overBound.text).not.toContain(token);
  });

  it('returns the fixed typed refusal for null, missing fields, wrong types and array-like objects without throwing', () => {
    expect(redactOrchestratorText(`db_pass: ${hidden}`, 4096)).toEqual({
      text: '[redacted:credential-assignment]',
      redactions: 1,
      truncated: false,
    });
    const reserved = Object.assign(Object.create(null) as Record<string, unknown>, {
      ['__proto__']: 'value',
      constructor: 'value',
      prototype: 'value',
    });
    for (const value of [
      null,
      undefined,
      {},
      [],
      { length: 4, 0: 'a', 1: 'b', 2: 'c', 3: 'd' },
      reserved,
      { ['__proto__']: 'value' },
      { constructor: 'value', prototype: 'value' },
      7,
      true,
    ]) {
      expect(() => redactOrchestratorText(value, 64)).not.toThrow();
      expect(redactOrchestratorText(value, 64)).toEqual({ text: '', redactions: 0, truncated: true });
    }
  });

  const credentialMarker = '[redacted:credential-assignment]';
  const headerMarker = '[redacted:authorization-header]';
  const bearerMarker = '[redacted:bearer-token]';
  const basicMarker = '[redacted:basic-credential]';

  it('redacts the password names in quotes and behind any level of escaping', () => {
    for (const name of ['passwd', 'pwd', 'passphrase', 'db_pass', 'db-pass', 'db pass', 'dbPass', 'user.passwd']) {
      for (const quote of ['"', "'", '`']) {
        expect(redactOrchestratorText(`${quote}${name}${quote}: ${quote}two ${hidden}${quote} kept`, 4096).text).toBe(
          `${marker} kept`,
        );
      }
      const plain = JSON.stringify({ [name]: `two "${hidden}" three`, kept: 'yes' });
      for (const levels of [0, 1, 2, 3]) {
        const result = redactOrchestratorText(nested(plain, levels), 4096);
        expect(result).toEqual({ text: nested(`{${marker},"kept":"yes"}`, levels), redactions: 1, truncated: false });
      }
      expect(redactOrchestratorText(`x["${name}"] = "two ${hidden}"; kept`, 4096).text).toBe(`x${marker}; kept`);
    }
    expect(redactOrchestratorText(`"pass"="${hidden}"`, 4096).text).toBe(marker);
    for (const text of ['{"pass":3,"kept":"yes"}', '{"first-pass":3}', '{"second pass":3}', '{\\"bypass\\":true}']) {
      expect(redactOrchestratorText(text, 4096)).toEqual({ text, redactions: 0, truncated: false });
    }
  });

  it('keeps a header value that is exactly one bearer or basic marker and replaces any longer one', () => {
    for (const kept of [bearerMarker, basicMarker]) {
      for (const text of [
        `Authorization: ${kept}`,
        `Authorization: ${kept} \t`,
        `"Authorization": "${kept}"`,
        `-H "Authorization: ${kept}"`,
        `-H \\"Authorization: ${kept}\\"`,
      ]) {
        expect(redactOrchestratorText(text, 4096)).toEqual({ text, redactions: 0, truncated: false });
      }
      for (const [text, expected] of [
        [`Authorization: ${kept} ${hidden}`, `Authorization: ${kept}`],
        [`Authorization: ${kept}${hidden}`, `Authorization: ${kept}`],
        [`Authorization: ${kept}" ${hidden}`, `Authorization: ${kept}`],
        [`Authorization: ${kept}\n ${hidden}`, `Authorization: ${kept}`],
        [`"Authorization": "${kept} ${hidden}"`, `"Authorization": "${kept}"`],
        [`Authorization: "${kept}" ${hidden}`, `Authorization: "${kept}`],
      ] as const) {
        expect(redactOrchestratorText(text, 4096)).toEqual({ text: expected, redactions: 1, truncated: false });
      }
    }
    for (const other of ['[redacted:x]', '[redacted:', '[redacted:github-token]', headerMarker]) {
      expect(redactOrchestratorText(`Authorization: ${other} ${hidden}`, 4096).text).toBe(`Authorization: ${headerMarker}`);
    }
  });

  it('finds every rule with a word boundary behind and around an invisible character', () => {
    const word = 'w'.repeat(70);
    const file = `antigravity-${['oauth', token].join('-')}`;
    const mail = `lane-${'tester@example.test'}`;
    const rows: ReadonlyArray<readonly [rule: string, value: string, expected?: string]> = [
      ...samples
        .filter(({ rule }) => !['basic-credential', 'authorization-header', 'basic-auth-url'].includes(rule))
        .map(({ rule, value }) => [rule, value] as const),
      ['basic-credential', `Authorization: ${'Basic'} ${encoded}`, `Authorization: ${basicMarker}`],
      ['authorization-header', `Authorization: Custom ${hidden}`, `Authorization: ${headerMarker}`],
    ].filter(([rule]) =>
      ORCHESTRATOR_REDACTION_RULES.some(({ name, pattern }) => name === rule && pattern.source.includes('\\b')),
    ) as never;
    expect(rows.map(([rule]) => rule).sort()).toEqual(
      ORCHESTRATOR_REDACTION_RULES.filter(({ pattern }) => pattern.source.includes('\\b')).map(({ name }) => name).sort(),
    );
    for (const invisible of ['\u200b', '\u202e', '\u0000', '\u2060\u200d']) {
      for (const [rule, value, replaced = `[redacted:${rule}]`] of rows) {
        const expected = { text: `${word}${replaced}`, redactions: 1, truncated: false };
        expect(redactOrchestratorText(`${word}${invisible}${value}`, 4096), rule).toEqual(expected);
        for (let index = 1; index < value.length; index += 1) {
          const split = `${value.slice(0, index)}${invisible}${value.slice(index)}`;
          expect(redactOrchestratorText(split, 4096).text, `${rule} ${index}`).toBe(replaced);
          expect(redactOrchestratorText(`${word}${invisible}${split}`, 4096), `${rule} ${index}`).toEqual(expected);
        }
      }
      expect(redactOrchestratorText(`${file}${invisible}${word}`, 4096).text).toBe(`[redacted:agy-oauth-file]${word}`);
      expect(redactOrchestratorText(`${mail}${invisible}${word}`, 4096).text).toBe('[redacted:email-address]');
    }
  });

  it('keeps later word boundaries in place after earlier replacements', () => {
    const key = `gh${'p_'}${'A'.repeat(30)}`;
    const mail = `lane-${'tester@example.test'}`;
    const word = 'w'.repeat(70);
    const text = `a\u200bb ${key} c\u200bd SERVICE_${'TOKEN='}${hidden} ${word}\u200b${mail} e\u200bf /home/${'lane'}/x ${word}\u200b${mail}`;
    expect(redactOrchestratorText(text, 4096)).toEqual({
      text: `ab [redacted:github-token] cd [redacted:secret-env-assignment] ${word}[redacted:email-address] ef [redacted:home-path] ${word}[redacted:email-address]`,
      redactions: 5,
      truncated: false,
    });
  });

  it('redacts a credential URL behind an invisible character and a digit', () => {
    const url = `${'https'}${'://user'}:${'pass1234'}@example.test/path`;
    expect(redactOrchestratorText(`1\u200b${url} kept`, 4096).text).toBe('1[redacted:basic-auth-url] kept');
  });

  it('reads a header value on the next line, on folded lines and behind a closing quote', () => {
    for (const lineBreak of ['\n', '\r\n', '\r']) {
      for (const [text, expected] of [
        [`Authorization:${lineBreak}Custom ${hidden}${lineBreak}kept`, `Authorization:${lineBreak}${headerMarker}${lineBreak}kept`],
        [`Authorization: ${lineBreak}\tCustom ${hidden}${lineBreak}kept`, `Authorization: ${lineBreak}\t${headerMarker}${lineBreak}kept`],
        [`Authorization: Custom a${lineBreak} ${hidden}${lineBreak}\t${hidden}${lineBreak}kept`, `Authorization: ${headerMarker}${lineBreak}kept`],
        [`"Authorization":${lineBreak}  "Custom ${hidden}"${lineBreak}}`, `"Authorization":${lineBreak}  "${headerMarker}"${lineBreak}}`],
      ] as const) {
        expect(redactOrchestratorText(text, 4096)).toEqual({ text: expected, redactions: 1, truncated: false });
      }
    }
    for (const name of ['Authorization', '"Authorization"']) {
      for (const rest of [` ${hidden}`, hidden, ` "${hidden}"`, `\n ${hidden}`]) {
        expect(redactOrchestratorText(`${name}: "Custom a"${rest}\nkept`, 4096).text).toBe(`${name}: "${headerMarker}\nkept`);
      }
      expect(redactOrchestratorText(`${name}: "Custom ${hidden}"});\nkept`, 4096).text).toBe(`${name}: "${headerMarker}"});\nkept`);
    }
    expect(redactOrchestratorText(`Authorization: "Custom a", ${hidden}`, 4096).text).toBe(`Authorization: "${headerMarker}`);
    const object = JSON.stringify({ Authorization: `Custom ${hidden}`, kept: 'yes' }, null, 2);
    for (const levels of [0, 1, 2]) {
      expect(redactOrchestratorText(nested(object, levels), 4096).text).toBe(
        nested(object.replace(`Custom ${hidden}`, headerMarker), levels),
      );
    }
    for (const text of ['Authorization:', 'Authorization:\n\nkept', '"Authorization": ""']) {
      expect(redactOrchestratorText(text, 4096)).toEqual({ text, redactions: 0, truncated: false });
    }
  });

  it('counts folded lines and text behind a closing quote towards the header value bound', () => {
    for (const [opening, separator] of [['', '\n '], ['"', '" ']] as const) {
      const head = `Custom${separator}`;
      const value = `${head}${'x'.repeat(4096 - head.length)}`;
      expect(redactOrchestratorText(`before Authorization: ${opening}${value}`, 65_536).text).toBe(
        `before Authorization: ${opening}${headerMarker}`,
      );
      expect(redactOrchestratorText(`before Authorization: ${opening}${value}x`, 65_536).text).toBe(headerMarker);
    }
  });

  it('redacts the whole rest of the line after a passphrase name and a colon', () => {
    const name = ['pass', 'phrase'].join('');
    for (const lineBreak of ['\n', '\r\n']) {
      expect(redactOrchestratorText(`ssh_${name}: two words ${hidden}${lineBreak}kept`, 4096).text).toBe(`${credentialMarker}${lineBreak}kept`);
      expect(redactOrchestratorText(`${name}: "two words" ${hidden}${lineBreak}kept`, 4096).text).toBe(`${credentialMarker}${lineBreak}kept`);
      expect(redactOrchestratorText(`"${name}": two words ${hidden}${lineBreak}kept`, 4096).text).toBe(`${marker}${lineBreak}kept`);
    }
    expect(redactOrchestratorText(`${name}=${hidden} kept`, 4096).text).toBe(`${credentialMarker} kept`);
    expect(redactOrchestratorText(`before ${name}: ${'x '.repeat(2049)}`, 65_536).text).toBe(credentialMarker);
  });

  it('reads a name that ends in pass by its operator and its spelling', () => {
    for (const name of ['dbpass', 'sshpass', 'DBPASS', 'second-pass']) {
      expect(redactOrchestratorText(`${name}=${hidden} kept`, 4096).text).toBe(`${credentialMarker} kept`);
    }
    for (const name of ['DB_PASS', 'DBPass', 'dbPASS', 'smtp-pass', 'smtp.pass']) {
      expect(redactOrchestratorText(`${name}: ${hidden} kept`, 4096).text).toBe(`${credentialMarker} kept`);
    }
    for (const name of ['COMPASS', 'compass', 'bypass', 'BYPASS', 'second-pass', 'Final-Pass', '11th-pass']) {
      const text = `${name}: ${hidden}`;
      expect(redactOrchestratorText(text, 4096)).toEqual({ text, redactions: 0, truncated: false });
    }
  });

  it('fails closed on an overlong password name, bare, quoted or escaped', () => {
    const name = `${'a'.repeat(1025)}passwd`;
    for (const text of [
      `before ${name}=${hidden} after`,
      `before ${name}: ${hidden} after`,
      `before "${name}": "${hidden}" after`,
      `before \\"${name}\\": \\"${hidden}\\" after`,
    ]) {
      expect(redactOrchestratorText(text, 4096)).toEqual({
        text: expect.stringMatching(/^\[redacted:[a-z-]+\]$/) as string,
        redactions: 1,
        truncated: false,
      });
    }
  });

  it('takes a named value to its end when it begins inside a password or header value', () => {
    const value = `"${password}":"two\n${hidden}"`;
    expect(redactOrchestratorText(`pwd: x${value} kept`, 4096).text).toBe(`${credentialMarker} kept`);
    expect(redactOrchestratorText(`Authorization: Custom ${value} kept`, 4096).text).toBe(`Authorization: ${headerMarker} kept`);
    const basic = `${'Basic'} ${encoded}`;
    expect(redactOrchestratorText(`pwd=Authorization: ${basic}\nkept`, 4096).text).toBe(`${credentialMarker}\nkept`);
    expect(redactOrchestratorText(`pwd="Authorization": "${basic}"\nkept`, 4096).text).toBe(`${credentialMarker}"\nkept`);
  });

  it('reads each line and each name a fixed number of times', () => {
    const phrase = ['pass', 'phrase'].join('');
    const pairs = [`Authorization: ${bearerMarker} `, `"${phrase}":a`].map((unit) => {
      const perLine = Math.floor(4000 / unit.length);
      const lines = Math.floor(1_000_000 / (perLine * (unit.length + 1)));
      return { simple: `${unit}\n`.repeat(perLine * lines), costly: `${unit.repeat(perLine)}\n`.repeat(lines) };
    });
    const filler = 'a'.repeat(1000);
    pairs.push({ simple: `${filler}bypass: x `.repeat(1000), costly: `${filler}db_pass: x `.repeat(1000) });
    const elapsed = (text: string): number => {
      const times = [1, 2, 3].map(() => {
        const started = performance.now();
        expect(redactOrchestratorText(text, 8_388_608).truncated).toBe(false);
        return performance.now() - started;
      });
      return Math.min(...times);
    };
    for (const { simple, costly } of pairs) {
      // Both texts have about the same length. Reading a line again for every name on it, or a
      // name again from each of its characters, shows as a multiple.
      expect(elapsed(costly), costly.slice(0, 20)).toBeLessThan(Math.max(elapsed(simple), 5) * 3);
    }
  }, 60_000);

  it('stays linear on many near misses of the new rules', () => {
    const short = 'A'.repeat(19);
    type Expected = { readonly text: string; readonly redactions: number; readonly truncated: boolean };
    const unchanged = (text: string): Expected => ({ text, redactions: 0, truncated: false });
    const overlongHeader = (): Expected => ({
      text: '[redacted:authorization-header]',
      redactions: 1,
      truncated: false,
    });
    // About 4000 characters with a header name and a marker at every start.
    const headerLine = `Authorization: ${bearerMarker} `.repeat(100);
    const quotedHeaders = `"Authorization": "${bearerMarker}", `.repeat(100);
    const passphrase = ['pass', 'phrase'].join('');
    const lines = (text: string): number => text.split('\n').length - 1;
    const keptHeaders = (text: string): Expected => ({
      text: `Authorization: ${bearerMarker}\n`.repeat(lines(text)),
      redactions: lines(text),
      truncated: false,
    });
    const maskedLines = (text: string): Expected => ({
      text: `${marker}\n`.repeat(lines(text)),
      redactions: lines(text),
      truncated: false,
    });
    const cases: ReadonlyArray<{ readonly unit: string; readonly expected: (text: string) => Expected }> = [
      { unit: `pk${'-'}${short} `, expected: unchanged },
      { unit: `rk${'-'}${short} `, expected: unchanged },
      { unit: `xox${'s-'}${'A'.repeat(9)} `, expected: unchanged },
      { unit: `gl${'pat-'}${short} `, expected: unchanged },
      { unit: 'Authorization: ', expected: overlongHeader },
      { unit: 'Proxy-Authorization=', expected: overlongHeader },
      { unit: `Authorization: ${['Di', 'gest'].join('')} short `, expected: overlongHeader },
      { unit: 'pass: 3 findings ', expected: unchanged },
      { unit: 'first-pass: 3 findings ', expected: unchanged },
      { unit: `${headerLine}\n`, expected: keptHeaders },
      { unit: `${quotedHeaders}\n`, expected: unchanged },
      { unit: `"${passphrase}":a`.repeat(200) + '\n', expected: maskedLines },
      { unit: `x\u200b${'sk'}- `, expected: (text) => unchanged(text.replaceAll('\u200b', '')) },
    ];
    const elapsed = (
      unit: string,
      length: number,
      expected: (text: string) => Expected,
    ): number => {
      const text = unit.repeat(Math.ceil(length / unit.length));
      const started = performance.now();
      const result = redactOrchestratorText(text, 1_048_576);
      const measured = performance.now() - started;
      expect(result, JSON.stringify(unit.slice(0, 40))).toEqual(expected(text));
      return measured;
    };
    for (const { unit, expected } of cases) {
      const shortElapsed = Math.min(
        elapsed(unit, 65_536, expected),
        elapsed(unit, 65_536, expected),
      );
      const long = Math.min(
        elapsed(unit, 524_288, expected),
        elapsed(unit, 524_288, expected),
      );
      expect(long, JSON.stringify(unit.slice(0, 40))).toBeLessThan(Math.max(shortElapsed, 10) * 30);
    }
  }, 60_000);

  it('redacts long hex values except a labelled commit id', () => {
    const commit = 'a1b2c3d4'.repeat(5);
    const hex32 = 'a1b2c3d4'.repeat(4);
    const hex31 = `${'a1b2c3d4'.repeat(3)}a1b2c3`;
    const hex41 = `${commit}a`;

    const labels = ['sha', 'oid', 'commit', 'head', 'headRefOid', 'base', 'merge sha', 'mergeSha'];
    for (const label of labels) {
      for (const spelling of [label, label.toUpperCase()]) {
        for (const [prefix, quote] of [
          [`${spelling}: `, ''],
          [`${spelling}=`, ''],
          [`${spelling} `, ''],
          [`"${spelling}": `, '"'],
          [`'${spelling}'=`, "'"],
        ] as const) {
          const text = `before ${prefix}${quote}${commit}${quote} after`;
          expect(redactOrchestratorText(text, 4096), text).toEqual({ text, redactions: 0, truncated: false });
        }
      }
    }

    for (const [value, expected] of [
      [commit, 'before [redacted:long-hex] after'],
      [hex41, 'before [redacted:long-hex] after'],
      [hex32, 'before [redacted:long-hex] after'],
      [`sha=${hex41}`, 'before sha=[redacted:long-hex] after'],
      [`title: ${commit}`, 'before title: [redacted:long-hex] after'],
      [`note ${commit}`, 'before note [redacted:long-hex] after'],
      [`run-${commit}`, 'before run-[redacted:long-hex] after'],
    ] as const) {
      expect(redactOrchestratorText(`before ${value} after`, 4096), value).toEqual({
        text: expected,
        redactions: 1,
        truncated: false,
      });
    }
    expect(redactOrchestratorText(`keep ${hex31} here`, 4096)).toEqual({
      text: `keep ${hex31} here`,
      redactions: 0,
      truncated: false,
    });
  });

  it('hides a hex run that is longer than the exact shape of a known id', () => {
    const hex64 = 'a1b2c3d4'.repeat(8);
    for (const extra of [1, 6, 32]) {
      const long = `run-${hex64}${'a'.repeat(extra)}`;
      expect(redactOrchestratorText(`before ${long} after`, 4096), `extra ${extra}`).toEqual({
        text: 'before run-[redacted:long-hex] after',
        redactions: 1,
        truncated: false,
      });
    }
    const longPlain = 'a1b2c3d4'.repeat(20);
    expect(redactOrchestratorText(`before ${longPlain} after`, 4096)).toEqual({
      text: 'before [redacted:long-hex] after',
      redactions: 1,
      truncated: false,
    });
  });

  it('keeps an id of the exact shape and hides it one character shorter or longer', () => {
    const hex64 = 'a1b2c3d4'.repeat(8);
    const exactHex = `run-${hex64}`;
    expect(redactOrchestratorText(`before ${exactHex} after`, 4096)).toEqual({
      text: `before ${exactHex} after`,
      redactions: 0,
      truncated: false,
    });
    expect(redactOrchestratorText(`before z${exactHex} after`, 4096).text).toBe(
      'before zrun-[redacted:long-hex] after',
    );
    expect(redactOrchestratorText(`before ${exactHex}z after`, 4096).text).toBe(
      'before run-[redacted:long-hex]z after',
    );

    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    const id26 = alphabet.slice(0, 26);
    const blob = (id: string): string => `lead${'Ab1Cd2'.repeat(4)}/${id}/tail${'Ef3Gh4'.repeat(4)}`;
    const marker = '[redacted:long-opaque-blob]';
    for (const prefix of ['run-', 'attempt-', 'pass-']) {
      const exact = `${prefix}${id26}`;
      expect(redactOrchestratorText(blob(exact), 4096), exact).toEqual({
        text: `${marker}${exact}${marker}`,
        redactions: 1,
        truncated: false,
      });
      for (const wrong of [`${id26.slice(0, 25)}`, `${id26}${alphabet.at(26) ?? 'V'}`]) {
        expect(redactOrchestratorText(blob(`${prefix}${wrong}`), 4096), `${prefix}${wrong}`).toEqual({
          text: marker,
          redactions: 1,
          truncated: false,
        });
      }
    }
  });

  it('redacts a long opaque run but keeps the known ids inside it', () => {
    const id26 = '0123456789ABCDEFGHJKMNPQRS';
    const blob = (id: string): string => `lead${'Ab1Cd2'.repeat(4)}/${id}/tail${'Ef3Gh4'.repeat(4)}`;
    const marker = '[redacted:long-opaque-blob]';
    const ids = [`run-${id26}`, `attempt-${id26}`, `pass-${id26}`, 'wo-orchestrator-redaction-2026'];
    const text = ids.map(blob).join(' ');
    const result = redactOrchestratorText(text, 8192);
    expect(result).toEqual({
      text: ids.map((id) => `${marker}${id}${marker}`).join(' '),
      redactions: ids.length,
      truncated: false,
    });
    for (const id of ids) {
      expect(result.text).toContain(id);
    }

    const longWo = `wo-${'segment-'.repeat(8)}2026`;
    expect(longWo.length).toBeGreaterThan(64);
    expect(redactOrchestratorText(blob(longWo), 4096)).toEqual({
      text: `${marker}${longWo}${marker}`,
      redactions: 1,
      truncated: false,
    });

    for (const suffix of ['', '=', '==']) {
      const opaque = `${['mixed', 'Case1'].join('')}${'MixedCase9'.repeat(4)}${suffix}`;
      expect(redactOrchestratorText(`before ${opaque} after`, 8192), suffix).toEqual({
        text: `before ${marker} after`,
        redactions: 1,
        truncated: false,
      });
    }
  });

  it('keeps a known id that a hyphen delimits inside an opaque run', () => {
    const id26 = '0123456789ABCDEFGHJKMNPQRS';
    const marker = '[redacted:long-opaque-blob]';
    const head = 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7-';
    const tail = '-Op8Qr9St0Uv1Wx2Yz3';

    for (const id of [`run-${id26}`, `attempt-${id26}`, `pass-${id26}`, 'wo-fleet-v2-lane-c-cb10-n26a']) {
      const run = `${head}${id}${tail}`;
      const result = redactOrchestratorText(`before ${run} after`, 4096);

      expect(result, id).toEqual({
        text: `before ${marker}${id}${marker} after`,
        redactions: 1,
        truncated: false,
      });
      expect(result.text, id).toContain(id);
      expect(result.text, id).not.toContain('Ab1Cd2Ef3');
      expect(result.text, id).not.toContain('Op8Qr9St0');
    }
  });

  it('hides an opaque run from 40 characters on when a piece of 20 mixes cases and digits', () => {
    const marker = '[redacted:long-opaque-blob]';
    const mixed = 'Gh1Jk2Lm3Np4'.repeat(4);
    const words = 'plain-words-with-no-other-case';
    const strange = `run-${'I'.repeat(26)}`;
    for (const hidden of [mixed.slice(0, 40), `${words}/${mixed.slice(0, 20)}`, `${mixed.slice(0, 20)}/${strange}`]) {
      expect(redactOrchestratorText(`before ${hidden} after`, 4096), hidden).toEqual({
        text: `before ${marker} after`,
        redactions: 1,
        truncated: false,
      });
    }
    for (const kept of [
      mixed.slice(0, 39),
      `${words}/${mixed.slice(0, 19)}`,
      mixed.toLowerCase(),
      mixed.toUpperCase(),
      mixed.replace(/[0-9]/g, 'x'),
      `commit ${'A1b2C3d4'.repeat(5)}`,
    ]) {
      expect(redactOrchestratorText(kept, 4096), kept).toEqual({ text: kept, redactions: 0, truncated: false });
    }
  });

  it('hides a forty-character opaque run when a slash splits it into shorter mixed pieces', () => {
    const marker = '[redacted:long-opaque-blob]';
    const mixed = 'Gh1Jk2Lm3Np4'.repeat(4);
    const words = 'plain-words-with-no-other-case';
    const head = 'Gh1Jk2Lm3Np4X';
    const tail = 'Gh1Jk2Lm3Np4';
    const shortTail = 'Gh1Jk2Lm3Np';
    const split = `${head}/${head}/${tail}`;
    const doubled = `${head}/${head}//${tail}`;
    const short = `${head}/${head}/${shortTail}`;
    expect(split).toHaveLength(40);
    expect(doubled).toHaveLength(41);
    expect(short).toHaveLength(39);
    for (const hidden of [split, doubled]) {
      const result = redactOrchestratorText(`before ${hidden} after`, 4096);
      expect(result, hidden).toEqual({
        text: `before ${marker} after`,
        redactions: 1,
        truncated: false,
      });
      expect(redactOrchestratorText(result.text, 4096), hidden).toEqual({
        text: result.text,
        redactions: 0,
        truncated: false,
      });
    }
    for (const kept of [short, `${words}/${mixed.slice(0, 19)}`]) {
      expect(redactOrchestratorText(kept, 4096), kept).toEqual({ text: kept, redactions: 0, truncated: false });
    }
  });

  it('hides a labelled non-hexadecimal opaque run once and leaves that text unchanged when applied again', () => {
    const marker = '[redacted:long-opaque-blob]';
    const commit = 'A1b2C3d4'.repeat(5);
    const opaque = 'Gh1Jk2Lm3Np4'.repeat(4);
    const expected = `commit ${commit} head ${marker}`;
    const result = redactOrchestratorText(`commit ${commit} head ${opaque}`, 4096);
    expect(result).toEqual({ text: expected, redactions: 1, truncated: false });
    expect(result.text).not.toContain(opaque);
    expect(redactOrchestratorText(result.text, 4096)).toEqual({ text: expected, redactions: 0, truncated: false });
  });

  it('ends a joined known id at a whole word', () => {
    const marker = '[redacted:long-opaque-blob]';
    const tail = '-Op8Qr9St0Uv1Wx2Yz3Ab4Cd5';
    for (const [run, expected] of [
      [`wo-first-second-thirdXy${tail}`, `wo-first-second${marker}`],
      [`wo-firstXy-second-third${tail}`, marker],
      [`zwo-first-second-third${tail}`, marker],
    ] as const) {
      expect(redactOrchestratorText(`before ${run} after`, 4096), run).toEqual({
        text: `before ${expected} after`,
        redactions: 1,
        truncated: false,
      });
    }
  });

  it('hides a long hexadecimal run of letters only or digits only, in either case and at both ends of the text', () => {
    const marker = '[redacted:long-hex]';
    const letters = 'abcdef'.repeat(8);
    for (const run of [letters, letters.toUpperCase(), 'd'.repeat(32), '7'.repeat(32), 'f'.repeat(40)]) {
      for (const [before, after] of [['', ''], ['', ' after'], ['before ', ''], ['before ', ' after']] as const) {
        expect(redactOrchestratorText(`${before}${run}${after}`, 4096), `${before}${run}${after}`).toEqual({
          text: `${before}${marker}${after}`,
          redactions: 1,
          truncated: false,
        });
      }
    }
    for (const kept of ['d'.repeat(31), `sha: ${'d'.repeat(40)}`, `run-${'d'.repeat(64)}`]) {
      expect(redactOrchestratorText(kept, 4096), kept).toEqual({ text: kept, redactions: 0, truncated: false });
    }
  });

  it('hides the payload of a known hexadecimal id beside a letter of any script', () => {
    const hex64 = 'a1b2c3d4'.repeat(8);
    for (const letter of ['z', '7', '\u00e9', '\u{1d4d0}']) {
      expect(redactOrchestratorText(`${letter}run-${hex64}`, 4096).text, letter).toBe(
        `${letter}run-[redacted:long-hex]`,
      );
      expect(redactOrchestratorText(`run-${hex64}${letter === '7' ? 'z' : letter}`, 4096).text, letter).toBe(
        `run-[redacted:long-hex]${letter === '7' ? 'z' : letter}`,
      );
    }
    for (const kept of [`-run-${hex64}-`, `(run-${hex64})`]) {
      expect(redactOrchestratorText(kept, 4096), kept).toEqual({ text: kept, redactions: 0, truncated: false });
    }
  });

  it('decides each of several long runs on its own and changes nothing when applied again', () => {
    const commit = 'a1b2c3d4'.repeat(5);
    const runId = `run-${'0123456789ABCDEFGHJKMNPQRS'}`;
    const opaque = 'Gh1Jk2Lm3'.repeat(5);
    const text = `sha ${commit} ${commit} base=${commit}, ${opaque}-${runId}-${opaque} run-${'d'.repeat(64)} ${'e'.repeat(41)}`;
    const expected = {
      text: `sha ${commit} [redacted:long-hex] base=${commit}, [redacted:long-opaque-blob]${runId}[redacted:long-opaque-blob] run-${'d'.repeat(64)} [redacted:long-hex]`,
      redactions: 3,
      truncated: false,
    };
    expect(redactOrchestratorText(text, 4096)).toEqual(expected);
    expect(redactOrchestratorText(expected.text, 4096)).toEqual({ ...expected, redactions: 0 });
  });

  it('decides one run that fills the whole scan bound', () => {
    const size = 1024 * 1024;
    const fill = (unit: string): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
    for (const [unit, expected] of [
      ['d', '[redacted:long-hex]'],
      ['Ab1Cd2Ef3Gh4', '[redacted:long-opaque-blob]'],
    ] as const) {
      expect(redactOrchestratorText(fill(unit), size), unit).toEqual({
        text: expected,
        redactions: 1,
        truncated: false,
      });
    }
    const joined = `wo${fill('-lane')}`.slice(0, size);
    const result = redactOrchestratorText(joined, size);
    expect(result.redactions).toBe(0);
    expect(result.text === joined).toBe(true);
  }, 60_000);

  it('leaves repository paths, branch names and dated ids as they are', () => {
    for (const text of [
      'packages/work-execution/src/Orchestrator/__tests__/run_2026_redaction',
      'feature/orchestrator-redaction-rules/test-coverage-2026',
      'train/batch-main-1798409604-1932479',
      '2026-12-27-103045Z',
    ]) {
      expect(redactOrchestratorText(text, 4096), text).toEqual({ text, redactions: 0, truncated: false });
    }
  });

  it('reads a label only within the look-back bound', () => {
    const commit = 'a1b2c3d4'.repeat(5);
    // The label starts exactly 64 characters before the hex run, then 65.
    const within = `sha${' '.repeat(60)}=${commit}`;
    const beyond = `sha${' '.repeat(61)}=${commit}`;
    expect(redactOrchestratorText(within, 4096), 'within').toEqual({ text: within, redactions: 0, truncated: false });
    expect(redactOrchestratorText(beyond, 4096), 'beyond').toEqual({
      text: `${beyond.slice(0, -commit.length)}[redacted:long-hex]`,
      redactions: 1,
      truncated: false,
    });
    // Text before the label does not move the bound: the label word itself begins 64 or 65 characters before the run.
    for (const label of [`sha${' '.repeat(60)}=`, `sha"${' '.repeat(59)}=`, `headRefOid${' '.repeat(53)}=`]) {
      expect(label).toHaveLength(64);
      for (const before of ['note ', 'a, ', '\n', '"']) {
        const kept = `${before}${label}${commit}`;
        expect(redactOrchestratorText(kept, 4096), kept).toEqual({ text: kept, redactions: 0, truncated: false });
        const far = `${before}${label.slice(0, -1)} =${commit}`;
        expect(redactOrchestratorText(far, 4096), far).toEqual({
          text: `${far.slice(0, -commit.length)}[redacted:long-hex]`,
          redactions: 1,
          truncated: false,
        });
      }
    }
    const embedded = `Xsha${' '.repeat(60)}=${commit}`;
    expect(redactOrchestratorText(embedded, 4096), 'embedded').toEqual({
      text: `${embedded.slice(0, -commit.length)}[redacted:long-hex]`,
      redactions: 1,
      truncated: false,
    });
  });

  it('stays linear for many hex runs separated by spaces', () => {
    const unit = `${'a1b2c3d4'.repeat(4)} `;
    const expected = (text: string) => {
      const count = text.length / unit.length;
      return { text: '[redacted:long-hex] '.repeat(count), redactions: count, truncated: false };
    };
    const elapsed = (length: number): number => {
      const text = unit.repeat(Math.ceil(length / unit.length));
      const started = performance.now();
      expect(redactOrchestratorText(text, 1_048_576)).toEqual(expected(text));
      return performance.now() - started;
    };
    const short = Math.min(elapsed(65_536), elapsed(65_536));
    const long = Math.min(elapsed(524_288), elapsed(524_288));
    // Eight times the length: linear work stays near 8, quadratic work near 64.
    expect(long).toBeLessThan(Math.max(short, 10) * 30);
  }, 60_000);

  const queryMarker = '[redacted:url-query-credential]';
  const querySecret = ['opaque', 'value', '4821'].join('-');

  it('redacts signatures and codes in the query of a URL and keeps the rest of it', () => {
    for (const name of ['sig', 'signature', 'code', 'auth', 'credential', 'X-Amz-Signature', 'aws_sig', 'x-CREDENTIAL']) {
      const url = `https://example.test/path?${name}=${querySecret}&keep=yes`;
      expect(redactOrchestratorText(url, 4096)).toEqual({
        text: `https://example.test/path?${name}=${queryMarker}&keep=yes`,
        redactions: 1,
        truncated: false,
      });
    }

    const combined = `see https://example.test/p?sig=${querySecret}&CODE=${querySecret}#end kept`;
    expect(redactOrchestratorText(combined, 4096)).toEqual({
      text: `see https://example.test/p?sig=${queryMarker}&CODE=${queryMarker}#end kept`,
      redactions: 2,
      truncated: false,
    });

    for (const [tail, expected] of [
      ['&keep=1', `https://example.test/p?sig=${queryMarker}&keep=1`],
      ['#frag', `https://example.test/p?sig=${queryMarker}#frag`],
      ['" kept', `https://example.test/p?sig=${queryMarker}" kept`],
      ["' kept", `https://example.test/p?sig=${queryMarker}' kept`],
      ['< kept', `https://example.test/p?sig=${queryMarker}< kept`],
      ['> kept', `https://example.test/p?sig=${queryMarker}> kept`],
      [' kept', `https://example.test/p?sig=${queryMarker} kept`],
    ] as const) {
      expect(redactOrchestratorText(`https://example.test/p?sig=${querySecret}${tail}`, 4096).text).toBe(expected);
    }

    const already = `https://example.test/p?sig=${queryMarker}&keep=1`;
    expect(redactOrchestratorText(already, 4096)).toEqual({ text: already, redactions: 0, truncated: false });
  });

  it('redacts a query credential of a URL whose query value holds another URL', () => {
    for (const [url, expected, redactions] of [
      [
        `https://e.test/p?redirect=https://inner.test&sig=${querySecret}`,
        `https://e.test/p?redirect=https://inner.test&sig=${queryMarker}`,
        1,
      ],
      [
        `https://example.test/?redirect=https://elsewhere.test/path&sig=${querySecret}`,
        `https://example.test/?redirect=https://elsewhere.test/path&sig=${queryMarker}`,
        1,
      ],
      [
        `https://e.test/p?redirect=https://inner.test?sig=${querySecret}`,
        `https://e.test/p?redirect=https://inner.test?sig=${queryMarker}`,
        1,
      ],
      [
        `before https://e.test/p?sig=${querySecret}&redirect=https://inner.test&code=${querySecret} after`,
        `before https://e.test/p?sig=${queryMarker}&redirect=https://inner.test&code=${queryMarker} after`,
        2,
      ],
    ] as const) {
      expect(redactOrchestratorText(url, 4096)).toEqual({
        text: expected,
        redactions,
        truncated: false,
      });
    }
  });

  it('redacts a query credential of an outer URL whatever stands before a later URL marker', () => {
    for (const [before, name] of [
      ['https://e.test/p?a=1://x?', 'sig'],
      ['https://e.test/p?a=1&t=12://3?x=1&', 'sig'],
      ['https://e.test/p?next=x://?a=1&', 'sig'],
      ['https://e.test/p?next=://h/p?a=1&', 'code'],
    ] as const) {
      expect(redactOrchestratorText(`${before}${name}=${querySecret}`, 4096)).toEqual({
        text: `${before}${name}=${queryMarker}`,
        redactions: 1,
        truncated: false,
      });
    }
  });

  it('never shows a query credential for any outer URL, inner value and position', () => {
    const longScheme = 'part.'.repeat(14);
    const outers = ['https://e.test/p', 'https://e.test', '1https://e.test/p', `${longScheme}://e.test/p`];
    const inners = [
      'https://inner.test/p',
      '://inner.test/p',
      '12://inner.test/p',
      'x://',
      '://',
      `${longScheme}://inner.test/p`,
      'https://inner.test/p?next=https://deep.test/p',
      'https://inner.test/p?next=12://deep.test/p',
    ];
    const named = `sig=${querySecret}`;
    for (const outer of outers) {
      for (const inner of inners) {
        for (const url of [
          `${outer}?${named}&next=${inner}`,
          `${outer}?next=${inner}&${named}`,
          `${outer}?next=${inner}?${named}`,
          `${outer}?next=${inner}?a=1&${named}`,
          `${outer}?next=${inner}&${named}&last=1`,
        ]) {
          const result = redactOrchestratorText(`before ${url} after`, 65_536);
          expect(result.text, url).not.toContain(querySecret);
          expect(result.text, url).toBe(`before ${url.replace(querySecret, queryMarker)} after`);
        }
      }
    }
  });

  it('keeps a long credential-free URL and the text around it', () => {
    const path = 'segment/'.repeat(18);
    const url = `https://example.test/${path}?keep=1`;
    const text = `before ${url} after`;
    expect(url.length).toBeGreaterThan(128);
    expect(redactOrchestratorText(text, 4096)).toEqual({ text, redactions: 0, truncated: false });

    const password = ['pass', '1234'].join('');
    const withCredentials = `${'https'}${'://'}${'user'}${':'}${password}${'@'}example.test/${path}`;
    expect(redactOrchestratorText(withCredentials, 4096)).toEqual({
      text: '[redacted:basic-auth-url]',
      redactions: 1,
      truncated: false,
    });
  });

  it('hides a URL password that holds a slash, a question mark or a hash', () => {
    const word = ['pass', 'word'].join('');
    for (const extra of ['/', '?', '#', '/word?more#end']) {
      const password = `${word}${extra}`;
      const url = `${'https'}${'://'}${'user'}${':'}${password}${'@'}example.test/path`;
      const result = redactOrchestratorText(`before ${url} after`, 4096);

      expect(result).toEqual({
        text: 'before [redacted:basic-auth-url] after',
        redactions: 1,
        truncated: false,
      });
      expect(result.text).not.toContain(password);
    }
  });

  it('redacts a query credential of a URL whose scheme is past its bound and keeps the rest of it', () => {
    const exact = `${'part.'.repeat(12)}part`;
    const overlong = `${exact}s`;
    expect(exact).toHaveLength(64);
    for (const scheme of [exact, overlong, 'part.'.repeat(40)]) {
      const url = `${scheme}://example.test/p?keep=1&sig=${querySecret}&more=2#end`;
      expect(redactOrchestratorText(`before ${url} after`, 4096)).toEqual({
        text: `before ${scheme}://example.test/p?keep=1&sig=${queryMarker}&more=2#end after`,
        redactions: 1,
        truncated: false,
      });
    }
  });

  it('leaves a query name as it is when no letter stands before the URL marker', () => {
    for (const before of ['', '123', '1.2+3-4']) {
      const text = `${before}://example.test/p?sig=${querySecret}&keep=1`;
      expect(redactOrchestratorText(text, 4096)).toEqual({ text, redactions: 0, truncated: false });
    }
  });

  it('leaves a query name outside a URL query as it is', () => {
    for (const text of [
      `?sig=${querySecret}`,
      `&X-Amz-Signature=${querySecret} keep`,
      `code=${querySecret}`,
      `https://example.test/page&code=${querySecret}`,
      `https://example.test/page?a=1#frag&sig=${querySecret}`,
      `https://example.test/page?a=1#sig=${querySecret}`,
      `note sig=${querySecret} here`,
    ]) {
      expect(redactOrchestratorText(text, 4096)).toEqual({ text, redactions: 0, truncated: false });
    }
  });

  it('fails closed on a query value past its bound', () => {
    const overlong = 'x'.repeat(4097);
    const result = redactOrchestratorText(`before https://example.test/p?sig=${overlong}&keep=1 after`, 65_536);

    expect(result).toEqual({ text: queryMarker, redactions: 1, truncated: false });
    expect(result.text).not.toContain(overlong);

    const exact = 'x'.repeat(4096);
    expect(redactOrchestratorText(`https://example.test/p?sig=${exact}&keep=1`, 65_536)).toEqual({
      text: `https://example.test/p?sig=${queryMarker}&keep=1`,
      redactions: 1,
      truncated: false,
    });

    // The slashes keep the name out of the assignment rules, which have a bound of their own.
    const exactName = `${'x/'.repeat(510)}-sig`;
    expect(exactName).toHaveLength(1024);
    expect(redactOrchestratorText(`https://example.test/p?${exactName}=short&keep=1`, 65_536)).toEqual({
      text: `https://example.test/p?${exactName}=${queryMarker}&keep=1`,
      redactions: 1,
      truncated: false,
    });
    const longName = `x${exactName}`;
    expect(redactOrchestratorText(`https://example.test/p?${longName}=short`, 65_536)).toEqual({
      text: queryMarker,
      redactions: 1,
      truncated: false,
    });
  });

  it('stays linear for many URL markers in one run', () => {
    const cases: ReadonlyArray<{
      readonly unit: string;
      readonly prefix: string;
      readonly expectedUnit: string;
      readonly count: number;
    }> = [
      { unit: 'https://example.test/path/', prefix: '', expectedUnit: 'https://example.test/path/', count: 0 },
      { unit: '?sig=abc&', prefix: 'https://example.test/p', expectedUnit: `?sig=${queryMarker}&`, count: 1 },
      {
        unit: 'https://example.test/p?sig=abc&',
        prefix: '',
        expectedUnit: `https://example.test/p?sig=${queryMarker}&`,
        count: 1,
      },
      {
        unit: `${'part.'.repeat(13)}://example.test/p?sig=abc&`,
        prefix: '',
        expectedUnit: `${'part.'.repeat(13)}://example.test/p?sig=${queryMarker}&`,
        count: 1,
      },
    ];
    const elapsed = (
      { unit, prefix, expectedUnit, count }: (typeof cases)[number],
      length: number,
    ): number => {
      const repeats = Math.ceil(length / unit.length);
      const text = `${prefix}${unit.repeat(repeats)}`;
      const started = performance.now();
      const result = redactOrchestratorText(text, 4_194_304);
      const measured = performance.now() - started;
      expect(result, JSON.stringify(unit.slice(0, 40))).toEqual({
        text: `${prefix}${expectedUnit.repeat(repeats)}`,
        redactions: count * repeats,
        truncated: false,
      });
      return measured;
    };
    for (const item of cases) {
      const short = Math.min(elapsed(item, 65_536), elapsed(item, 65_536));
      const long = Math.min(elapsed(item, 524_288), elapsed(item, 524_288));
      expect(long, JSON.stringify(item.unit.slice(0, 40))).toBeLessThan(Math.max(short, 10) * 30);
    }
  }, 60_000);
});
