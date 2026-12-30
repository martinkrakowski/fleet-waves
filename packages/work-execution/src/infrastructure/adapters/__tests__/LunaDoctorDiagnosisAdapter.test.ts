/**
 * DX2 tests for the diagnosis adapter: the implementer-model refusal happens before any call, the
 * deadline bounds the call, only validated bundle fields reach the prompt, and every failure is a
 * typed outcome that echoes nothing.
 */

import { types } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import { buildDoctorEvidenceBundle, DOCTOR_NEXT_CHECKS } from '../../../domain/invariant-doctor.js';
import {
  createFetchDoctorGenerate,
  DOCTOR_ANSWER_SCHEMA,
  DOCTOR_PROMPT_VERSION,
  LunaDoctorDiagnosisAdapter,
  type DoctorGenerate,
  type DoctorGenerateInput,
} from '../LunaDoctorDiagnosisAdapter.adapter.js';

const NOW_MS = Date.parse('2026-12-02T12:00:00.000Z');
const DEADLINE = '2026-12-02T12:05:00.000Z';
const ANSWER = { category: 'stalled-gate', confidence: 0.7, action: 'DA-resume', nextCheck: 'none', summary: 'Gating runs have no job.' };

function bundle(excerpts: readonly string[] = ['3 runs gating']) {
  const built = buildDoctorEvidenceBundle({ id: 'INV1', observedAt: '2026-12-02T11:59:00.000Z', evidence: excerpts }, types.isProxy);
  if (!built.ok) {
    throw new Error('fixture');
  }
  return built.bundle;
}

const reply = (content: unknown, status = 200) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status });

function adapter(generate: DoctorGenerate, over: Record<string, unknown> = {}) {
  return new LunaDoctorDiagnosisAdapter({
    generate,
    model: 'openrouter/openai/gpt-6-luna',
    implementerModels: ['openrouter/z-ai/glm-5.3-flash'],
    nowMs: () => NOW_MS,
    ...over,
  });
}

