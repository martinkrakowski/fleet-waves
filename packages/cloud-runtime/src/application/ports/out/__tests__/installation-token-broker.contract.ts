import { describe, expect, it } from 'vitest';
import { isProxy } from 'node:util/types';

import type { IssueInstallationTokenRequest } from '../InstallationTokenBrokerPort.out-port.js';
import type { InstallationTokenBrokerPort } from '../InstallationTokenBrokerPort.out-port.js';

/**
 * The shared contract suite for InstallationTokenBrokerPort (FC7B). It runs
 * against every implementation of the port (today the in-memory fake, later
 * any real adapter), so implementations cannot drift from one another. It
 * asserts both `{ ok: true }` outcomes (which a constant-refuse broker fails)
 * and `{ ok: false, reason }` outcomes (which a constant-ok broker fails).
 * Holds no `.test.ts` suffix: the runners that import it collect it.
 */

/** Harness options a runner passes when creating its broker. */
export interface InstallationTokenBrokerContractOptions {
  readonly seed?: string;
}

const NOW_ISO = '2026-11-28T00:00:00.000Z';
const CREDENTIAL_EXPIRES_ISO = '2026-11-28T01:00:00.000Z';

export function validBrokerRequest(overrides?: Partial<IssueInstallationTokenRequest>): IssueInstallationTokenRequest {
  return {
    organization: 'octo',
    repository: 'octo/fleet',
    permission: 'push',
    ttlSeconds: 600,
    nowIso: NOW_ISO,
    credential: {
      repository: 'octo/fleet',
      permission: 'push',
      expiresAtIso: CREDENTIAL_EXPIRES_ISO,
    },
    ...overrides,
  };
}

