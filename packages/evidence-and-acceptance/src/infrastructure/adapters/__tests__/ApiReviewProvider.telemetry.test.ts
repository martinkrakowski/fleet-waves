import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerTelemetry } from 'ai';
import {
  createSdkApiReviewGenerate,
  type SdkApiReviewGenerateOptions,
  type SdkApiReviewTelemetryEvent,
} from '../ApiReviewProvider.js';

const VERDICT = { result: 'pass', findings: [] };

interface FakeModel {
  readonly baseURL: string;
  readonly requests: number;
  close(): Promise<void>;
}

async function startFakeModel(): Promise<FakeModel> {
  let requests = 0;
  const server: Server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      requests += 1;
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          id: 'chatcmpl-fake',
          object: 'chat.completion',
          created: 0,
          model: 'fake-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: JSON.stringify(VERDICT) },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    get requests() {
      return requests;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function startFakeModelWithResponse(status: number, body: string): Promise<FakeModel> {
  let requests = 0;
  const server: Server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      requests += 1;
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    get requests() {
      return requests;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function reviewOptions(baseURL: string, extra: Partial<SdkApiReviewGenerateOptions> = {}): SdkApiReviewGenerateOptions {
  return {
    baseURL,
    model: 'fake-model',
    schemaEnforcement: 'native-json-schema',
    maxRetries: 0,
    ...extra,
  };
}

const CALL = {
  system: 'review the change',
  prompt: 'diff goes here',
  abortSignal: new AbortController().signal,
};

let model: FakeModel;

beforeEach(async () => {
  model = await startFakeModel();
});

afterEach(async () => {
  globalThis.AI_SDK_TELEMETRY_INTEGRATIONS = undefined;
  await model.close();
});

describe('AI SDK telemetry is explicitly disabled for the review call', () => {
  it('records zero SDK telemetry events with a telemetry integration registered', async () => {
    const recorded: string[] = [];
    const recorder = {
      onStart: () => void recorded.push('onStart'),
      onObjectStepStart: () => void recorded.push('onObjectStepStart'),
      onObjectStepEnd: () => void recorded.push('onObjectStepEnd'),
      onLanguageModelCallStart: () => void recorded.push('onLanguageModelCallStart'),
      onLanguageModelCallEnd: () => void recorded.push('onLanguageModelCallEnd'),
    };
    registerTelemetry(recorder);

    const generate = createSdkApiReviewGenerate(reviewOptions(model.baseURL));
    const result = await generate(CALL);

    expect(result.object).toEqual(VERDICT);
    expect(model.requests).toBe(1);
    expect(recorded).toEqual([]);
  });
});

describe('onTelemetry hook is fire-and-forget and bounded', () => {
  it('delivers only the allow-listed outcome event to the hook', async () => {
    const events: SdkApiReviewTelemetryEvent[] = [];
    const generate = createSdkApiReviewGenerate(
      reviewOptions(model.baseURL, {
        onTelemetry: (event) => {
          events.push(event);
        },
      }),
    );

    await generate(CALL);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ model: 'fake-model', outcome: 'ok' });
    const allowed = ['model', 'outcome', 'wallSeconds', 'inputTokens', 'outputTokens'];
    expect(Object.keys(events[0]!).every((key) => allowed.includes(key))).toBe(true);
  });

  it('lets the caller resume before slow synchronous hook work runs', async () => {
    let hookFinished = false;
    const generate = createSdkApiReviewGenerate(
      reviewOptions(model.baseURL, {
        onTelemetry: () => {
          // Slow but finite synchronous work, as a blocking write would be.
          const start = Date.now();
          while (Date.now() - start < 150) {
            // spin
          }
          hookFinished = true;
        },
      }),
    );

    const pending = generate(CALL);
    await pending;
    // The caller resumes in a microtask when the review settles; the hook is
    // scheduled in a macrotask, so it must not have run yet.
    expect(hookFinished).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hookFinished).toBe(true);
  });

  it('resolves promptly when the hook never settles', async () => {
    let hookStarted = false;
    const generate = createSdkApiReviewGenerate(
      reviewOptions(model.baseURL, {
        onTelemetry: () => {
          hookStarted = true;
          return new Promise<void>(() => {});
        },
      }),
    );

    const result = await generate(CALL);

    expect(result.object).toEqual(VERDICT);
    // The review was over before the hook began, so it waited neither for the hook nor for the hook's deadline.
    expect(hookStarted).toBe(false);
    await vi.waitFor(() => expect(hookStarted).toBe(true));
  });

  it('is unaffected by a hook that throws synchronously', async () => {
    let hookCalled = false;
    const generate = createSdkApiReviewGenerate(
      reviewOptions(model.baseURL, {
        onTelemetry: () => {
          hookCalled = true;
          throw new Error('synchronous hook failure');
        },
      }),
    );

    const result = await generate(CALL);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(hookCalled).toBe(true);
    expect(result.object).toEqual(VERDICT);
    expect(result.readOnly).toBe(true);
  });

  it('is unaffected by a hook that rejects asynchronously', async () => {
    let hookCalled = false;
    const generate = createSdkApiReviewGenerate(
      reviewOptions(model.baseURL, {
        onTelemetry: async () => {
          hookCalled = true;
          throw new Error('asynchronous hook failure');
        },
      }),
    );

    const result = await generate(CALL);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await Promise.resolve();

    expect(hookCalled).toBe(true);
    expect(result.object).toEqual(VERDICT);
    expect(result.readOnly).toBe(true);
  });

  it('delivers the no-object outcome event when the provider reply cannot be parsed as an object', async () => {
    const malformed = await startFakeModelWithResponse(
      200,
      JSON.stringify({
        id: 'chatcmpl-fake',
        object: 'chat.completion',
        created: 0,
        model: 'fake-model',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'not valid json' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }),
    );
    try {
      const events: SdkApiReviewTelemetryEvent[] = [];
      const generate = createSdkApiReviewGenerate(
        reviewOptions(malformed.baseURL, {
          onTelemetry: (event) => {
            events.push(event);
          },
        }),
      );

      const result = await generate(CALL);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(result).toEqual({
        object: undefined,
        noObject: true,
        noObjectChars: 14,
        finishReason: 'stop',
        usage: { inputTokens: 3, outputTokens: 2 },
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ model: 'fake-model', outcome: 'no-object' });
      expect(typeof events[0]!.wallSeconds).toBe('number');
      expect(events[0]).toMatchObject({ inputTokens: 3, outputTokens: 2 });
      const allowed = ['model', 'outcome', 'wallSeconds', 'inputTokens', 'outputTokens'];
      expect(Object.keys(events[0]!).every((key) => allowed.includes(key))).toBe(true);
    } finally {
      await malformed.close();
    }
  });

  it('delivers the error outcome event and rethrows when the provider call fails', async () => {
    const failing = await startFakeModelWithResponse(500, 'internal server error');
    try {
      const events: SdkApiReviewTelemetryEvent[] = [];
      const generate = createSdkApiReviewGenerate(
        reviewOptions(failing.baseURL, {
          onTelemetry: (event) => {
            events.push(event);
          },
        }),
      );

      await expect(generate(CALL)).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ model: 'fake-model', outcome: 'error' });
      expect(typeof events[0]!.wallSeconds).toBe('number');
      expect(events[0]).not.toHaveProperty('inputTokens');
      expect(events[0]).not.toHaveProperty('outputTokens');
      const allowed = ['model', 'outcome', 'wallSeconds', 'inputTokens', 'outputTokens'];
      expect(Object.keys(events[0]!).every((key) => allowed.includes(key))).toBe(true);
    } finally {
      await failing.close();
    }
  });

  it('calls unref on the 0 ms telemetry timer while still delivering the event', async () => {
    const events: SdkApiReviewTelemetryEvent[] = [];
    let zeroMsUnrefCalls = 0;
    const realSetTimeout = globalThis.setTimeout;
    const generate = createSdkApiReviewGenerate(
      reviewOptions(model.baseURL, {
        onTelemetry: (event) => {
          events.push(event);
        },
      }),
    );

    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const timer = realSetTimeout(callback, delay, ...args);
      if (delay === 0) {
        const realUnref = timer.unref.bind(timer);
        timer.unref = () => {
          zeroMsUnrefCalls += 1;
          return realUnref();
        };
      }
      return timer;
    }) as typeof setTimeout);
    try {
      await generate(CALL);
    } finally {
      spy.mockRestore();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(zeroMsUnrefCalls).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ model: 'fake-model', outcome: 'ok' });
  });
});

