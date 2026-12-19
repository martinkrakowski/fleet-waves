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
];

describe('orchestrator redaction', () => {
  it('redacts every credential-shaped value and never echoes it', () => {
    expect([...new Set(samples.map((sample) => sample.rule))].sort()).toEqual(
      ORCHESTRATOR_REDACTION_RULES.map((rule) => rule.name).sort(),
    );

    for (const sample of samples) {
      const result = redactOrchestratorText(sample.value, 4096);

      expect(result.text).not.toContain(sample.value);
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
    for (const cap of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(redactOrchestratorText('value', cap)).toEqual({
        text: '',
        redactions: 0,
        truncated: true,
      });
    }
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
});
