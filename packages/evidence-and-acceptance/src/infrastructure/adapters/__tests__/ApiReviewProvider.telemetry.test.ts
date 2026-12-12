import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
    const generate = createSdkApiReviewGenerate(
      reviewOptions(model.baseURL, {
        onTelemetry: () => new Promise<void>(() => {}),
      }),
    );

    const started = Date.now();
    const result = await generate(CALL);

    expect(result.object).toEqual(VERDICT);
    expect(Date.now() - started).toBeLessThan(900);
  });

  it('is unaffected by a hook that throws synchronously', async () => {
    const generate = createSdkApiReviewGenerate(
      reviewOptions(model.baseURL, {
        onTelemetry: () => {
          throw new Error('synchronous hook failure');
        },
      }),
    );

    const result = await generate(CALL);

    expect(result.object).toEqual(VERDICT);
    expect(result.readOnly).toBe(true);
  });

  it('is unaffected by a hook that rejects asynchronously', async () => {
    const generate = createSdkApiReviewGenerate(
      reviewOptions(model.baseURL, {
        onTelemetry: async () => {
          throw new Error('asynchronous hook failure');
        },
      }),
    );

    const result = await generate(CALL);

    expect(result.object).toEqual(VERDICT);
    expect(result.readOnly).toBe(true);
  });
});