function completion(content: string, finishReason: string, usage?: Record<string, number>): string {
  return JSON.stringify({
    id: 'chatcmpl-fake',
    object: 'chat.completion',
    created: 0,
    model: 'fake-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finishReason }],
    ...(usage === undefined ? {} : { usage }),
  });
}

describe('the finish reason and token counts of an answer', () => {
  it('hands over the finish reason of a readable answer', async () => {
    const result = await createSdkApiReviewGenerate(reviewOptions(model.baseURL))(CALL);

    expect(result.object).toEqual(VERDICT);
    expect(result.finishReason).toBe('stop');
    expect(result.usage).toEqual({ inputTokens: 3, outputTokens: 2 });
  });

  it('hands over the finish reason and the usage of an answer without an object', async () => {
    const cut = await startFakeModelWithResponse(
      200,
      completion('{"result":', 'length', { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }),
    );
    try {
      const events: SdkApiReviewTelemetryEvent[] = [];
      const result = await createSdkApiReviewGenerate(
        reviewOptions(cut.baseURL, { onTelemetry: (event) => void events.push(event) }),
      )(CALL);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(result.noObject).toBe(true);
      expect(result.finishReason).toBe('length');
      expect(result.usage).toEqual({ inputTokens: 11, outputTokens: 7 });
      expect(events[0]).toMatchObject({ outcome: 'no-object', inputTokens: 11, outputTokens: 7 });
    } finally {
      await cut.close();
    }
  });

  it('leaves out token counts that the provider did not report', async () => {
    const bare = await startFakeModelWithResponse(200, completion('not valid json', 'stop'));
    try {
      const events: SdkApiReviewTelemetryEvent[] = [];
      const result = await createSdkApiReviewGenerate(
        reviewOptions(bare.baseURL, { onTelemetry: (event) => void events.push(event) }),
      )(CALL);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(result.noObject).toBe(true);
      expect(result).not.toHaveProperty('usage');
      expect(events).toHaveLength(1);
      expect(events[0]).not.toHaveProperty('inputTokens');
      expect(events[0]).not.toHaveProperty('outputTokens');
    } finally {
      await bare.close();
    }
  });
});
