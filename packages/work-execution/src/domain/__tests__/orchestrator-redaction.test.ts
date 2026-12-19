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
    const url = `https://example.test/${'Ab3'.repeat(50)}`;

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
