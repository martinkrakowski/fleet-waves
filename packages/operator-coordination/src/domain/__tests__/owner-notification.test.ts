import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  OWNER_NOTIFICATION_TRIGGERS,
  LocalDesktopNotificationAdapter,
  NotifyOwnerUseCase,
  isOwnerNotificationId,
  isOwnerNotificationTrigger,
  ownerNotificationRateLimitKey,
  ownerNotificationText,
} from '@fleet/operator-coordination';
import type { OwnerNotificationDeliveryPort } from '@fleet/operator-coordination';
import type { DesktopNotificationRunner } from '@fleet/operator-coordination';

/** A delivery stub that records every message it is handed. */
function recordingDelivery(): {
  delivery: OwnerNotificationDeliveryPort;
  messages: { title: string; body: string }[];
} {
  const messages: { title: string; body: string }[] = [];
  return {
    messages,
    delivery: {
      async deliverOwnerNotification(message) {
        messages.push(message);
        return { outcome: 'delivered' };
      },
    },
  };
}

/** An id slug the pattern accepts; the templates substitute it verbatim. */
const ID = 'a1.2-x_Y';

describe('owner notification text renders fixed templates only (E4-1, O10)', () => {
  const EXPECTED: Record<string, string> = {
    'attempt-ended': `Attempt ${ID} ended: collect is available`,
    'attempt-blocked': `Attempt ${ID} blocked: owner attention is needed`,
    'question-asked': `Owner question ${ID} asked: an answer is needed`,
    'acceptance-blocker': `Acceptance ${ID} blocked: a blocker was recorded`,
    'request-claimed': `Request ${ID} claimed: an orchestrator is handling it`,
    'request-dispatched': `Request ${ID} dispatched: lane started`,
    'request-refused': `Request ${ID} refused: orchestrator declined`,
    'request-deferred': `Request ${ID} deferred: will retry later`,
    'request-stalled': `Request ${ID} stalled: two claims expired`,
  };

  /** All nine triggers: the four E4-1 triggers plus the five O10 request triggers. */
  const ALL_TRIGGERS = [
    'attempt-ended',
    'attempt-blocked',
    'question-asked',
    'acceptance-blocker',
    'request-claimed',
    'request-dispatched',
    'request-refused',
    'request-deferred',
    'request-stalled',
  ] as const;

  it('each trigger renders its fixed words and the id slug and nothing else', () => {
    // Membership, not a count: the trigger list is closed by the guards test.
    for (const trigger of ALL_TRIGGERS) {
      expect(OWNER_NOTIFICATION_TRIGGERS).toContain(trigger);
    }
    for (const trigger of OWNER_NOTIFICATION_TRIGGERS) {
      const text = ownerNotificationText(trigger, ID);
      expect(text).toBe(EXPECTED[trigger]);
      // The text names the trigger's fixed words and the id; it never
      // carries a path, a brief excerpt or lane output.
      expect(text).not.toContain('/');
      expect(text).not.toContain('\\');
      expect(text).not.toContain('srv');
      // The dispatch template's fixed words name the lane (a kind, not lane
      // output), so the "no lane output" wording check applies to the rest.
      if (trigger !== 'request-dispatched') {
        expect(text).not.toContain('lane');
      }
      expect(text.endsWith(`ended: collect is available`)).toBe(trigger === 'attempt-ended');
    }
  });

  it('every trigger passes isOwnerNotificationTrigger and each unknown slug does not', () => {
    for (const trigger of ALL_TRIGGERS) {
      expect(isOwnerNotificationTrigger(trigger)).toBe(true);
    }
    for (const bad of ['request-claim', 'attempt-end', '', 'REQUEST-CLAIMED', null, undefined, 5]) {
      expect(isOwnerNotificationTrigger(bad)).toBe(false);
    }
  });

  it('the rate-limit key separates distinct triggers for the same request id', () => {
    expect(ownerNotificationRateLimitKey('request-claimed', ID)).toBe(`request-claimed:${ID}`);
    expect(ownerNotificationRateLimitKey('request-dispatched', ID)).toBe(`request-dispatched:${ID}`);
    expect(ownerNotificationRateLimitKey('request-claimed', ID)).not.toBe(
      ownerNotificationRateLimitKey('request-dispatched', ID),
    );
    expect(ownerNotificationRateLimitKey('request-refused', ID)).not.toBe(
      ownerNotificationRateLimitKey('request-stalled', ID),
    );
  });

  it('hostile and non-slug inputs return false from the guards without throwing', () => {
    const hostile: unknown[] = [
      null,
      undefined,
      7,
      true,
      ['attempt-ended'],
      Object.assign([/* hole below */]) as unknown[],
      { 0: 'attempt-ended', length: 1 },
      { length: 1e9 },
      '__proto__',
      'a'.repeat(129),
      'a/b',
      'a b',
      'attempt-ended\n',
      new Proxy({}, {}),
    ];
    // An array with a hole.
    const withHole: unknown[] = ['attempt-ended'];
    delete withHole[0];
    hostile[5] = withHole;
    // An object whose property reads throw.
    const getterTrap = new Proxy({}, {
      get() {
        throw new Error('getter refused');
      },
    });
    hostile.push(getterTrap);
    for (const value of hostile) {
      expect(() => isOwnerNotificationTrigger(value)).not.toThrow();
      expect(() => isOwnerNotificationId(value)).not.toThrow();
      expect(isOwnerNotificationTrigger(value)).toBe(false);
      expect(isOwnerNotificationId(value)).toBe(false);
    }
  });

  it('the id is substituted verbatim and the template carries no other interpolation', () => {
    for (const id of ['a1.2-x_Y', 'X_9z.-k', `x${'y'.repeat(127)}`]) {
      const text = ownerNotificationText('attempt-ended', id);
      expect(text.startsWith(`Attempt ${id} `)).toBe(true);
      expect(text.endsWith('ended: collect is available')).toBe(true);
      expect(text).not.toContain('{');
    }
  });
});

