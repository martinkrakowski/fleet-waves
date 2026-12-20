import { describe, expect, it } from 'vitest';

import {
  ORCHESTRATOR_REDACTION_RULES,
  redactOrchestratorText,
} from '../orchestrator-redaction.js';

const samples: ReadonlyArray<{
  readonly rule: string;
  readonly value: string;
  readonly marker?: string;
}> = [
  {
    rule: 'bearer-token',
    value: `Bearer ${'a'.repeat(24)}`,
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
    value: `Author${'ization: Bearer '}${'A'.repeat(24)}`,
  },
  {
    rule: 'gitlab-token',
    value: `gl${'pat-'}${'A'.repeat(24)}`,
  },
  {
    rule: 'credential-assignment',
    value: ['client_', 'credential', '=', 'opaque-value'].join(''),
    marker: 'client_credential=[redacted]',
  },
  {
    rule: 'long-hex',
    value: 'a'.repeat(32),
  },
  {
    rule: 'long-opaque-blob',
    value: `run-${'A1'.repeat(13)}wo-fleet-v2-parser-testC3${'d'.repeat(22)}`,
  },
];

describe('orchestrator redaction', () => {
  it('redacts every credential-shaped value and never echoes it', () => {
    expect([...new Set(samples.map((sample) => sample.rule))].sort()).toEqual(
      ORCHESTRATOR_REDACTION_RULES.map((rule) => rule.name).sort(),
    );

    for (const sample of samples) {
      const result = redactOrchestratorText(sample.value, 4096);

      expect(result.text).not.toContain(sample.value);
      expect(result.text).toContain(sample.marker ?? `[redacted:${sample.rule}]`);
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

  it('redacts a ghp_ token whose body contains an underscore with no surviving tail', () => {
    const prefix = ['gh', 'p_'].join('');
    const body = `${'A'.repeat(16)}_extra`;
    const token = `${prefix}${body}`;
    const result = redactOrchestratorText(`x ${token} y`, 4096);

    expect(result.text).not.toContain(prefix);
    expect(result.text).not.toContain('A');
    expect(result.text).not.toContain('_extra');
    expect(result.text).toBe('x [redacted:github-token] y');
    expect(result.redactions).toBe(1);
    expect(result.truncated).toBe(false);

    // A shorter body (16 exact) without underscore still redacts.
    const short = `${prefix}${'B'.repeat(16)}`;
    const shortResult = redactOrchestratorText(`x ${short} y`, 4096);
    expect(shortResult.text).toBe('x [redacted:github-token] y');
    expect(shortResult.redactions).toBe(1);
  });

  it('redacts space-separated assignment names containing a credential word', () => {
    const secret = ['opaque', 'value'].join('-');
    for (const [name, operator, value] of [
      [['my', 'secret'].join(' '), '=', secret],
      [['api', 'key'].join(' '), '=', secret],
      [['private', 'key'].join(' '), ': ', secret],
    ] as const) {
      const text = `${name}${operator}${value}`;
      const result = redactOrchestratorText(text, 4096);

      expect(result.text, `${name}${operator}`).not.toContain(value);
      expect(result.redactions, `${name}${operator}`).toBeGreaterThan(0);
    }

    // Quoted JSON key with space.
    const jsonResult = redactOrchestratorText(
      `{"${['api', 'key'].join(' ')}": "${secret}", "next": 1}`,
      4096,
    );
    expect(jsonResult.text).not.toContain(secret);
    expect(jsonResult.text).toContain('[redacted]');
    expect(jsonResult.redactions).toBeGreaterThan(0);

    // Non-secret assignments with spaces are left alone.
    for (const nonSecret of ['status=ok', 'note=hello']) {
      const nsResult = redactOrchestratorText(nonSecret, 4096);
      expect(nsResult.text).toBe(nonSecret);
      expect(nsResult.redactions).toBe(0);
    }

    // Sentence preceding an assignment: only space-joined words up to the
    // structural delimiter are part of the name; non-credential words stay.
    const sentence = redactOrchestratorText('this is a note value=ok', 4096);
    expect(sentence.text).toBe('this is a note value=ok');
    expect(sentence.redactions).toBe(0);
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
    for (const cap of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(redactOrchestratorText('value', cap)).toEqual({
        text: '',
        redactions: 0,
        truncated: true,
      });
    }
  });

  it('refuses input larger than the one-megabyte scan bound', () => {
    expect(redactOrchestratorText('x'.repeat(1024 * 1024 + 1), 4096)).toEqual({
      text: '',
      redactions: 0,
      truncated: true,
    });
  });

  it('refuses text that is not a string without throwing', () => {
    for (const value of [null, undefined, 7, {}, []]) {
      expect(redactOrchestratorText(value as never, 64)).toEqual({
        text: '',
        redactions: 0,
        truncated: true,
      });
    }
  });

  it('redacts the additional key, token and header shapes and never echoes them', () => {
    const material = 'A'.repeat(24);
    const samples = [
      { rule: 'openai-style-key', value: `pk${'-'}${material}` },
      { rule: 'openai-style-key', value: `rk${'-'}${material}` },
      { rule: 'gitlab-token', value: `gl${'pat-'}${material}` },
      { rule: 'slack-token', value: `xox${'s-'}${material}` },
      { rule: 'authorization-header', value: `Author${'ization: Bearer '}${material}` },
      { rule: 'authorization-header', value: `Proxy-Author${'ization='}${material}` },
      {
        rule: 'private-key-block',
        value: `-----BEGIN ${'RSA '}PRIVATE KEY-----\n${'x'.repeat(32)}`,
      },
    ];

    for (const sample of samples) {
      const result = redactOrchestratorText(sample.value, 4096);

      expect(result.text).not.toContain(sample.value);
      expect(result.text).not.toContain(material);
      expect(result.text).toContain(`[redacted:${sample.rule}]`);
      expect(result.redactions).toBe(1);
      expect(result.truncated).toBe(false);
    }
  });

  it('redacts a generic assignment whose name contains a credential word', () => {
    // `secret`, `token` and `password` names were already redacted by the merged assignment rules, whose marker stays.
    for (const name of [['client', 'secret'].join('_'), ['client', 'token'].join('_'), ['client', 'password'].join('_')]) {
      const result = redactOrchestratorText(`${name}=opaque-value`, 4096);
      expect(result.text).not.toContain('opaque-value');
      expect(result.redactions).toBeGreaterThan(0);
    }

    // With `=` the names the merged rules do not know; with `:` (which they never matched) every name.
    for (const name of [['client', 'passwd'].join('_'), ['client', 'credential'].join('_'), ['client', 'auth'].join('_')]) {
      const result = redactOrchestratorText(`${name}=opaque-value`, 4096);

      expect(result.text).toBe(`${name}=[redacted]`);
      expect(result.redactions).toBe(1);
      expect(result.truncated).toBe(false);
    }
    const colonNames = [
      ['client', 'secret'].join('_'),
      ['client', 'token'].join('_'),
      ['client', 'passwd'].join('_'),
      ['client', 'api', 'key'].join('_'),
      ['client', 'private', 'key'].join('_'),
      ['client', 'credential'].join('_'),
      ['client', 'auth'].join('_'),
    ];
    for (const name of colonNames) {
      const result = redactOrchestratorText(`${name}: opaque-value`, 4096);

      expect(result.text).not.toContain('opaque-value');
      expect(result.redactions).toBeGreaterThan(0);
    }

    const alreadyRedacted = redactOrchestratorText('client_credential=[redacted]', 4096);
    expect(alreadyRedacted.text).toBe('client_credential=[redacted]');
    expect(alreadyRedacted.redactions).toBe(0);
  });

  it('redacts long hex values except a labelled commit id and the id shapes', () => {
    const unlabelled = 'a'.repeat(32);
    const labelled = 'b'.repeat(40);
    const tooLongLabel = 'c'.repeat(41);
    const runId = `run-${'d'.repeat(40)}`;
    const workOrderId = `wo-${'e'.repeat(40)}`;
    const attemptId = `att-${'f'.repeat(40)}`;
    const fullAttemptId = `attempt-${'1'.repeat(40)}`;

    const result = redactOrchestratorText(
      `${unlabelled} sha=${labelled} sha=${tooLongLabel} ${runId} ${workOrderId} ${attemptId} ${fullAttemptId}`,
      4096,
    );

    expect(result.text).not.toContain(unlabelled);
    expect(result.text).not.toContain(tooLongLabel);
    expect(result.text).toContain(`sha=${labelled}`);
    expect(result.text).toContain(runId);
    expect(result.text).toContain(workOrderId);
    expect(result.text).toContain(attemptId);
    expect(result.text).toContain(fullAttemptId);
    expect(result.text).toContain('[redacted:long-hex]');
    expect(result.redactions).toBe(2);
    expect(result.truncated).toBe(false);
  });

  it('redacts a long opaque blob but keeps known run and work order ids inside it', () => {
    const runId = `run-${'A1'.repeat(13)}`;
    const workOrderId = 'wo-fleet-v2-parser-test';
    const secret = `C3${'d'.repeat(22)}`;
    const blob = `${runId}${workOrderId}${secret}`;

    const result = redactOrchestratorText(blob, 4096);

    expect(result.text).not.toContain(blob);
    expect(result.text).not.toContain(secret);
    expect(result.text).toContain(runId);
    expect(result.text).toContain(workOrderId);
    expect(result.text).toContain('[redacted:long-opaque-blob]');
    expect(result.redactions).toBe(1);
    expect(result.truncated).toBe(false);

    const shortTail = `C3${'d'.repeat(17)}`;
    const shortBlob = `${runId}${workOrderId}${shortTail}`;
    const shortResult = redactOrchestratorText(shortBlob, 4096);
    expect(shortResult.text).toBe(shortBlob);
    expect(shortResult.redactions).toBe(0);
  });

  it('removes control bytes before any rule runs', () => {
    const nul = String.fromCharCode(0);
    const token = `gl${'pat-'}${'A'.repeat(24)}`;

    const plain = redactOrchestratorText(`before${nul}after`, 4096);
    expect(plain.text).toBe('beforeafter');
    expect(plain.redactions).toBe(0);
    expect(plain.truncated).toBe(false);

    const matched = redactOrchestratorText(`${nul}${token}`, 4096);
    expect(matched.text).not.toContain(token);
    expect(matched.text).toContain('[redacted:gitlab-token]');
    expect(matched.redactions).toBe(1);
  });

  it('finishes every new rule within the linear bound on near-match input', () => {
    const nearMatch = [
      `pk${'-'}${'A'.repeat(15)}`,
      `rk${'-'}${'B'.repeat(15)}`,
      `gl${'pat-'}${'C'.repeat(15)}`,
      `xox${'s-'}${'D'.repeat(9)}`,
      `Author${'ization'}`,
      ['client', 'secret'].join('_') + '=',
      'e'.repeat(31),
      `F${'g'.repeat(38)}`,
    ].join(' ');
    const input = Array.from({ length: 500 }, () => nearMatch).join('\n');

    const startedAt = Date.now();
    const result = redactOrchestratorText(input, 1024 * 1024);
    const elapsedMs = Date.now() - startedAt;

    expect(result.text.length).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(3000);
  });

  it('redacts a token glued to a word character', () => {
    const material = 'A'.repeat(24);
    const token = `sk${'-'}${material}`;
    const text = `x_${token}`;

    const result = redactOrchestratorText(text, 4096);

    expect(result.text).not.toContain(material);
    expect(result.text).toBe(`x_[redacted:openai-style-key]`);
    expect(result.redactions).toBe(1);
  });

  it('redacts only the matched span and keeps the surrounding prose', () => {
    const homePath = `/home/${'lane'}`;
    const email = `${'lane.tester'}@example.test`;
    const text = `before ${email}. after ${homePath}) and ${homePath}: done`;

    const result = redactOrchestratorText(text, 4096);

    expect(result.text).toBe(
      'before [redacted:email-address]. after [redacted:home-path]) and [redacted:home-path]: done',
    );
    expect(result.redactions).toBe(3);
    expect(result.truncated).toBe(false);
  });

  it('keeps a long credential-free URL', () => {
    const url = `https://example.test/docs/${'guide-'.repeat(40)}end`;

    const result = redactOrchestratorText(url, 4096);

    expect(result.text).toBe(url);
    expect(result.redactions).toBe(0);
    expect(result.truncated).toBe(false);
  });

  it('redacts a token in the user part of a URL, in a quoted pair and after a colon', () => {
    const material = 'A'.repeat(24);
    const token = `sk${'-'}${material}`;
    const secret = ['opaque', 'value'].join('-');
    const jsonKey = ['pass', 'word'].join('');
    const json = JSON.stringify({ [jsonKey]: secret });
    const colonName = ['API', 'KEY'].join('_');

    for (const value of [
      `https://${token}@example.test`,
      json,
      `${colonName}: ${secret}`,
    ]) {
      const result = redactOrchestratorText(value, 4096);

      expect(result.text).not.toContain(material);
      expect(result.text).not.toContain(secret);
      expect(result.redactions).toBeGreaterThan(0);
      expect(result.truncated).toBe(false);
    }
  });

  it('keeps redacting an assignment whose name merely contains KEY, as the merged rules did', () => {
    for (const text of ['KEY=opaque-value', 'MYKEY=opaque-value', `SIGNING_${'KEY'}=opaque-value`, 'GITHUB_PASS=opaque-value']) {
      const result = redactOrchestratorText(text, 4096);
      expect(result.text).not.toContain('opaque-value');
      expect(result.redactions).toBeGreaterThan(0);
    }
  });

  it('gives the same text when redacted twice', () => {
    const credential = `${'gh'}${'p_'}${'A'.repeat(30)}`;
    const inputs = [
      'API_KEY: opaque-value',
      '{"password": "opaque-value"} and more',
      `client_${'credential'}=opaque-value`,
      `https://${credential}@example.test/path`,
      `Author${'ization: Bearer '}${'A'.repeat(24)} next line`,
      `x_${credential} (see /home/lane/work) mail lane@example.test.`,
      `${'a'.repeat(40)} ${'b'.repeat(33)}`,
      `blob ${'Ab1'.repeat(20)} run-${'A1'.repeat(13)}`,
      'a\u0000b token=opaque-value',
    ];
    for (const input of inputs) {
      const once = redactOrchestratorText(input, 8192);
      const twice = redactOrchestratorText(once.text, 8192);
      expect(twice.text).toBe(once.text);
      expect(twice.redactions).toBe(0);
    }
  });
});

describe('orchestrator redaction exception boundaries', () => {
  const hex = (length: number): string => 'abcdef0123456789'.repeat(Math.ceil(length / 16)).slice(0, length);
  const knownPrefixes = ['run-', 'wo-', 'att-', 'attempt-'];

  it('hides a hex run that is longer than the exact shape of a known id', () => {
    for (const prefix of knownPrefixes) {
      const longer = `${prefix}${hex(41)}`;
      const result = redactOrchestratorText(longer, 4096);

      expect(result.text, prefix).not.toContain(hex(40));
      expect(result.text, prefix).toContain('[redacted:long-hex]');
      expect(result.redactions, prefix).toBe(1);
    }
  });

  it('hides a known id when a letter follows its exact hex shape', () => {
    for (const prefix of knownPrefixes) {
      const value = `${prefix}${hex(40)}g`;
      const result = redactOrchestratorText(value, 4096);

      expect(result.text, prefix).not.toContain(hex(40));
      expect(result.text, prefix).toContain('[redacted:long-hex]');
    }
  });

  it('keeps an id of the exact shape and hides it one character shorter or longer', () => {
    for (const prefix of knownPrefixes) {
      for (const length of [32, 40]) {
        const exact = `${prefix}${hex(length)}`;
        const exactResult = redactOrchestratorText(exact, 4096);
        expect(exactResult.text, `${prefix} ${length}`).toBe(exact);
        expect(exactResult.redactions, `${prefix} ${length}`).toBe(0);
      }

      for (const length of [33, 39, 41]) {
        const value = `${prefix}${hex(length)}`;
        const result = redactOrchestratorText(value, 4096);
        expect(result.text, `${prefix} ${length}`).not.toContain(hex(length));
        expect(result.redactions, `${prefix} ${length}`).toBe(1);
      }
    }
  });

  it('stays linear for many hex runs separated by spaces', () => {
    const time = (size: number): number => {
      const unit = `${'a'.repeat(40)} `;
      const text = unit.repeat(Math.ceil(size / unit.length));
      let best = Number.POSITIVE_INFINITY;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const started = performance.now();
        redactOrchestratorText(text, 4_000_000);
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };

    time(16 * 1024);
    const ratio = time(128 * 1024) / Math.max(time(16 * 1024), 10);
    expect(ratio).toBeLessThan(30);
  }, 30_000);

  it('hides a labelled commit id whose label lies outside the bounded look-back', () => {
    const value = `${' '.repeat(65)}sha ${'a'.repeat(40)}`;
    const result = redactOrchestratorText(value, 4096);

    expect(result.text).not.toContain('a'.repeat(40));
    expect(result.text).toContain('[redacted:long-hex]');
  });

  it('keeps a commit id only when the whole label is a commit field name', () => {
    const value = 'c'.repeat(40);
    for (const label of ['not a commit ', 'see the head ', 'precommit=', 'x-sha: ']) {
      const result = redactOrchestratorText(`${label}${value}`, 4096);
      expect(result.text, label).toBe(`${label}[redacted:long-hex]`);
    }
    for (const label of ['commit ', 'merge_sha: ', '"sha": "', '- commit ', 'previous head=', 'the merge sha: ']) {
      expect(redactOrchestratorText(`${label}${value}`, 4096).text, label).toBe(`${label}${value}`);
    }
  });

  it('hides the user part of a URL that follows another URL in the same word', () => {
    const password = ['pa', 'ss(w)'].join('');
    for (const lead of ['https://example/path?next=', 'https://example/', 'https://example#', 'https://host:80/a,']) {
      const result = redactOrchestratorText(`${lead}https://admin:${password}@host`, 4096);
      expect(result.text, lead).not.toContain(password);
      expect(result.redactions, lead).toBe(1);
    }
  });

  it('hides a URL password that contains a path, query or fragment delimiter', () => {
    for (const delimiter of ['/', '?', '#']) {
      const password = `Pa${delimiter}ss`;
      const value = `postgres://admin:${password}@db`;
      const result = redactOrchestratorText(value, 4096);

      expect(result.text, delimiter).toBe('[redacted:basic-auth-url]');
      expect(result.text, delimiter).not.toContain(password);
      expect(result.redactions, delimiter).toBe(1);
    }
  });

  it('keeps tab, line feed and carriage return in ordinary text', () => {
    const value = 'tab\there\nline\rreturn';
    const result = redactOrchestratorText(value, 4096);

    expect(result.text).toBe(value);
    expect(result.redactions).toBe(0);
    expect(result.truncated).toBe(false);
  });
});

describe('orchestrator redaction review corrections', () => {
  it('redacts a value that only starts with a redaction marker and leaves an exact marker alone', () => {
    const tail = ['opaque', 'value'].join('-');
    const tailed = redactOrchestratorText(`SERVICE_${'TOKEN'}=[redacted]:${tail}`, 4096);
    expect(tailed.text).not.toContain(tail);
    expect(tailed.redactions).toBeGreaterThan(0);

    const exact = redactOrchestratorText(`SERVICE_${'TOKEN'}=[redacted:github-token] and more text`, 4096);
    expect(exact.text).toBe(`SERVICE_${'TOKEN'}=[redacted:github-token] and more text`);
    expect(exact.redactions).toBe(0);
  });

  it('consumes a whole home path after the name, including a colon or bracket inside it', () => {
    const result = redactOrchestratorText(`see /home/${'lane'}/a:b/(c)/d and /home/${'lane'}) and /home/${'lane'}: done`, 4096);
    expect(result.text).not.toContain('a:b');
    expect(result.text).not.toContain('(c)');
    // Directly after the name, a bracket or a colon is prose and stays.
    expect(result.text).toContain('[redacted:home-path]) and');
    expect(result.text).toContain('[redacted:home-path]: done');
  });

  it('includes space-separated preceding words in assignment names when they form a credential match', () => {
    const result = redactOrchestratorText(`run export SERVICE_${'TOKEN'}=opaque-value now`, 4096);
    expect(result.text).not.toContain('opaque-value');
    expect(result.text).not.toContain('run export ');
    expect(result.redactions).toBeGreaterThan(0);
    const prose = redactOrchestratorText(`the old api key: opaque-value stays hidden`, 4096);
    expect(prose.text).not.toContain('opaque-value');
    expect(prose.text).toContain('the old api ');
  });

  it('ends the credential search window at whitespace so a harmless URL keeps its prose', () => {
    const text = 'see https://example.test/docs/page and then the note: reach me at a.b@example.test later';
    const result = redactOrchestratorText(text, 4096);
    expect(result.text.startsWith('see https://example.test/docs/page and then the note: reach me at ')).toBe(true);
    expect(result.text).not.toContain('a.b@example.test');
    expect(result.truncated).toBe(false);
  });

  it('redacts signatures and tokens in the path or query of a URL and keeps host and plain path words', () => {
    const hex = 'c'.repeat(64);
    const blob = ['Zm9vYmFyQmF6MTIzNDU2', 'Nzg5MGFiY2RlZkdISUpLTE1OT1BRUlNUVVZX'].join('');
    const result = redactOrchestratorText(
      `https://example.test/docs/guide/getting-started?page=2&sig=${hex} and https://example.test/dl/${blob}/file`,
      4096,
    );
    expect(result.text).not.toContain(hex);
    expect(result.text).not.toContain(blob);
    expect(result.text).toContain('https://example.test/docs/guide/getting-started?page=2&sig=');
    expect(result.text).toContain('https://example.test/dl/');
    expect(result.text).toContain('/file');
  });

  it('redacts the names pass, pwd, passphrase and a bare key before a colon', () => {
    for (const name of ['pass', 'pwd', 'passphrase', 'key', 'PASSPHRASE']) {
      for (const separator of [': ', '=']) {
        const result = redactOrchestratorText(`${name}${separator}opaque-value`, 4096);
        expect(result.text, `${name}${separator}`).not.toContain('opaque-value');
        expect(result.redactions).toBeGreaterThan(0);
      }
    }
  });

  it('redacts opaque multi-segment URL path runs whose combined length reaches the threshold', () => {
    // Finding 1 red-first: a 40+ character opaque run split across short
    // /-separated segments must not remain visible even when the blob
    // sits unambiguously in the URL path after the host.
    const result = redactOrchestratorText(
      'see https://example.test/Abcdefghijklmnopqr1/BCDefghijklmnopqr2 now',
      4096,
    );
    expect(result.text).not.toContain('Abcdefghijklmnopqr1');
    expect(result.text).not.toContain('BCDefghijklmnopqr2');
    expect(result.text).toContain('[redacted:long-opaque-blob]');
    expect(result.truncated).toBe(false);
  });

  it('keeps plain multi-segment URL path words unredacted even when the combined length exceeds 40', () => {
    // Finding 1 guard: plain path words (all lower case, no digit mix)
    // must stay readable regardless of their combined length.
    const result = redactOrchestratorText(
      'see https://example.test/abcdefghijklmnopqrstuvwxyz/abcdefghijklmnopqrstuvwxyz now',
      4096,
    );
    expect(result.text).not.toContain('[redacted:long-opaque-blob]');
    expect(result.text).toContain('abcdefghijklmnopqrstuvwxyz');
    expect(result.redactions).toBe(0);
  });

  it('reports truncated when a bound cut the run, and replaces only the run', () => {
    const wiped = redactOrchestratorText(`before Bearer ${'a'.repeat(600)} after`, 4096);
    expect(wiped.text).toBe('before [redacted:bearer-token] after');
    expect(wiped.truncated).toBe(true);
    const plain = redactOrchestratorText('nothing to hide here', 4096);
    expect(plain.truncated).toBe(false);
  });
});

describe('orchestrator redaction of assignments whose value is or starts with a marker (generated)', () => {
  const markers = ['[redacted]', ...ORCHESTRATOR_REDACTION_RULES.map((rule) => `[redacted:${rule.name}]`)];
  const delimiters = [',', ';', ':', '.', ')', ']', '}', '|', '/', ' ', '\t', '"', "'"];
  const names = [`client_${'credential'}`, `SERVICE_${'TOKEN'}`, `service-${'password'}`];
  const tokenRest = `${'gh'}${'p_'}${'B'.repeat(30)}`;
  const plainRest = 'plainword';
  const forms: ReadonlyArray<{ readonly form: string; readonly build: (name: string, value: string) => string }> = [
    { form: 'bare', build: (name, value) => `${name}=${value}` },
    { form: 'quoted', build: (name, value) => `${name}="${value}"` },
    { form: 'json', build: (name, value) => `{"${name}": "${value}"}` },
  ];

  it('leaves a value that is exactly a marker alone, in every form', () => {
    for (const marker of markers) {
      for (const name of names) {
        for (const { form, build } of forms) {
          const text = build(name, marker);
          const result = redactOrchestratorText(text, 4096);
          expect(result.text, `${form} ${name} ${marker}`).toBe(text);
    expect(result.redactions).toBe(0);
        }
      }
    }
  });

  it('never leaves what follows a marker inside a value, whatever the delimiter, and a second pass changes nothing', () => {
    for (const marker of markers) {
      for (const delimiter of delimiters) {
        for (const name of names) {
          for (const { form, build } of forms) {
            for (const rest of [tokenRest, plainRest]) {
              const label = `${form} ${name} ${marker} ${JSON.stringify(delimiter)} ${rest === tokenRest ? 'token' : 'word'}`;
              const result = redactOrchestratorText(build(name, `${marker}${delimiter}${rest}`), 4096);

              // A token-shaped rest is hidden by the token rules whatever the shape around it.
              expect(result.text, label).not.toContain(tokenRest);
              // A plain word is hidden because it sits in the value, except where it is outside it: after
              // whitespace in the bare form, and after a quote that closes the quoted value.
              const outside =
                (form === 'bare' && (delimiter === ' ' || delimiter === '\t')) ||
                (form !== 'bare' && delimiter === '"');
              if (rest === plainRest && !outside) {
                expect(result.text, label).not.toContain(plainRest);
              }
              expect(redactOrchestratorText(result.text, 4096).text, `${label} (second pass)`).toBe(result.text);
            }
          }
        }
      }
    }
  }, 30_000);

  it('keeps the quoting and the operator of a replaced value so that it reads back as one marker', () => {
    const name = `client_${'credential'}`;
    expect(redactOrchestratorText(`${name}: "opaque-value", "next": 1`, 4096).text).toBe(`${name}: "[redacted]", "next": 1`);
    expect(redactOrchestratorText(`{"${name}": "opaque-value", "next": 1}`, 4096).text).toBe(
      `{"${name}": "[redacted]", "next": 1}`,
    );
    expect(redactOrchestratorText(`${name}=opaque-value next`, 4096).text).toBe(`${name}=[redacted] next`);
  });
});

/** The count of bounded quantifiers (`{n}` or `{n,m}`) in a rule's own pattern. */
function boundedQuantifiers(rule: { readonly pattern: RegExp }): number {
  return (rule.pattern.source.match(/\{\d+(?:,\d+)?\}/g) ?? []).length;
}

interface BoundRow {
  /** The bounded quantifiers in the rule's own pattern: a new or changed one fails the count test until listed. */
  readonly quantifiers: number;
  /** Every bound the rule has, with the value the stretched sample reaches: pattern quantifiers and scanner windows. */
  readonly samples: ReadonlyArray<{
    readonly what: string;
    readonly bound: number;
    readonly min?: number;
    readonly build: (length: number) => { readonly text: string; readonly run: string };
  }>;
}

const Q = 'Q';
const run = (character: string, length: number): string => character.repeat(length);
const BOUND_TABLE: Readonly<Record<string, BoundRow>> = {
  'authorization-header': {
    quantifiers: 0,
    samples: [
      {
        what: 'value to the end of the line (4096)',
        bound: 4096,
        build: (n) => ({ text: `Author${'ization: '}${run(Q, n)}\nnext line`, run: run(Q, 20) }),
      },
    ],
  },
  'bearer-token': {
    quantifiers: 3,
    samples: [
      {
        what: 'token (512)',
        bound: 512,
        min: 8,
        build: (n) => ({ text: `Bear${'er '}${run(Q, n)} tail`, run: run(Q, 20) }),
      },
      {
        what: 'gap (64)',
        bound: 64,
        build: (n) => ({ text: `Bear${'er'}${run(' ', n)}${run(Q, 12)} tail`, run: run(Q, 12) }),
      },
    ],
  },
  'github-token': {
    quantifiers: 1,
    samples: [{ what: 'body (512)', bound: 512, min: 16, build: (n) => ({ text: `x ${'gh'}${'p_'}${run(Q, n)} y`, run: run(Q, 16) }) }],
  },
  'github-fine-grained-token': {
    quantifiers: 1,
    samples: [{ what: 'body (1024)', bound: 1024, min: 16, build: (n) => ({ text: `x github_${'pat_'}${run(Q, n)} y`, run: run(Q, 16) }) }],
  },
  'gitlab-token': {
    quantifiers: 1,
    samples: [{ what: 'body (512)', bound: 512, min: 16, build: (n) => ({ text: `x ${'gl'}${'pat-'}${run(Q, n)} y`, run: run(Q, 16) }) }],
  },
  'aws-access-key': {
    quantifiers: 1,
    samples: [{ what: 'body (16, exact)', bound: 16, min: 16, build: (n) => ({ text: `x ${'AK'}${'IA'}${run(Q, n)} y`, run: run(Q, 12) }) }],
  },
  'private-key-block': {
    quantifiers: 4,
    samples: [
      {
        what: 'body without an end line (65536)',
        bound: 65536,
        build: (n) => ({ text: `-----BEGIN${' PRIVATE KEY-----\n'}${run(Q, n)}\nmore lines after`, run: run(Q, 20) }),
      },
    ],
  },
  'google-oauth-access-token': {
    quantifiers: 1,
    samples: [{ what: 'body (512)', bound: 512, min: 20, build: (n) => ({ text: `x ${'ya'}${'29.'}${run(Q, n)} y`, run: run(Q, 16) }) }],
  },
  'google-api-key': {
    quantifiers: 1,
    samples: [{ what: 'body (512)', bound: 512, min: 30, build: (n) => ({ text: `x ${'AI'}${'za'}${run(Q, n)} y`, run: run(Q, 16) }) }],
  },
  'openrouter-key': {
    quantifiers: 1,
    samples: [{ what: 'body (512)', bound: 512, min: 20, build: (n) => ({ text: `x ${'sk'}${'-or-'}${'v1-'}${run('a', n)} y`, run: run('a', 20) }) }],
  },
  'openai-style-key': {
    quantifiers: 1,
    samples: [{ what: 'body (512)', bound: 512, min: 16, build: (n) => ({ text: `x ${'sk'}${'-'}${run(Q, n)} y`, run: run(Q, 16) }) }],
  },
  'slack-token': {
    quantifiers: 1,
    samples: [{ what: 'body (512)', bound: 512, min: 10, build: (n) => ({ text: `x ${'xo'}${'xb-'}${run(Q, n)} y`, run: run(Q, 10) }) }],
  },
  jwt: {
    quantifiers: 2,
    samples: [
      { what: 'header part (512)', bound: 512, min: 20, build: (n) => ({ text: `x ${'ey'}${'J'}${run(Q, n)}.${run(Q, 12)}.${run(Q, 12)} y`, run: run(Q, 12) }) },
      { what: 'last part (512)', bound: 512, min: 10, build: (n) => ({ text: `x ${'ey'}${'J'}${run(Q, 24)}.${run(Q, 12)}.${run(Q, n)} y`, run: run(Q, 12) }) },
      { what: 'number of parts', bound: 4, min: 3, build: (n) => ({ text: `x ${'ey'}${'J'}${run(Q, 24)}${`.${run(Q, 12)}`.repeat(n - 1)} y`, run: run(Q, 12) }) },
    ],
  },
  'ssh-public-key-material': {
    quantifiers: 1,
    samples: [{ what: 'body (1024)', bound: 1024, min: 20, build: (n) => ({ text: `x ${'ssh'}${'-rsa AAAA'}${run(Q, n)} y`, run: run(Q, 16) }) }],
  },
  'agy-oauth-file': { quantifiers: 0, samples: [] },
  'opencode-server-password': {
    quantifiers: 0,
    samples: [
      { what: 'value (4096)', bound: 4096, build: (n) => ({ text: `OPENCODE_${'SERVER_PASSWORD='}${run(Q, n)} tail`, run: run(Q, 20) }) },
    ],
  },
  'secret-env-assignment': {
    quantifiers: 0,
    samples: [
      { what: 'value (4096)', bound: 4096, build: (n) => ({ text: `SERVICE_${'TOKEN='}${run(Q, n)} tail`, run: run(Q, 20) }) },
      { what: 'quoted value (4096)', bound: 4096, build: (n) => ({ text: `SERVICE_${'TOKEN='}"${run(Q, n)}" tail`, run: run(Q, 20) }) },
      { what: 'name (1024)', bound: 1024, build: (n) => ({ text: `${run(Q, n)}${'TOKEN'}=value tail`, run: run(Q, 20) }) },
    ],
  },
  'password-assignment': {
    quantifiers: 0,
    samples: [
      { what: 'value (4096)', bound: 4096, build: (n) => ({ text: `service-${'password'}: ${run(Q, n)} tail`, run: run(Q, 20) }) },
      { what: 'gap before the operator (64)', bound: 64, build: (n) => ({ text: `service-${'password'}${run(' ', n)}: ${run(Q, 12)} tail`, run: run(Q, 12) }) },
    ],
  },
  'token-assignment': {
    quantifiers: 0,
    samples: [{ what: 'value (4096)', bound: 4096, build: (n) => ({ text: `service-${'token'}: ${run(Q, n)} tail`, run: run(Q, 20) }) }],
  },
  'credential-assignment': {
    quantifiers: 0,
    samples: [
      { what: 'value (4096)', bound: 4096, build: (n) => ({ text: `client_${'credential'}=${run(Q, n)} tail`, run: run(Q, 20) }) },
      { what: 'quoted value (4096)', bound: 4096, build: (n) => ({ text: `{"client_${'credential'}": "${run(Q, n)}", "next": 1}`, run: run(Q, 20) }) },
    ],
  },
  'basic-auth-url': {
    quantifiers: 0,
    samples: [
      { what: 'scheme (64)', bound: 64, build: (n) => ({ text: `${run('a', n)}://u:${run(Q, 12)}@host.test/x tail`, run: run(Q, 12) }) },
      { what: 'user part (128)', bound: 128, build: (n) => ({ text: `https://${run('u', n)}:${run(Q, 12)}@host.test/x tail`, run: run(Q, 12) }) },
      { what: 'password (256)', bound: 256, build: (n) => ({ text: `https://u:${run(Q, n)}@host.test/x tail`, run: run(Q, 12) }) },
      { what: 'after the at sign (1024)', bound: 1024, build: (n) => ({ text: `https://u:${run(Q, 12)}@host.test/${run('p', n)} tail`, run: run(Q, 12) }) },
      { what: 'search window (4096)', bound: 4096, build: (n) => ({ text: `https://${'%41'.repeat(Math.ceil(n / 3))}:${run(Q, 12)}@host.test tail`, run: run(Q, 12) }) },
    ],
  },
  'long-hex': {
    quantifiers: 1,
    samples: [{ what: 'run (512)', bound: 512, min: 32, build: (n) => ({ text: `x ${run('a', n)} y`, run: run('a', 20) }) }],
  },
  'long-opaque-blob': {
    quantifiers: 2,
    samples: [
      { what: 'run (512)', bound: 512, min: 40, build: (n) => ({ text: `x ${'Ab1'.repeat(Math.ceil(n / 3)).slice(0, n)} y`, run: 'Ab1Ab1Ab1Ab1' }) },
    ],
  },
  'home-path': {
    quantifiers: 2,
    samples: [
      { what: 'user name (64)', bound: 64, build: (n) => ({ text: `see /home/${run(Q, n)} now`, run: run(Q, 12) }) },
      { what: 'tail (1024)', bound: 1024, build: (n) => ({ text: `see /home/lane/${run(Q, n)} now`, run: run(Q, 12) }) },
    ],
  },
  'email-address': {
    quantifiers: 0,
    samples: [
      { what: 'local part', bound: 64, build: (n) => ({ text: `mail ${run(Q, n)}@example.test now`, run: run(Q, 12) }) },
      { what: 'domain label', bound: 63, build: (n) => ({ text: `mail a@${run(Q, n)}.test now`, run: run(Q, 12) }) },
      { what: 'number of domain labels', bound: 9, build: (n) => ({ text: `mail a@${`${run(Q, 12)}.`.repeat(n)}test now`, run: run(Q, 12) }) },
    ],
  },
};

describe('orchestrator redaction of real day-state prose', () => {
  it('keeps 8 KiB of prose with paths, shas, PR numbers, run ids and times readable and reports nothing cut', () => {
    const sha40 = '0123456789abcdef0123456789abcdef01234567';
    const line = (index: number): string =>
      `${String(index).padStart(3, '0')} 2026-12-19T10:${String(index % 60).padStart(2, '0')}:05Z PR #${2300 + index} ` +
      `head ${sha40.slice(0, 7)}; commit ${sha40} run-${'01MA4ZNEDV8GGPC0AY7KTSDWAD'} wo-fleet-v2-ot-domain-2-1219b ` +
      `edited packages/work-execution/src/domain/orchestrator-redaction.ts, CI green, next: review.\n`;
    let text = '';
    for (let index = 0; text.length < 8192; index += 1) {
      text += line(index);
    }
    const result = redactOrchestratorText(text, 20_000);
    expect(result.truncated).toBe(false);
    expect(result.redactions).toBe(0);
    expect(result.text).toBe(text);
  });
});

describe('orchestrator redaction scan cost (ratio, not wall clock)', () => {
  const openers = [
    '://', '"', "'", '=', ':', '%', '@', '://a@', 'TOKEN=', 'password:', 'Bearer ', '/home/', 'a@', '\\', 'ey',
    ['-----BEGIN', ' PRIVATE KEY-----'].join(''), 'authorization:',
  ];
  const time = (opener: string, size: number): number => {
    const text = opener.repeat(Math.ceil(size / opener.length));
    let best = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const started = performance.now();
      redactOrchestratorText(text, 4_000_000);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };
  it('grows far less than quadratically from 16 KB to 256 KB for every repeated opener', () => {
    for (const opener of openers) {
      time(opener, 8 * 1024);
      const ratio = time(opener, 256 * 1024) / Math.max(time(opener, 16 * 1024), 15);
      // Linear is 16; quadratic is 256.
      expect(ratio, JSON.stringify(opener)).toBeLessThan(80);
    }
  }, 300_000);
});

describe('orchestrator redaction bounds (generated over every rule)', () => {
  it('lists every rule with its bounded quantifiers, so a new or changed bound fails here until it is covered', () => {
    expect(Object.keys(BOUND_TABLE).sort()).toEqual(ORCHESTRATOR_REDACTION_RULES.map((rule) => rule.name).sort());
    for (const rule of ORCHESTRATOR_REDACTION_RULES) {
      expect(boundedQuantifiers(rule), rule.name).toBe(BOUND_TABLE[rule.name]?.quantifiers);
    }
  });

  it('leaves nothing of a run stretched to one below, at, one above and four times each bound', () => {
    for (const rule of ORCHESTRATOR_REDACTION_RULES) {
      for (const sample of BOUND_TABLE[rule.name]?.samples ?? []) {
        for (const length of [sample.bound - 1, sample.bound, sample.bound + 1, sample.bound * 4]) {
          if (length < (sample.min ?? 1)) {
            continue;
          }
          const built = sample.build(length);
          const result = redactOrchestratorText(built.text, 2_000_000);
          expect(result.text, `${rule.name}: ${sample.what} at ${length}`).not.toContain(built.run);
          expect(result.redactions, `${rule.name}: ${sample.what} at ${length}`).toBeGreaterThan(0);
        }
      }
    }
  }, 30_000);

  it('reports truncated when a run is cut by its bound and keeps the text after the run', () => {
    const result = redactOrchestratorText(`first ${'gh'}${'p_'}${run(Q, 700)} second line stays`, 100_000);
    expect(result.text).toBe('first [redacted:github-token] second line stays');
    expect(result.truncated).toBe(true);
    const within = redactOrchestratorText(`first ${'gh'}${'p_'}${run(Q, 100)} second line stays`, 100_000);
    expect(within.text).toBe('first [redacted:github-token] second line stays');
    expect(within.truncated).toBe(false);
  });

  it('stays linear with many bounded matches in one long run', () => {
    const started = Date.now();
    const text = `${'gh'}${'p_'}${run(Q, 600)} `.repeat(1500) + '/home/x/'.repeat(5000);
    const result = redactOrchestratorText(text, 1_000_000);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(result.redactions).toBeGreaterThan(0);
  }, 30_000);
});

const DIFF_GITHUB_PREFIX = ['gh', 'p_'].join('');
const DIFF_GITHUB_TOKEN = ['gh', 'p_', 'A'.repeat(30)].join('');
const DIFF_GITHUB_FINE_GRAINED_TOKEN = ['github_', 'pat_', 'A'.repeat(30)].join('');
const DIFF_AWS_ACCESS_KEY = ['AK', 'IA', 'ABCDEFGH12345678'].join('');
const DIFF_GOOGLE_OAUTH_TOKEN = ['ya', '29.', 'b'.repeat(28)].join('');
const DIFF_GOOGLE_API_KEY = ['AI', 'za', 'c'.repeat(30)].join('');
const DIFF_OPENAI_STYLE_KEY = ['sk', '-', 'A'.repeat(24)].join('');
const DIFF_OPENROUTER_KEY = ['sk', '-or-', 'v1-', '0123456789abcdef0123'].join('');
const DIFF_SLACK_TOKEN = ['xo', 'xb-', '1'.repeat(12)].join('');
const DIFF_JWT = ['ey', `J${'A'.repeat(24)}`, '.', 'B'.repeat(12), '.', 'C'.repeat(12)].join('');
const DIFF_SSH_KEY = ['ssh', '-rsa AAAA', 'A'.repeat(24)].join('');
const DIFF_OAUTH_FILE = ['antigravity-', 'oauth-token'].join('');

/**
 * A differential table: each row is a text built by concatenation, the pieces of it that must never be visible, and
 * the output the merged (previous) rule set produced for it, frozen as data. Nothing the previous version hid may be
 * visible now, and every row is hidden by this version too. (No key-shaped literal is written in this file.)
 */
const DIFFERENTIAL: ReadonlyArray<{
  readonly name: string;
  readonly parts: readonly string[];
  readonly secrets: readonly string[];
  readonly main: string;
  readonly must?: boolean;
}> = [
  { name: "gh-bare", parts: ["gh", "p_", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"], secrets: [DIFF_GITHUB_TOKEN], main: "[redacted:github-token]" },
  { name: "gh-prose", parts: ["The value ", "gh", "p_", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", " leaked in a log line."], secrets: [DIFF_GITHUB_TOKEN], main: "The value [redacted:github-token] leaked in a log line." },
  { name: "gh-quoted", parts: ["\"", "gh", "p_", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "\""], secrets: [DIFF_GITHUB_TOKEN], main: "\"[redacted:github-token]\"" },
  { name: "ghpat-bare", parts: ["github_", "pat_", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"], secrets: [DIFF_GITHUB_FINE_GRAINED_TOKEN], main: "[redacted:github-fine-grained-token]" },
  { name: "ghpat-prose", parts: ["The value ", "github_", "pat_", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", " leaked in a log line."], secrets: [DIFF_GITHUB_FINE_GRAINED_TOKEN], main: "The value [redacted:github-fine-grained-token] leaked in a log line." },
  { name: "ghpat-quoted", parts: ["\"", "github_", "pat_", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "\""], secrets: [DIFF_GITHUB_FINE_GRAINED_TOKEN], main: "\"[redacted:github-fine-grained-token]\"" },
  { name: "aws-bare", parts: ["AK", "IA", "ABCDEFGH12345678"], secrets: [DIFF_AWS_ACCESS_KEY], main: "[redacted:aws-access-key]" },
  { name: "aws-prose", parts: ["The value ", "AK", "IA", "ABCDEFGH12345678", " leaked in a log line."], secrets: [DIFF_AWS_ACCESS_KEY], main: "The value [redacted:aws-access-key] leaked in a log line." },
  { name: "aws-quoted", parts: ["\"", "AK", "IA", "ABCDEFGH12345678", "\""], secrets: [DIFF_AWS_ACCESS_KEY], main: "\"[redacted:aws-access-key]\"" },
  { name: "ya29-bare", parts: ["ya", "29.", "bbbbbbbbbbbbbbbbbbbbbbbb"], secrets: [DIFF_GOOGLE_OAUTH_TOKEN], main: "[redacted:google-oauth-access-token]" },
  { name: "ya29-prose", parts: ["The value ", "ya", "29.", "bbbbbbbbbbbbbbbbbbbbbbbb", " leaked in a log line."], secrets: [DIFF_GOOGLE_OAUTH_TOKEN], main: "The value [redacted:google-oauth-access-token] leaked in a log line." },
  { name: "ya29-quoted", parts: ["\"", "ya", "29.", "bbbbbbbbbbbbbbbbbbbbbbbb", "\""], secrets: [DIFF_GOOGLE_OAUTH_TOKEN], main: "\"[redacted:google-oauth-access-token]\"" },
  { name: "aiza-bare", parts: ["AI", "za", "cccccccccccccccccccccccccccccccccc"], secrets: [DIFF_GOOGLE_API_KEY], main: "[redacted:google-api-key]" },
  { name: "aiza-prose", parts: ["The value ", "AI", "za", "cccccccccccccccccccccccccccccccccc", " leaked in a log line."], secrets: [DIFF_GOOGLE_API_KEY], main: "The value [redacted:google-api-key] leaked in a log line." },
  { name: "aiza-quoted", parts: ["\"", "AI", "za", "cccccccccccccccccccccccccccccccccc", "\""], secrets: [DIFF_GOOGLE_API_KEY], main: "\"[redacted:google-api-key]\"" },
  { name: "sk-bare", parts: ["sk", "-", "AAAAAAAAAAAAAAAAAAAAAAAA"], secrets: [DIFF_OPENAI_STYLE_KEY], main: "[redacted:openai-style-key]" },
  { name: "sk-prose", parts: ["The value ", "sk", "-", "AAAAAAAAAAAAAAAAAAAAAAAA", " leaked in a log line."], secrets: [DIFF_OPENAI_STYLE_KEY], main: "The value [redacted:openai-style-key] leaked in a log line." },
  { name: "sk-quoted", parts: ["\"", "sk", "-", "AAAAAAAAAAAAAAAAAAAAAAAA", "\""], secrets: [DIFF_OPENAI_STYLE_KEY], main: "\"[redacted:openai-style-key]\"" },
  { name: "skor-bare", parts: ["sk", "-or-", "v1-", "0123456789abcdef0123"], secrets: [DIFF_OPENROUTER_KEY], main: "[redacted:openrouter-key]" },
  { name: "skor-prose", parts: ["The value ", "sk", "-or-", "v1-", "0123456789abcdef0123", " leaked in a log line."], secrets: [DIFF_OPENROUTER_KEY], main: "The value [redacted:openrouter-key] leaked in a log line." },
  { name: "skor-quoted", parts: ["\"", "sk", "-or-", "v1-", "0123456789abcdef0123", "\""], secrets: [DIFF_OPENROUTER_KEY], main: "\"[redacted:openrouter-key]\"" },
  { name: "xox-bare", parts: ["xo", "xb-", "111111111111"], secrets: [DIFF_SLACK_TOKEN], main: "[redacted:slack-token]" },
  { name: "xox-prose", parts: ["The value ", "xo", "xb-", "111111111111", " leaked in a log line."], secrets: [DIFF_SLACK_TOKEN], main: "The value [redacted:slack-token] leaked in a log line." },
  { name: "xox-quoted", parts: ["\"", "xo", "xb-", "111111111111", "\""], secrets: [DIFF_SLACK_TOKEN], main: "\"[redacted:slack-token]\"" },
  { name: "jwt-bare", parts: ["ey", "JAAAAAAAAAAAAAAAAAAAAAAAA", ".", "BBBBBBBBBBBB", ".", "CCCCCCCCCCCC"], secrets: [DIFF_JWT], main: "[redacted:jwt]" },
  { name: "jwt-prose", parts: ["The value ", "ey", "JAAAAAAAAAAAAAAAAAAAAAAAA", ".", "BBBBBBBBBBBB", ".", "CCCCCCCCCCCC", " leaked in a log line."], secrets: [DIFF_JWT], main: "The value [redacted:jwt] leaked in a log line." },
  { name: "jwt-quoted", parts: ["\"", "ey", "JAAAAAAAAAAAAAAAAAAAAAAAA", ".", "BBBBBBBBBBBB", ".", "CCCCCCCCCCCC", "\""], secrets: [DIFF_JWT], main: "\"[redacted:jwt]\"" },
  { name: "ssh-bare", parts: ["ssh", "-rsa AAAA", "AAAAAAAAAAAAAAAAAAAAAAAA"], secrets: [DIFF_SSH_KEY], main: "[redacted:ssh-public-key-material]" },
  { name: "ssh-prose", parts: ["The value ", "ssh", "-rsa AAAA", "AAAAAAAAAAAAAAAAAAAAAAAA", " leaked in a log line."], secrets: [DIFF_SSH_KEY], main: "The value [redacted:ssh-public-key-material] leaked in a log line." },
  { name: "ssh-quoted", parts: ["\"", "ssh", "-rsa AAAA", "AAAAAAAAAAAAAAAAAAAAAAAA", "\""], secrets: [DIFF_SSH_KEY], main: "\"[redacted:ssh-public-key-material]\"" },
  { name: "bearer-bare", parts: ["Bear", "er ", "aaaaaaaaaaaaaaaaaaaaaaaa"], secrets: ["Bearer aaaaaaaaaaaaaaaaaaaaaaaa"], main: "[redacted:bearer-token]" },
  { name: "bearer-prose", parts: ["The value ", "Bear", "er ", "aaaaaaaaaaaaaaaaaaaaaaaa", " leaked in a log line."], secrets: ["Bearer aaaaaaaaaaaaaaaaaaaaaaaa"], main: "The value [redacted:bearer-token] leaked in a log line." },
  { name: "assign-eq-API_KEY", parts: ["API_KEY", "=", "opaque-", "value"], secrets: ["opaque-value"], main: "[redacted:secret-env-assignment]" },
  { name: "assign-colon-API_KEY", parts: ["API_KEY", ": \"opaque-", "value\""], secrets: ["opaque-value"], main: "API_KEY: \"opaque-value\"" },
  { name: "assign-eq-SERVICE_TOKEN", parts: ["SERVICE_TOKEN", "=", "opaque-", "value"], secrets: ["opaque-value"], main: "[redacted:secret-env-assignment]" },
  { name: "assign-colon-SERVICE_TOKEN", parts: ["SERVICE_TOKEN", ": \"opaque-", "value\""], secrets: ["opaque-value"], main: "[redacted:token-assignment]" },
  { name: "assign-eq-DB_PASSWORD", parts: ["DB_PASSWORD", "=", "opaque-", "value"], secrets: ["opaque-value"], main: "[redacted:secret-env-assignment]" },
  { name: "assign-colon-DB_PASSWORD", parts: ["DB_PASSWORD", ": \"opaque-", "value\""], secrets: ["opaque-value"], main: "[redacted:password-assignment]" },
  { name: "assign-eq-CLIENT_SECRET", parts: ["CLIENT_SECRET", "=", "opaque-", "value"], secrets: ["opaque-value"], main: "[redacted:secret-env-assignment]" },
  { name: "assign-colon-CLIENT_SECRET", parts: ["CLIENT_SECRET", ": \"opaque-", "value\""], secrets: ["opaque-value"], main: "CLIENT_SECRET: \"opaque-value\"" },
  { name: "assign-eq-KEY", parts: ["KEY", "=", "opaque-", "value"], secrets: ["opaque-value"], main: "[redacted:secret-env-assignment]" },
  { name: "assign-colon-KEY", parts: ["KEY", ": \"opaque-", "value\""], secrets: ["opaque-value"], main: "KEY: \"opaque-value\"" },
  { name: "assign-eq-MYKEY", parts: ["MYKEY", "=", "opaque-", "value"], secrets: ["opaque-value"], main: "[redacted:secret-env-assignment]" },
  { name: "assign-colon-MYKEY", parts: ["MYKEY", ": \"opaque-", "value\""], secrets: ["opaque-value"], main: "MYKEY: \"opaque-value\"" },
  { name: "assign-eq-password", parts: ["password", "=", "opaque-", "value"], secrets: ["opaque-value"], main: "[redacted:secret-env-assignment]" },
  { name: "assign-colon-password", parts: ["password", ": \"opaque-", "value\""], secrets: ["opaque-value"], main: "[redacted:password-assignment]" },
  { name: "assign-eq-token", parts: ["token", "=", "opaque-", "value"], secrets: ["opaque-value"], main: "[redacted:secret-env-assignment]" },
  { name: "assign-colon-token", parts: ["token", ": \"opaque-", "value\""], secrets: ["opaque-value"], main: "[redacted:token-assignment]" },
  { name: "assign-eq-service-password", parts: ["service-password", "=", "opaque-", "value"], secrets: ["opaque-value"], main: "[redacted:secret-env-assignment]" },
  { name: "assign-colon-service-password", parts: ["service-password", ": \"opaque-", "value\""], secrets: ["opaque-value"], main: "[redacted:password-assignment]" },
  { name: "assign-eq-service-token", parts: ["service-token", "=", "opaque-", "value"], secrets: ["opaque-value"], main: "[redacted:secret-env-assignment]" },
  { name: "assign-colon-service-token", parts: ["service-token", ": \"opaque-", "value\""], secrets: ["opaque-value"], main: "[redacted:token-assignment]" },
  { name: "export-name", parts: ["export ", "SERVICE_", "TOKEN", "=", "opaque-value", " && run"], secrets: ["opaque-value"], main: "export [redacted:secret-env-assignment] && run" },
  { name: "env-then-prose", parts: ["Set ", "API_", "KEY=", "opaque-value", " before running"], secrets: ["opaque-value"], main: "Set [redacted:secret-env-assignment] before running" },
  { name: "colon-marker-tail", parts: ["API_", "KEY=", "[redacted]:", "opaque-value"], secrets: ["opaque-value"], main: "[redacted:secret-env-assignment]" },
  { name: "home-ssh", parts: ["/home/", "lane", "/.ssh/id_rsa"], secrets: ["lane", "id_rsa"], main: "[redacted:home-path]" },
  { name: "home-dotted", parts: ["/home/", "lane.tester", "/work/file.txt"], secrets: ["lane.tester"], main: "[redacted:home-path]" },
  { name: "home-paren-path", parts: ["see (", "/home/", "lane", "/a:b/c)", " now"], secrets: ["lane", "a:b/c"], main: "see ([redacted:home-path] now" },
  { name: "home-colon-path", parts: ["at /home/", "lane", "/dir:file x"], secrets: ["lane", "dir:file"], main: "at [redacted:home-path] x" },
  { name: "home-plain", parts: ["/home/", "alice"], secrets: ["alice"], main: "[redacted:home-path]" },
  { name: "email", parts: ["mail ", "lane-tester", "@example.test", " please"], secrets: ["lane-tester@example.test"], main: "mail [redacted:email-address] please" },
  { name: "email-dot", parts: ["write to ", "a.b", "@example.test", "."], secrets: ["a.b@example.test"], main: "[redacted:email-address]" },
  { name: "url-cred", parts: ["https://", "user", ":", "pass1234", "@example.test/path"], secrets: ["pass1234"], main: "[redacted:basic-auth-url]" },
  { name: "url-pg", parts: ["postgres://", "user", ":", "pass1234", "@db.example/path"], secrets: ["pass1234"], main: "[redacted:basic-auth-url]" },
  { name: "url-then-prose", parts: ["see https://example.test/x and ", "user", ":", "pass1234", "@host.test/y"], secrets: ["pass1234"], main: "see https://example.test/x and user:[redacted:email-address]/y" },
  { name: "url-token-user", parts: ["https://", "gh", "p_", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "@example.test/x"], secrets: [DIFF_GITHUB_TOKEN], main: "[redacted:basic-auth-url]" },
  { name: "pem", parts: ["-----BEGIN", " PRIVATE KEY-----\n", "MIIabc", "\n-----END PRIVATE KEY-----"], secrets: ["MIIabc"], main: "[redacted:private-key-block]" },
  { name: "opencode-pw", parts: ["OPENCODE_", "SERVER_PASSWORD=", "opaque-value"], secrets: ["opaque-value"], main: "[redacted:opencode-server-password]" },
  { name: "oauth-file", parts: ["antigravity-", "oauth-token"], secrets: [DIFF_OAUTH_FILE], main: "[redacted:agy-oauth-file]" },
  { name: "glued-gh", parts: ["x_", "gh", "p_", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"], secrets: [DIFF_GITHUB_TOKEN], main: `x_${DIFF_GITHUB_TOKEN}` },
  { name: "glued-digit-sk", parts: ["9", "sk", "-", "AAAAAAAAAAAAAAAAAAAAAAAA"], secrets: [DIFF_OPENAI_STYLE_KEY], main: `9${DIFF_OPENAI_STYLE_KEY}` },
  { name: "hex32", parts: ["sha ", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"], secrets: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"], main: "sha aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
  { name: "hex40-unlabelled", parts: ["x ", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"], secrets: ["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"], main: "x bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
  { name: "hex-url-query", parts: ["https://example.test/x?sig=", "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"], secrets: ["cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"], main: "https://example.test/x?sig=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" },
  { name: "blob", parts: ["Zm9vYmFyQmF6MTIzNDU2", "Nzg5MGFiY2RlZkdISUpLTE1OT1BRUlNUVVZX"], secrets: ["Zm9vYmFyQmF6MTIzNDU2"], main: "Zm9vYmFyQmF6MTIzNDU2Nzg5MGFiY2RlZkdISUpLTE1OT1BRUlNUVVZX" },
  { name: "blob-url-path", parts: ["https://example.test/dl/", "Zm9vYmFyQmF6MTIzNDU2", "Nzg5MGFiY2RlZkdISUpLTE1OT1BRUlNUVVZX", "/file"], secrets: ["Zm9vYmFyQmF6MTIzNDU2"], main: "https://example.test/dl/Zm9vYmFyQmF6MTIzNDU2Nzg5MGFiY2RlZkdISUpLTE1OT1BRUlNUVVZX/file" },
  { name: "passphrase", parts: ["passphrase: ", "opaque-value"], secrets: ["opaque-value"], main: "passphrase: opaque-value" },
  { name: "pwd", parts: ["pwd=", "opaque-value"], secrets: ["opaque-value"], main: "pwd=opaque-value" },
  { name: "bare-key-colon", parts: ["key: ", "opaque-value"], secrets: ["opaque-value"], main: "key: opaque-value" },
  { name: "bare-pass", parts: ["pass=", "opaque-value"], secrets: ["opaque-value"], main: "pass=opaque-value" },
  { name: "multiline", parts: ["line one\nAPI_", "KEY=opaque-value\nline three"], secrets: ["opaque-value"], main: "line one\n[redacted:secret-env-assignment]\nline three" },
  // Rows the merged rules leaked and this version must hide (`must`): a control, format or zero-width character
  // inside a token, and a user part longer than the URL search window.
  { name: "split-by-c1-0080", parts: ["gh", "p_", "AAAAAAAAAA", "\u0080", "AAAAAAAAAAAAAAAAAAAA"], secrets: ["AAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAA"], main: DIFF_GITHUB_PREFIX + "AAAAAAAAAA\u0080AAAAAAAAAAAAAAAAAAAA", must: true },
  { name: "split-by-c1-0085", parts: ["gh", "p_", "AAAAAAAAAA", "\u0085", "AAAAAAAAAAAAAAAAAAAA"], secrets: ["AAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAA"], main: DIFF_GITHUB_PREFIX + "AAAAAAAAAA\u0085AAAAAAAAAAAAAAAAAAAA", must: true },
  { name: "split-by-c1-009f", parts: ["gh", "p_", "AAAAAAAAAA", "\u009f", "AAAAAAAAAAAAAAAAAAAA"], secrets: ["AAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAA"], main: DIFF_GITHUB_PREFIX + "AAAAAAAAAA\u009fAAAAAAAAAAAAAAAAAAAA", must: true },
  { name: "split-by-soft-hyphen", parts: ["gh", "p_", "AAAAAAAAAA", "\u00ad", "AAAAAAAAAAAAAAAAAAAA"], secrets: ["AAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAA"], main: DIFF_GITHUB_PREFIX + "AAAAAAAAAA\u00adAAAAAAAAAAAAAAAAAAAA", must: true },
  { name: "split-by-zwsp", parts: ["gh", "p_", "AAAAAAAAAA", "\u200b", "AAAAAAAAAAAAAAAAAAAA"], secrets: ["AAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAA"], main: DIFF_GITHUB_PREFIX + "AAAAAAAAAA\u200bAAAAAAAAAAAAAAAAAAAA", must: true },
  { name: "split-by-zwnj", parts: ["gh", "p_", "AAAAAAAAAA", "\u200c", "AAAAAAAAAAAAAAAAAAAA"], secrets: ["AAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAA"], main: DIFF_GITHUB_PREFIX + "AAAAAAAAAA\u200cAAAAAAAAAAAAAAAAAAAA", must: true },
  { name: "split-by-zwj", parts: ["gh", "p_", "AAAAAAAAAA", "\u200d", "AAAAAAAAAAAAAAAAAAAA"], secrets: ["AAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAA"], main: DIFF_GITHUB_PREFIX + "AAAAAAAAAA\u200dAAAAAAAAAAAAAAAAAAAA", must: true },
  { name: "split-by-lrm", parts: ["gh", "p_", "AAAAAAAAAA", "\u200e", "AAAAAAAAAAAAAAAAAAAA"], secrets: ["AAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAA"], main: DIFF_GITHUB_PREFIX + "AAAAAAAAAA\u200eAAAAAAAAAAAAAAAAAAAA", must: true },
  { name: "split-by-rlm", parts: ["gh", "p_", "AAAAAAAAAA", "\u200f", "AAAAAAAAAAAAAAAAAAAA"], secrets: ["AAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAA"], main: DIFF_GITHUB_PREFIX + "AAAAAAAAAA\u200fAAAAAAAAAAAAAAAAAAAA", must: true },
  { name: "split-by-word-joiner", parts: ["gh", "p_", "AAAAAAAAAA", "\u2060", "AAAAAAAAAAAAAAAAAAAA"], secrets: ["AAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAA"], main: DIFF_GITHUB_PREFIX + "AAAAAAAAAA\u2060AAAAAAAAAAAAAAAAAAAA", must: true },
  { name: "split-by-bom", parts: ["gh", "p_", "AAAAAAAAAA", "\ufeff", "AAAAAAAAAAAAAAAAAAAA"], secrets: ["AAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAA"], main: DIFF_GITHUB_PREFIX + "AAAAAAAAAA\ufeffAAAAAAAAAAAAAAAAAAAA", must: true },
  { name: "long-user-part", parts: ["before ", "https://", "%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41%41", ":", "pass1234", "@host.test/x", " after"], secrets: ["pass1234"], main: "[redacted:basic-auth-url]", must: true },
  { name: "long-user-part-no-colon-yet", parts: ["see ", "http://", "%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42%42", "@", "host.test", " now"], secrets: ["host.test"], main: "[redacted:basic-auth-url]", must: true },
  // The merged rules had no long-hex rule at all; a run after a letter, a digit or an underscore is hidden like any other.
  { name: "hex-after-letter", parts: ["x", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"], secrets: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"], main: "xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", must: true },
  { name: "hex-after-digit-word", parts: ["id9", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"], secrets: ["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"], main: "id9bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", must: true },
  { name: "hex-after-underscore", parts: ["sig_", "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"], secrets: ["cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"], main: "sig_cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", must: true },
  // An at sign inside the user part: the last one before the end of the authority ends it.
  { name: "at-in-user-part", parts: ["see https://", "user@mail.test", ":", "QQQQQQQQQQQQQQQQQQQQ", "@host.test/x done"], secrets: ["QQQQQQQQQQQQQQQQQQQQ"], main: "see [redacted:basic-auth-url] done", must: true },
  { name: "two-at-before-path", parts: ["https://a@b:", "QQQQQQQQQQQQQQQQQQQQ", "@c@host.test/p tail"], secrets: ["QQQQQQQQQQQQQQQQQQQQ"], main: "[redacted:basic-auth-url] tail", must: true },
];

describe('orchestrator redaction limits and removed characters', () => {
  it('replaces the run when the URL search window ends at its limit, keeps the prose and reports truncated', () => {
    const user = '%41'.repeat(1700);
    const result = redactOrchestratorText(
      ['before https://', user, ':', 'pass1234', '@host.test/x after'].join(''),
      100_000,
    );
    expect(result.text).toBe('before [redacted:basic-auth-url] after');
    expect(result.truncated).toBe(true);

    const harmless = redactOrchestratorText(`see https://${'h'.repeat(5000)} and next`, 100_000);
    expect(harmless.text).toBe('see [redacted:basic-auth-url] and next');
    expect(harmless.truncated).toBe(true);

    const short = redactOrchestratorText('see https://host.test/docs/page and next', 100_000);
    expect(short.text).toBe('see https://host.test/docs/page and next');
    expect(short.truncated).toBe(false);
  });

  it('keeps a credential-free URL longer than the search window unchanged', () => {
    // Finding 2 red-first: a credential-free URL > 4096 chars after ://
    // with an authority delimiter before any user-info colon must stay
    // unchanged. Percent-encoded characters keep the blob regex from
    // incidentally matching a long run.
    const pathChars = '%41'.repeat(2050);
    const result = redactOrchestratorText(
      `see https://example.test/${pathChars} and next`,
      100_000,
    );
    expect(result.text).toBe(`see https://example.test/${pathChars} and next`);
    expect(result.redactions).toBe(0);
    expect(result.truncated).toBe(false);
  });

  it('redacts an overlong user-info/authority URL with no delimiter before the search limit', () => {
    // Finding 2 guard: a URL whose authority section exceeds the 4096
    // search window without an authority delimiter must still fail closed.
    const userChars = '%42'.repeat(1700);
    const result = redactOrchestratorText(
      `before https://${userChars}:s3cret@host.test/x after`,
      100_000,
    );
    expect(result.text).toContain('[redacted:basic-auth-url]');
    expect(result.text).not.toContain('s3cret');
    expect(result.truncated).toBe(true);
  });

  it('stays linear when many URL markers sit inside one long run', () => {
    const run = 'https://'.repeat(3000) + 'x'.repeat(5000);
    const started = Date.now();
    const result = redactOrchestratorText(run, 1_000_000);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.truncated).toBe(true);
  });

  it('removes C1 controls, the soft hyphen and zero-width and direction marks before any rule runs', () => {
    const token = (mark: string): string => `${'gh'}${'p_'}${'A'.repeat(10)}${mark}${'A'.repeat(20)}`;
    for (const code of [0x80, 0x85, 0x9f, 0xad, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2060, 0xfeff]) {
      const result = redactOrchestratorText(`x ${token(String.fromCharCode(code))} y`, 4096);
      expect(result.text, code.toString(16)).toBe('x [redacted:github-token] y');
    }
    // Ordinary text keeps its tab, newline and non-ASCII letters.
    expect(redactOrchestratorText('tab\there\nline é', 4096).text).toBe('tab\there\nline é');
  });
});

describe('orchestrator redaction against the merged rule set', () => {
  it('has at least sixty rows the merged rules hid', () => {
    const hidden = DIFFERENTIAL.filter((row) => row.secrets.every((secret) => !row.main.includes(secret)));
    expect(hidden.length).toBeGreaterThanOrEqual(60);
  });

  it('hides everything the merged rule set hid', () => {
    for (const row of DIFFERENTIAL) {
      const result = redactOrchestratorText(row.parts.join(''), 100_000);
      const mergedHid = row.secrets.every((secret) => !row.main.includes(secret));
      if (!mergedHid && row.must !== true) {
        continue; // a shape the merged rules missed; covered by its own test
      }
      for (const secret of row.secrets) {
        expect(result.text, row.name).not.toContain(secret);
      }
      expect(result.redactions, row.name).toBeGreaterThan(0);
    }
  });
});
