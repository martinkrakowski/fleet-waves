import { describe, expect, it } from 'vitest';

import { ConsultPeerUseCase } from './ConsultPeerUseCase.use-case.js';
import { PublishPeerTriggerUseCase } from './PublishPeerTriggerUseCase.use-case.js';
import { PullPeerMessagesUseCase } from './PullPeerMessagesUseCase.use-case.js';
import { SendPeerMessageUseCase } from './SendPeerMessageUseCase.use-case.js';

function invoke(instance: object, method: string, input: unknown): Promise<unknown> {
  const fn = (instance as Record<string, unknown>)[method];
  if (typeof fn !== 'function') throw new Error(`missing method: ${method}`);
  return (fn as (i: unknown) => Promise<unknown>)(input);
}

const CASES: ReadonlyArray<{
  readonly name: string;
  readonly method: 'sendPeerMessage' | 'pullPeerMessages' | 'consultPeer' | 'publishPeerTrigger';
  readonly className: string;
  readonly make: () => object;
}> = [
  { name: 'SendPeerMessageUseCase', method: 'sendPeerMessage', className: 'SendPeerMessageUseCase', make: () => new SendPeerMessageUseCase() },
  { name: 'PullPeerMessagesUseCase', method: 'pullPeerMessages', className: 'PullPeerMessagesUseCase', make: () => new PullPeerMessagesUseCase() },
  { name: 'ConsultPeerUseCase', method: 'consultPeer', className: 'ConsultPeerUseCase', make: () => new ConsultPeerUseCase() },
  { name: 'PublishPeerTriggerUseCase', method: 'publishPeerTrigger', className: 'PublishPeerTriggerUseCase', make: () => new PublishPeerTriggerUseCase() },
];

const INPUTS: ReadonlyArray<unknown> = [null, undefined, 0, 'x', [], {}];

describe('peer bus use-case scaffolds', () => {
  it('peer use cases throw not-implemented and never report success', async () => {
    for (const c of CASES) {
      for (const input of INPUTS) {
        await expect(invoke(c.make(), c.method, input)).rejects.toThrow(
          new Error(`Not implemented: ${c.className}`),
        );
      }
    }
  });

  it('peer use cases never invoke hostile getters or Proxy traps before throwing', async () => {
    const hostile = { get hostile() { throw new Error('getter invoked'); } };

    for (const c of CASES) {
      await expect(invoke(c.make(), c.method, hostile)).rejects.toThrow(
        new Error(`Not implemented: ${c.className}`),
      );

      let traps = 0;
      const proxied = new Proxy(
        { marker: true },
        {
          get(target, prop) {
            traps += 1;
            return Reflect.get(target, prop);
          },
          getPrototypeOf() {
            traps += 1;
            return null;
          },
          getOwnPropertyDescriptor(target, prop) {
            traps += 1;
            return Reflect.getOwnPropertyDescriptor(target, prop);
          },
          ownKeys() {
            traps += 1;
            return Reflect.ownKeys({});
          },
          has(target, prop) {
            traps += 1;
            return Reflect.has(target, prop);
          },
        },
      );

      await expect(invoke(c.make(), c.method, proxied)).rejects.toThrow(
        new Error(`Not implemented: ${c.className}`),
      );
      expect(traps).toBe(0);
    }
  });
});