describe('LunaDoctorDiagnosisAdapter', () => {
  it('returns the unparsed answer object and sends only the validated bundle fields', async () => {
    const seen: DoctorGenerateInput[] = [];
    const out = await adapter(async (input) => {
      seen.push(input);
      return { object: ANSWER };
    }).diagnose(bundle(), DEADLINE);
    expect(out).toEqual({ outcome: 'answered', answer: ANSWER });
    const prompt = JSON.parse(seen[0].prompt) as Record<string, unknown>;
    expect(Object.keys(prompt).sort()).toEqual([
      'allowedActions',
      'blindDriven',
      'excerpts',
      'invariantId',
      'observedAt',
      'priorFindings',
      'recentVerdicts',
    ]);
    expect(seen[0].system).toContain('DA-resume');
  });

  it('refuses a configured implementer model before making any call', async () => {
    let called = false;
    const out = await adapter(async () => {
      called = true;
      return { object: ANSWER };
    }, { implementerModels: ['openrouter/z-ai/glm-5.3-flash', 'OPENROUTER/openai/gpt-6-luna'] }).diagnose(bundle(), DEADLINE);
    expect(out).toEqual({ outcome: 'unavailable', reasonCode: 'implementer-model-refused' });
    expect(called).toBe(false);
  });

  it('matches implementer models by normalised id: case, provider prefix and variant suffix', async () => {
    for (const listed of ['GPT-6-LUNA', 'openai/gpt-6-luna', 'opencode/gpt-6-luna:free', ' openrouter/openai/gpt-6-luna ']) {
      let called = false;
      const out = await adapter(async () => {
        called = true;
        return { object: ANSWER };
      }, { implementerModels: [listed] }).diagnose(bundle(), DEADLINE);
      expect(out).toEqual({ outcome: 'unavailable', reasonCode: 'implementer-model-refused' });
      expect(called).toBe(false);
    }
  });

  it('does not follow redirects from the proxy', async () => {
    let init: RequestInit | undefined;
    const generate = createFetchDoctorGenerate({
      baseURL: 'http://127.0.0.1:1/v1',
      model: 'm',
      schemaEnforcement: 'json-object',
      fetchImpl: async (_url, i) => {
        init = i as RequestInit;
        return reply('{}');
      },
    });
    await generate({ system: '', prompt: '', abortSignal: new AbortController().signal });
    expect(init?.redirect).toBe('error');
  });

  it('refuses a bad configuration with invalid-config and makes no call', async () => {
    let called = false;
    const generate: DoctorGenerate = async () => {
      called = true;
      return { object: ANSWER };
    };
    for (const over of [{ model: '' }, { model: 'bad model' }, { timeoutMs: 0 }, { implementerModels: 'x' }, { implementerModels: [] }, { implementerModels: undefined }]) {
      expect(await adapter(generate, over).diagnose(bundle(), DEADLINE)).toEqual({ outcome: 'unavailable', reasonCode: 'invalid-config' });
    }
    expect(called).toBe(false);
  });

  it('returns timeout without a call when the deadline has passed', async () => {
    let called = false;
    const out = await adapter(async () => {
      called = true;
      return { object: ANSWER };
    }).diagnose(bundle(), '2026-12-02T11:00:00.000Z');
    expect(out).toEqual({ outcome: 'timeout' });
    expect(called).toBe(false);
  });

  it('returns timeout when the call outlives the deadline through the abort signal', async () => {
    const out = await adapter(
      (input) =>
        new Promise((_resolve, reject) => {
          input.abortSignal.addEventListener('abort', () => reject(input.abortSignal.reason));
        }),
      { timeoutMs: 20 },
    ).diagnose(bundle(), DEADLINE);
    expect(out).toEqual({ outcome: 'timeout' });
  });

  it('bounds the abort signal by the time left to the deadline', async () => {
    let aborted = false;
    await adapter(
      async (input) => {
        aborted = input.abortSignal.aborted;
        return new Promise((resolve) => {
          input.abortSignal.addEventListener('abort', () => resolve({ noObject: true }));
        });
      },
      { nowMs: () => NOW_MS, timeoutMs: 60_000 },
    ).diagnose(bundle(), '2026-12-02T12:00:00.050Z');
    expect(aborted).toBe(false);
  });

  it('refuses transport errors, empty answers and unreadable replies without throwing', async () => {
    expect(await adapter(async () => { throw new Error('boom'); }).diagnose(bundle(), DEADLINE)).toEqual({
      outcome: 'unavailable',
      reasonCode: 'transport-failed',
    });
    for (const generated of [{ noObject: true }, { object: undefined }, { object: null }, { object: {} }, null]) {
      expect(await adapter(async () => generated as never).diagnose(bundle(), DEADLINE)).toEqual({
        outcome: 'unavailable',
        reasonCode: 'empty-answer',
      });
    }
  });

  it('refuses null, undefined, wrong primitives, a non-array excerpt list and a bad deadline', async () => {
    const a = adapter(async () => ({ object: ANSWER }));
    for (const bad of [null, undefined, 1, true, 'x', Symbol('s'), 5n, [], { ...bundle(), excerpts: 'x' }, { ...bundle(), extra: 1 }]) {
      expect(await a.diagnose(bad as never, DEADLINE)).toMatchObject({ outcome: 'unavailable' });
    }
    expect(await a.diagnose(bundle(), 'later')).toEqual({ outcome: 'unavailable', reasonCode: 'invalid-deadline' });
  });

  it('refuses a throwing getter, a Proxy, a sparse array, an array-like, an enormous length and polluting keys', async () => {
    let called = false;
    const a = adapter(async () => {
      called = true;
      return { object: ANSWER };
    });
    const getter: Record<string, unknown> = { ...bundle() };
    Object.defineProperty(getter, 'invariantId', { enumerable: true, get() { throw new Error('boom'); } });
    // eslint-disable-next-line no-sparse-arrays
    const sparse = { ...bundle(), excerpts: [, 'x'] };
    const arrayLike = { ...bundle(), excerpts: { length: 1, 0: 'x' } };
    const huge = { ...bundle(), excerpts: { length: 1e9 } };
    const polluted: Record<string, unknown> = { ...bundle() };
    Object.defineProperty(polluted, '__proto__', { enumerable: true, value: {}, configurable: true });
    for (const bad of [getter, new Proxy({ ...bundle() }, {}), sparse, arrayLike, huge, polluted]) {
      expect(await a.diagnose(bad as never, DEADLINE)).toMatchObject({ outcome: 'unavailable' });
    }
    expect(called).toBe(false);
    expect(await a.diagnose(getter as never, DEADLINE)).toEqual({ outcome: 'unavailable', reasonCode: 'hostile-input' });
  });

  it('never echoes the bundle in a refusal', async () => {
    const out = await adapter(async () => ({ object: ANSWER })).diagnose({ ...bundle(), invariantId: 'secret-sk-aaaaaaaaaaaaaaaaaaaaaaaa' } as never, DEADLINE);
    expect(JSON.stringify(out)).not.toContain('secret-sk');
  });
});