describe('NotifyOwnerUseCase refusals (E4-1)', () => {
  it('unconfigured throws the 501 boundary error', async () => {
    await expect(new NotifyOwnerUseCase().execute({})).rejects.toThrow(
      'Not implemented: NotifyOwnerUseCase',
    );
  });

  it('a null, primitive or non-object request is refused', async () => {
    const { delivery } = recordingDelivery();
    const useCase = new NotifyOwnerUseCase({ isProxy: types.isProxy, delivery, notificationsEnabled: true });
    for (const input of [null, 5, 'request', true, () => 'x']) {
      expect(await useCase.execute(input)).toEqual({
        outcome: 'refused',
        reason: 'a notification request must be an object',
      });
    }
  });

  it('an unknown trigger is refused', async () => {
    const { delivery, messages } = recordingDelivery();
    const useCase = new NotifyOwnerUseCase({ isProxy: types.isProxy, delivery, notificationsEnabled: true });
    for (const trigger of [undefined, null, '', 'attempt-block', 5, []]) {
      expect(
        await useCase.execute({ ...(trigger === undefined ? {} : { trigger }), id: ID } as never),
      ).toEqual({
        outcome: 'refused',
        reason: 'the notification trigger is not one of the known triggers',
      });
    }
    // Delivery is never asked for a request it cannot validate.
    expect(messages).toHaveLength(0);
  });

  it('an invalid id is refused', async () => {
    const { delivery, messages } = recordingDelivery();
    const useCase = new NotifyOwnerUseCase({ isProxy: types.isProxy, delivery, notificationsEnabled: true });
    for (const id of [
      undefined,
      null,
      '',
      'a/b',
      'a b',
      'a\tb',
      `x${'y'.repeat(128)}`,
      5,
      {},
      '.lead-dot',
      '-lead-dash',
    ]) {
      expect(
        await useCase.execute({ trigger: 'attempt-ended', ...(id === undefined ? {} : { id }) } as never),
      ).toEqual({
        outcome: 'refused',
        reason: 'the notification id is not an id slug',
      });
    }
    expect(messages).toHaveLength(0);
  });
});