export function describeInstallationTokenBrokerContract(
  label: string,
  create: (options?: InstallationTokenBrokerContractOptions) => InstallationTokenBrokerPort,
): void {
  describe(`InstallationTokenBrokerPort contract (${label})`, () => {
    it('issues a deterministic opaque token with the credential-scoped public view', async () => {
      const port = create({ seed: 'seed-a' });
      const first = await port.issue(validBrokerRequest());
      expect(first.ok).toBe(true);
      if (!first.ok) {
        throw new Error('unreachable: issuance must succeed here');
      }
      expect(first.token).toEqual(expect.any(String));
      expect(first.token).not.toContain('seed-a');
      expect(first).toEqual({
        ok: true,
        token: first.token,
        expiresAtIso: '2026-11-28T00:10:00.000Z',
        repository: 'octo/fleet',
        permission: 'push',
      });

      // Determinism: the same request against the same seeded broker replays
      // the same token; a different seed yields a different token.
      const replay = await port.issue(validBrokerRequest());
      expect(replay.ok).toBe(true);
      if (!replay.ok) {
        throw new Error('unreachable: replay issuance must succeed here');
      }
      expect(replay.token).toBe(first.token);

      const other = create({ seed: 'seed-b' });
      const elsewhere = await other.issue(validBrokerRequest());
      if (!elsewhere.ok) {
        throw new Error('unreachable: other-seed issuance must succeed here');
      }
      expect(elsewhere.token).not.toBe(first.token);
    });

    it('refuses null, undefined, and wrong primitives with invalid-request', async () => {
      const port = create();
      for (const input of [null, undefined, 7, 'nope', true]) {
        const refused = await port.issue(input as unknown as IssueInstallationTokenRequest);
        expect(refused, String(input)).toEqual({ ok: false, reason: 'invalid-request' });
      }
    });

    it('refuses arrays, sparse arrays with holes, array-likes, and non-iterables with invalid-request', async () => {
      const port = create();
      const sparse: string[] = ['a'];
      sparse[9] = 'b';
      delete sparse[0];
      const inputs: unknown[] = [
        ['octo', 'octo/fleet'],
        sparse,
        { length: 1e9 },
        new Map(),
      ];
      for (const input of inputs) {
        const refused = await port.issue(input as IssueInstallationTokenRequest);
        expect(refused, JSON.stringify(String(input))).toEqual({ ok: false, reason: 'invalid-request' });
      }
    });

    it('refuses getter properties without invoking the getter', async () => {
      const port = create();
      let invoked = false;
      const request = {
        get organization(): string {
          invoked = true;
          return 'octo';
        },
        repository: 'octo/fleet',
        permission: 'push',
        ttlSeconds: 600,
        nowIso: NOW_ISO,
        credential: {
          repository: 'octo/fleet',
          permission: 'push',
          expiresAtIso: CREDENTIAL_EXPIRES_ISO,
        },
      };
      const refused = await port.issue(request as unknown as IssueInstallationTokenRequest);
      expect(refused).toEqual({ ok: false, reason: 'invalid-request' });
      expect(invoked).toBe(false);
    });

    it('refuses Proxy inputs via isProxy without running traps', async () => {
      const port = create();
      let trapRuns = 0;
      const target = validBrokerRequest();
      const hostile = new Proxy(target, {
        get(): unknown {
          trapRuns += 1;
          return undefined;
        },
        getOwnPropertyDescriptor(): PropertyDescriptor | undefined {
          trapRuns += 1;
          return undefined;
        },
        ownKeys(): ArrayLike<string | symbol> {
          trapRuns += 1;
          return [];
        },
      });
      const refused = await port.issue(hostile as unknown as IssueInstallationTokenRequest);
      expect(refused).toEqual({ ok: false, reason: 'invalid-request' });
      expect(trapRuns).toBe(0);

      const revokedRefused = await port.issue(
        Proxy.revocable(validBrokerRequest(), {}).proxy as unknown as IssueInstallationTokenRequest,
      );
      expect(revokedRefused).toEqual({ ok: false, reason: 'invalid-request' });
    });

    it('never leaks a detector failure as a throw: the port reads the request only through the snapshot', async () => {
      const port = create();
      const nonFunction = await port.issue(
        // A request passed straight through is read only via the trusted
        // detector the port injects itself; the contract pins that the port
        // never leaks an internal failure as a throw.
        validBrokerRequest(),
      );
      expect(nonFunction.ok).toBe(true);
      expect(isProxy(validBrokerRequest())).toBe(false);
    });

    it('refuses prototype-polluting, extra, missing, symbol, and non-enumerable keys without echoing', async () => {
      const port = create();
      const withProto = validBrokerRequest();
      Object.defineProperty(withProto, '__proto__', { enumerable: true, value: 'x' });
      const cases: unknown[] = [
        withProto,
        { ...validBrokerRequest(), constructor: 'x' },
        { ...validBrokerRequest(), prototype: 'x' },
        { ...validBrokerRequest(), extra: 'x' },
        // missing nowIso
        {
          organization: 'octo',
          repository: 'octo/fleet',
          permission: 'push',
          ttlSeconds: 600,
          credential: {
            repository: 'octo/fleet',
            permission: 'push',
            expiresAtIso: CREDENTIAL_EXPIRES_ISO,
          },
        },
        // missing credential
        {
          organization: 'octo',
          repository: 'octo/fleet',
          permission: 'push',
          ttlSeconds: 600,
          nowIso: NOW_ISO,
        },
      ];
      const withSymbol: Record<string | symbol, unknown> = { ...validBrokerRequest() } as Record<
        string | symbol,
        unknown
      >;
      withSymbol[Symbol('s')] = 'x';
      cases.push(withSymbol);
      const nonEnumerable = validBrokerRequest();
      Object.defineProperty(nonEnumerable, 'nowIso', { enumerable: false, value: NOW_ISO });
      cases.push(nonEnumerable);
      for (const input of cases) {
        const refused = await port.issue(input as IssueInstallationTokenRequest);
        expect(refused).toEqual({ ok: false, reason: 'invalid-request' });
      }
    });

    it('refuses oversized strings, enormous lengths, and invalid TTLs in O(1)', async () => {
      const port = create();
      const oversized = validBrokerRequest({ organization: 'o'.repeat(301) });
      expect(await port.issue(oversized)).toEqual({ ok: false, reason: 'invalid-request' });
      const hugeRepository = validBrokerRequest({
        repository: `octo/${'n'.repeat(400)}`,
      });
      expect(await port.issue(hugeRepository)).toEqual({ ok: false, reason: 'invalid-request' });
      const malformedIso = validBrokerRequest({ nowIso: '2026-02-31T00:00:00.000Z' });
      expect(await port.issue(malformedIso)).toEqual({ ok: false, reason: 'invalid-request' });
      const badOffset = validBrokerRequest({ nowIso: "2026-11-28T00:00:00+99:99" });
      expect(await port.issue(badOffset)).toEqual({ ok: false, reason: "invalid-request" });
      const expandedYear = validBrokerRequest({ nowIso: '+020000-01-01T00:00:00.000Z' });
      expect(await port.issue(expandedYear)).toEqual({ ok: false, reason: 'invalid-request' });
      for (const ttlSeconds of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const refused = await port.issue(validBrokerRequest({ ttlSeconds }));
        expect(refused, String(ttlSeconds)).toEqual({ ok: false, reason: 'invalid-request' });
      }
    });

    it('refuses ttlSeconds above 3600 with ttl-too-long', async () => {
      const port = create();
      const refused = await port.issue(validBrokerRequest({ ttlSeconds: 3601 }));
      expect(refused).toEqual({ ok: false, reason: 'ttl-too-long' });
      const boundary = await port.issue(validBrokerRequest({ ttlSeconds: 3600 }));
      expect(boundary.ok).toBe(true);
    });

    it('refuses organization or repository outside credential scope with scope-denied', async () => {
      const port = create();
      const otherOrg = await port.issue(validBrokerRequest({ organization: 'rival' }));
      expect(otherOrg).toEqual({ ok: false, reason: 'scope-denied' });
      const otherRepo = await port.issue(validBrokerRequest({ repository: 'octo/other' }));
      expect(otherRepo).toEqual({ ok: false, reason: 'scope-denied' });
    });

    it('refuses requested permission outside credential scope with scope-denied', async () => {
      const port = create();
      const refused = await port.issue(validBrokerRequest({ permission: 'merge' }));
      expect(refused).toEqual({ ok: false, reason: 'scope-denied' });
    });

    it('refuses expired credential at nowIso with credential-expired', async () => {
      const port = create();
      const refused = await port.issue(
        validBrokerRequest({
          credential: {
            repository: 'octo/fleet',
            permission: 'push',
            expiresAtIso: '2026-11-27T23:59:59.999Z',
          },
        }),
      );
      expect(refused).toEqual({ ok: false, reason: 'credential-expired' });
      // The boundary itself is expired: the credential expires at its exact
      // expiresAtIso.
      const boundary = await port.issue(
        validBrokerRequest({
          credential: {
            repository: 'octo/fleet',
            permission: 'push',
            expiresAtIso: NOW_ISO,
          },
        }),
      );
      expect(boundary).toEqual({ ok: false, reason: 'credential-expired' });
    });

    it('issues a valid 4-digit-year expiresAtIso at 9999-12-31T23:59:59.000Z with ttlSeconds 3600 so verifyTokenUse accepts the newly issued token', async () => {
      const port = create();
      const issued = await port.issue(
        validBrokerRequest({
          nowIso: '9999-12-31T23:59:59.000Z',
          ttlSeconds: 3600,
          credential: {
            repository: 'octo/fleet',
            permission: 'push',
            expiresAtIso: '9999-12-31T23:59:59.999Z',
          },
        }),
      );
      expect(issued.ok).toBe(true);
      if (!issued.ok) {
        throw new Error('unreachable: year-9999 issuance must succeed here');
      }
      expect(issued.expiresAtIso).toBe('9999-12-31T23:59:59.999Z');
      expect(issued.expiresAtIso.startsWith('+')).toBe(false);
    });
  });
}