describe('createFetchDoctorGenerate', () => {
  const abortSignal = new AbortController().signal;

  it('posts one chat completion with no Authorization header and the declared response format', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const generate = createFetchDoctorGenerate({
      baseURL: 'http://127.0.0.1:8787/v1/',
      model: 'openrouter/openai/gpt-6-luna',
      schemaEnforcement: 'native-json-schema',
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init: init as RequestInit });
        return reply(JSON.stringify(ANSWER));
      },
    });
    expect(await generate({ system: 's', prompt: 'p', abortSignal })).toEqual({ object: ANSWER });
    expect(calls[0].url).toBe('http://127.0.0.1:8787/v1/chat/completions');
    expect(JSON.stringify(calls[0].init.headers).toLowerCase()).not.toContain('authorization');
    expect(JSON.parse(String(calls[0].init.body)).response_format.type).toBe('json_schema');
  });

  it('uses json-object mode when that is the declared enforcement', async () => {
    let body = '';
    const generate = createFetchDoctorGenerate({
      baseURL: 'https://proxy.example/v1',
      model: 'm',
      schemaEnforcement: 'json-object',
      fetchImpl: async (_url, init) => {
        body = String((init as RequestInit).body);
        return reply('{}');
      },
    });
    await generate({ system: 's', prompt: 'p', abortSignal });
    expect(JSON.parse(body).response_format).toEqual({ type: 'json_object' });
  });

  it('reports non-2xx as a failure and an unreadable or oversized reply as no object', async () => {
    const make = (response: () => Response, maxReplyBytes?: number) =>
      createFetchDoctorGenerate({
        baseURL: 'http://127.0.0.1:1/v1',
        model: 'm',
        schemaEnforcement: 'json-object',
        fetchImpl: async () => response(),
        ...(maxReplyBytes === undefined ? {} : { maxReplyBytes }),
      });
    await expect(make(() => reply('{}', 500))({ system: '', prompt: '', abortSignal })).rejects.toThrow();
    expect(await make(() => reply('not json'))({ system: '', prompt: '', abortSignal })).toEqual({ noObject: true });
    expect(await make(() => reply('[1]'))({ system: '', prompt: '', abortSignal })).toEqual({ noObject: true });
    expect(await make(() => reply(7))({ system: '', prompt: '', abortSignal })).toEqual({ noObject: true });
    expect(await make(() => reply('{}'), 5)({ system: '', prompt: '', abortSignal })).toEqual({ noObject: true });
  });

  it('stops reading an oversized reply at the byte cap instead of buffering it, and counts bytes not characters', async () => {
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new TextEncoder().encode('é'.repeat(64)));
      },
      cancel() {
        cancelled = true;
      },
    });
    const generate = createFetchDoctorGenerate({
      baseURL: 'http://127.0.0.1:1/v1',
      model: 'm',
      schemaEnforcement: 'json-object',
      maxReplyBytes: 1000,
      fetchImpl: async () => new Response(stream, { status: 200 }),
    });
    expect(await generate({ system: '', prompt: '', abortSignal })).toEqual({ noObject: true });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(40);
    const wide = createFetchDoctorGenerate({
      baseURL: 'http://127.0.0.1:1/v1',
      model: 'm',
      schemaEnforcement: 'json-object',
      maxReplyBytes: 100,
      fetchImpl: async () => reply('é'.repeat(60)),
    });
    expect(await wide({ system: '', prompt: '', abortSignal })).toEqual({ noObject: true });
  });

  it('refuses a declared oversized reply and cancels its body without reading a chunk', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(10));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(stream, { status: 200, headers: { 'content-length': '5000' } });
    const generate = createFetchDoctorGenerate({
      baseURL: 'http://127.0.0.1:1/v1',
      model: 'm',
      schemaEnforcement: 'json-object',
      maxReplyBytes: 10,
      fetchImpl: async () => response,
    });
    expect(await generate({ system: '', prompt: '', abortSignal })).toEqual({ noObject: true });
    expect(cancelled).toBe(true);
  });

  it('refuses a base URL that embeds credentials or is not http(s)', async () => {
    for (const baseURL of ['http://user:pass@127.0.0.1/v1', 'file:///etc', 'nonsense']) {
      const generate = createFetchDoctorGenerate({ baseURL, model: 'm', schemaEnforcement: 'json-object', fetchImpl: async () => reply('{}') });
      await expect(generate({ system: '', prompt: '', abortSignal })).rejects.toThrow('invalid-config');
    }
  });

  it('refuses non-loopback http baseURL without calling fetch', async () => {
    const fetchImpl = vi.fn(async () => reply(JSON.stringify(ANSWER)));
    for (const baseURL of ['http://example.com:8080/v1', 'http://10.0.0.5:8080/v1', 'http://localhost.example.com/v1']) {
      const generate = createFetchDoctorGenerate({ baseURL, model: 'm', schemaEnforcement: 'json-object', fetchImpl });
      await expect(generate({ system: '', prompt: '', abortSignal })).rejects.toThrow('invalid-config');
    }
    expect(fetchImpl).toHaveBeenCalledTimes(0);
  });

  it('allows https and loopback http baseURL values', async () => {
    for (const baseURL of ['https://proxy.example.com/v1', 'http://127.0.0.1:4099/v1', 'http://[::1]:4099/v1', 'http://localhost:4099/v1']) {
      const fetchImpl = vi.fn(async () => reply(JSON.stringify(ANSWER)));
      const generate = createFetchDoctorGenerate({ baseURL, model: 'm', schemaEnforcement: 'json-object', fetchImpl });
      expect(await generate({ system: '', prompt: '', abortSignal })).toEqual({ object: ANSWER });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });
});