describe('NotifyOwnerUseCase hostile request shapes (E4-1)', () => {
  function configured(): { useCase: NotifyOwnerUseCase; messages: { title: string; body: string }[] } {
    const { delivery, messages } = recordingDelivery();
    return {
      useCase: new NotifyOwnerUseCase({ isProxy: types.isProxy, delivery, notificationsEnabled: true }),
      messages,
    };
  }
  const refusedShape = {
    outcome: 'refused',
    reason: 'a notification request must be an object',
  };

  it('a transparent Proxy request is refused and its traps never run', async () => {
    const { useCase, messages } = configured();
    let trapRuns = 0;
    const handler: ProxyHandler<object> = {
      get(target, key, receiver) {
        trapRuns += 1;
        return Reflect.get(target, key, receiver);
      },
      getOwnPropertyDescriptor(target, key) {
        trapRuns += 1;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
      ownKeys(target) {
        trapRuns += 1;
        return Reflect.ownKeys(target);
      },
    };
    const proxy = new Proxy({ trigger: 'attempt-ended', id: ID }, handler);
    expect(await useCase.execute(proxy)).toEqual(refusedShape);
    expect(trapRuns).toBe(0);
    expect(messages).toHaveLength(0);
  });

  it('a throwing Proxy request is refused rather than thrown', async () => {
    const { useCase, messages } = configured();
    const proxy = new Proxy({}, {
      get() {
        throw new Error('trap');
      },
      ownKeys() {
        throw new Error('trap');
      },
    });
    expect(await useCase.execute(proxy)).toEqual(refusedShape);
    expect(messages).toHaveLength(0);
  });

  it('a request whose trigger or id is a getter is refused and the getter never runs', async () => {
    const { useCase, messages } = configured();
    let getterRuns = 0;
    const withTrigger = { id: ID };
    Object.defineProperty(withTrigger, 'trigger', {
      enumerable: true,
      get() {
        getterRuns += 1;
        return 'attempt-ended';
      },
    });
    const withId = { trigger: 'attempt-ended' };
    Object.defineProperty(withId, 'id', {
      enumerable: true,
      get() {
        getterRuns += 1;
        return ID;
      },
    });
    expect(await useCase.execute(withTrigger)).toEqual(refusedShape);
    expect(await useCase.execute(withId)).toEqual(refusedShape);
    expect(getterRuns).toBe(0);
    expect(messages).toHaveLength(0);
  });

  it('an array request and an oversized request are refused', async () => {
    const { useCase, messages } = configured();
    expect(await useCase.execute([{ trigger: 'attempt-ended', id: ID }])).toEqual(refusedShape);
    const wide: Record<string, unknown> = { trigger: 'attempt-ended', id: ID };
    for (let index = 0; index < 64; index += 1) {
      wide[`extra${index}`] = index;
    }
    expect(await useCase.execute(wide)).toEqual(refusedShape);
    expect(messages).toHaveLength(0);
  });

  it('an array-like request with an own length is refused', async () => {
    const { useCase, messages } = configured();
    expect(
      await useCase.execute({ trigger: 'attempt-ended', id: ID, length: 1 }),
    ).toEqual(refusedShape);
    expect(messages).toHaveLength(0);
  });

  it('a plain request still delivers once the hostile shapes are refused', async () => {
    const { useCase, messages } = configured();
    expect(await useCase.execute({ trigger: 'attempt-ended', id: ID })).toMatchObject({
      outcome: 'notified',
    });
    expect(messages).toHaveLength(1);
  });
});

describe('NotifyOwnerUseCase suppression (E4-1)', () => {
  it('notificationsEnabled false suppresses and never calls delivery', async () => {
    const { delivery, messages } = recordingDelivery();
    const useCase = new NotifyOwnerUseCase({ isProxy: types.isProxy, delivery, notificationsEnabled: false });
    expect(
      await useCase.execute({ trigger: 'attempt-ended', id: ID }),
    ).toEqual({ outcome: 'suppressed', reason: 'notifications-disabled' });
    expect(messages).toHaveLength(0);
  });

  it('the same (trigger, id) twice rate limits the second', async () => {
    const { delivery } = recordingDelivery();
    const useCase = new NotifyOwnerUseCase({ isProxy: types.isProxy, delivery, notificationsEnabled: true });
    const first = await useCase.execute({ trigger: 'attempt-blocked', id: ID });
    expect(first).toMatchObject({ outcome: 'notified' });
    expect(
      await useCase.execute({ trigger: 'attempt-blocked', id: ID }),
    ).toEqual({ outcome: 'suppressed', reason: 'rate-limited' });
  });

  it('the same id with a different trigger delivers both', async () => {
    const { delivery, messages } = recordingDelivery();
    const useCase = new NotifyOwnerUseCase({ isProxy: types.isProxy, delivery, notificationsEnabled: true });
    expect(
      await useCase.execute({ trigger: 'attempt-blocked', id: ID }),
    ).toMatchObject({ outcome: 'notified' });
    expect(
      await useCase.execute({ trigger: 'attempt-ended', id: ID }),
    ).toMatchObject({ outcome: 'notified' });
    expect(messages).toHaveLength(2);
  });
});

describe('NotifyOwnerUseCase delivery unavailability (E4-1)', () => {
  it('an unavailable receipt is suppressed and not remembered', async () => {
    const delivery: OwnerNotificationDeliveryPort = {
      async deliverOwnerNotification() {
        return { outcome: 'unavailable', reason: 'desktop notifications need macOS' };
      },
    };
    const useCase = new NotifyOwnerUseCase({ isProxy: types.isProxy, delivery, notificationsEnabled: true });
    expect(
      await useCase.execute({ trigger: 'attempt-ended', id: ID }),
    ).toEqual({ outcome: 'suppressed', reason: 'delivery-unavailable' });
    // A later retry is not rate limited: the unavailable key is remembered
    // by nothing.
    expect(
      await useCase.execute({ trigger: 'attempt-ended', id: ID }),
    ).toEqual({ outcome: 'suppressed', reason: 'delivery-unavailable' });
  });

  it('a throwing delivery is suppressed and not remembered', async () => {
    const delivery: OwnerNotificationDeliveryPort = {
      async deliverOwnerNotification() {
        throw new Error('delivery failed');
      },
    };
    const useCase = new NotifyOwnerUseCase({ isProxy: types.isProxy, delivery, notificationsEnabled: true });
    expect(
      await useCase.execute({ trigger: 'attempt-ended', id: ID }),
    ).toEqual({ outcome: 'suppressed', reason: 'delivery-unavailable' });
  });
});

describe('LocalDesktopNotificationAdapter (E4-1 coverage)', () => {
  it('a non-macOS platform is unavailable without invoking run', async () => {
    let runCalls = 0;
    const run: DesktopNotificationRunner = async () => {
      runCalls += 1;
      return { exitCode: 0 };
    };
    const adapter = new LocalDesktopNotificationAdapter({ run, platform: 'linux' });
    expect(await adapter.deliverOwnerNotification({ title: 'Fleet', body: ID })).toEqual({
      outcome: 'unavailable',
      reason: 'desktop notifications need macOS',
    });
    expect(runCalls).toBe(0);
  });

  it('a non-zero exit code is unavailable', async () => {
    const run: DesktopNotificationRunner = async () => ({ exitCode: 1 });
    const adapter = new LocalDesktopNotificationAdapter({ run, platform: 'darwin' });
    expect(await adapter.deliverOwnerNotification({ title: 'Fleet', body: ID })).toEqual({
      outcome: 'unavailable',
      reason: 'the desktop notification call did not succeed',
    });
  });

  it('a spawn error with a null exit code is unavailable', async () => {
    const run: DesktopNotificationRunner = async () => ({ exitCode: null, error: 'spawn failed' });
    const adapter = new LocalDesktopNotificationAdapter({ run, platform: 'darwin' });
    expect(await adapter.deliverOwnerNotification({ title: 'Fleet', body: ID })).toEqual({
      outcome: 'unavailable',
      reason: 'the desktop notification call did not succeed',
    });
  });

  it('a rejecting runner is unavailable', async () => {
    const run: DesktopNotificationRunner = async () => {
      throw new Error('rejected');
    };
    const adapter = new LocalDesktopNotificationAdapter({ run, platform: 'darwin' });
    expect(await adapter.deliverOwnerNotification({ title: 'Fleet', body: ID })).toEqual({
      outcome: 'unavailable',
      reason: 'the desktop notification call did not succeed',
    });
  });

  it('a zero exit code delivers with the message as separate argv words', async () => {
    let seen: { file: string; args: readonly string[] } | undefined;
    const run: DesktopNotificationRunner = async (file, args) => {
      seen = { file, args };
      return { exitCode: 0 };
    };
    const adapter = new LocalDesktopNotificationAdapter({ run, platform: 'darwin' });
    expect(
      await adapter.deliverOwnerNotification({ title: 'Fleet', body: `Attempt ${ID} ended` }),
    ).toEqual({ outcome: 'delivered' });
    // The body and title are the last two argv words: nothing is
    // interpolated into an AppleScript source string.
    expect(seen?.args.at(-2)).toBe(`Attempt ${ID} ended`);
    expect(seen?.args.at(-1)).toBe('Fleet');
  });
});
