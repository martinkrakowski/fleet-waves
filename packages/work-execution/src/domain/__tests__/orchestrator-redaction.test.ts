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
            const quoted = `${header}${operator} ${quote}${tokenScheme} two ${value}${quote} kept`;
            expect(redactOrchestratorText(quoted, 4096)).toEqual({
              text: `${header}${operator} ${quote}${marker}${quote} kept`,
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
      0x00ad, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2060, 0xfeff,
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

  it('stays linear on many near misses of the new rules', () => {
    const short = 'A'.repeat(19);
    type Expected = { readonly text: string; readonly redactions: number; readonly truncated: boolean };
    const unchanged = (text: string): Expected => ({ text, redactions: 0, truncated: false });
    const overlongHeader = (): Expected => ({
      text: '[redacted:authorization-header]',
      redactions: 1,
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
});