describe('LunaDoctorDiagnosisAdapter prompt content', () => {
  const seenPrompt = async (b: unknown) => {
    const seen: DoctorGenerateInput[] = [];
    await adapter(async (input) => {
      seen.push(input);
      return { object: ANSWER };
    }).diagnose(b as never, DEADLINE);
    return seen[0];
  };

  it('puts the code-numbered invariant glossary and every action definition in the system prompt', async () => {
    const input = await seenPrompt(bundle());
    for (const id of ['INV1', 'INV2', 'INV3', 'INV4', 'INV5', 'INV6', 'INV7', 'INV8', 'INV9']) {
      expect(input.system).toContain(`${id}: `);
    }
    expect(input.system).toContain('INV7: Checks the driver lease');
    for (const action of ['DA-resume', 'DA-gc', 'DA-orphan-label', 'DA-dup-driver', 'DA-inspect-host', 'none']) {
      expect(input.system).toContain(`${action}: `);
    }
    expect(input.system).toContain('Preconditions:');
    expect(input.system).toContain('stalled-gate');
  });

  it('tells the seat which actions this failure allows, and only none when blind-driven', async () => {
    const normal = JSON.parse((await seenPrompt(bundle())).prompt) as { allowedActions: string[]; blindDriven: boolean };
    expect(normal.blindDriven).toBe(false);
    expect(normal.allowedActions).toEqual(['DA-resume', 'DA-orphan-label', 'DA-inspect-host', 'none']);
    const blind = JSON.parse((await seenPrompt(bundle(['kind:probe-unavailable', 'sentinel-blind']))).prompt) as { allowedActions: string[]; blindDriven: boolean };
    expect(blind.blindDriven).toBe(true);
    expect(blind.allowedActions).toEqual(['none']);
  });

  it('sends the verdict history as codes only and an empty list when there is none', async () => {
    const built = buildDoctorEvidenceBundle(
      { id: 'INV1', observedAt: '2026-12-02T11:59:00.000Z', evidence: ['x'], verdictHistory: ['ok', 'fail', 'fail'] },
      types.isProxy,
    );
    if (!built.ok) throw new Error('fixture');
    expect((JSON.parse((await seenPrompt(built.bundle)).prompt) as { recentVerdicts: string[] }).recentVerdicts).toEqual(['ok', 'fail', 'fail']);
    expect((JSON.parse((await seenPrompt(bundle())).prompt) as { recentVerdicts: string[] }).recentVerdicts).toEqual([]);
  });

  it('accepts a full 12-entry history (the longest the sentinel sends) and still caps the excerpts at 8', async () => {
    const history = ['ok', 'fail', 'unknown', 'ok', 'fail', 'fail', 'ok', 'ok', 'fail', 'unknown', 'fail', 'fail'];
    const built = buildDoctorEvidenceBundle({ id: 'INV1', observedAt: '2026-12-02T11:59:00.000Z', evidence: ['x'], verdictHistory: history }, types.isProxy);
    if (!built.ok) throw new Error('fixture');
    const input = await seenPrompt(built.bundle);
    expect(input).toBeDefined();
    expect((JSON.parse(input.prompt) as { recentVerdicts: string[] }).recentVerdicts).toEqual(history);
    const tooMany = await adapter(async () => ({ object: ANSWER })).diagnose({ ...built.bundle, excerpts: Array(9).fill('x') } as never, DEADLINE);
    expect(tooMany).toEqual({ outcome: 'unavailable', reasonCode: 'invalid-input' });
  });

  it('refuses a bundle whose history holds anything but verdict codes', async () => {
    const out = await adapter(async () => ({ object: ANSWER })).diagnose({ ...bundle(), verdictHistory: ['ok', 'sk-secret'] } as never, DEADLINE);
    expect(out).toEqual({ outcome: 'unavailable', reasonCode: 'invalid-input' });
  });

  it('serializes prior finding summaries into the prompt and sends an empty list when there are none', async () => {
    const built = buildDoctorEvidenceBundle(
      { id: 'INV1', observedAt: '2026-12-02T11:59:00.000Z', evidence: ['x'], priorFindings: ['Runs gating with no job.', 'Retried once.'] },
      types.isProxy,
    );
    if (!built.ok) throw new Error('fixture');
    expect((JSON.parse((await seenPrompt(built.bundle)).prompt) as { priorFindings: string[] }).priorFindings).toEqual([
      'Runs gating with no job.',
      'Retried once.',
    ]);
    expect((JSON.parse((await seenPrompt(bundle())).prompt) as { priorFindings: string[] }).priorFindings).toEqual([]);
  });

  it('bounds each direct prior finding summary to 280 characters in the prompt', async () => {
    const long = 'p'.repeat(2000);
    const sent = await seenPrompt({ ...bundle(), priorFindings: [long, 'short'] } as never);
    const prompt = JSON.parse(sent.prompt) as { priorFindings: string[] };
    expect(prompt.priorFindings).toEqual(['p'.repeat(280), 'short']);
  });

  it('redacts a secret-shaped direct prior finding summary before it reaches the prompt', async () => {
    const fakeKey = `sk-${'a1B2c3D4'.repeat(4)}`;
    const sent = await seenPrompt({ ...bundle(), priorFindings: [`token ${fakeKey} seen`, 'clean note'] } as never);
    const prompt = JSON.parse(sent.prompt) as { priorFindings: string[] };
    expect(prompt.priorFindings[0]).not.toContain(fakeKey);
    expect(prompt.priorFindings[0]).toContain('secret-shaped');
    expect(prompt.priorFindings[1]).toBe('clean note');
  });

  it('refuses malformed priorFindings in the bundle with a named reason and makes no call', async () => {
    let called = false;
    const a = adapter(async () => {
      called = true;
      return { object: ANSWER };
    });
    for (const bad of ['one note', 7, ['a', 'b', 'c', 'd'], ['ok', 7]]) {
      expect(await a.diagnose({ ...bundle(), priorFindings: bad } as never, DEADLINE)).toEqual({ outcome: 'unavailable', reasonCode: 'invalid-input' });
    }
    const proxied = new Proxy(['note'], {});
    expect(await a.diagnose({ ...bundle(), priorFindings: proxied } as never, DEADLINE)).toEqual({ outcome: 'unavailable', reasonCode: 'hostile-input' });
    const getter: Record<string, unknown> = {};
    Object.defineProperty(getter, 'x', { enumerable: true, get() { throw new Error('boom'); } });
    expect(await a.diagnose({ ...bundle(), priorFindings: getter } as never, DEADLINE)).toEqual({ outcome: 'unavailable', reasonCode: 'hostile-input' });
    expect(called).toBe(false);
  });

  it('exposes its model and a prompt version for the findings row, and constrains the category in the schema', () => {
    expect(adapter(async () => ({ object: ANSWER })).identity).toEqual({ model: 'openrouter/openai/gpt-6-luna', promptVersion: DOCTOR_PROMPT_VERSION });
    expect(DOCTOR_ANSWER_SCHEMA.properties.category.enum).toContain('probe-unavailable');
  });

  it('is prompt version v4 and requires a nextCheck constrained to the closed enum in the answer schema', () => {
    expect(DOCTOR_PROMPT_VERSION).toBe('doctor-prompt-v4');
    expect(DOCTOR_ANSWER_SCHEMA.required).toContain('nextCheck');
    expect(DOCTOR_ANSWER_SCHEMA.properties.nextCheck).toEqual({ type: 'string', enum: [...DOCTOR_NEXT_CHECKS] });
    expect(DOCTOR_ANSWER_SCHEMA.properties.nextCheck.enum).toContain('check-host-load');
    expect(DOCTOR_ANSWER_SCHEMA.properties.nextCheck.enum).toContain('none');
    expect(Object.keys(DOCTOR_ANSWER_SCHEMA.properties).sort()).toEqual([...DOCTOR_ANSWER_SCHEMA.required].sort());
  });

  it('asks for an excerpt-grounded hypothesis and a nextCheck, and explains DA-inspect-host for INV1 and INV11', async () => {
    const { system } = await seenPrompt(bundle());
    expect(system).toContain(`nextCheck (exactly one of ${DOCTOR_NEXT_CHECKS.join(', ')})`);
    expect(system).toContain('hypothesis grounded in the excerpts');
    expect(system).toContain('For INV1 and INV11, choose DA-inspect-host');
    expect(system).toContain('nextCheck may still name a check');
  });

  it('lists DA-inspect-host and none as the allowed actions of an INV11 failure in the prompt', async () => {
    const built = buildDoctorEvidenceBundle({ id: 'INV11', observedAt: '2026-12-02T11:59:00.000Z', evidence: ['slowest phase gate'] }, types.isProxy);
    if (!built.ok) throw new Error('fixture');
    const prompt = JSON.parse((await seenPrompt(built.bundle)).prompt) as { allowedActions: string[] };
    expect(prompt.allowedActions).toEqual(['DA-inspect-host', 'none']);
  });
});
