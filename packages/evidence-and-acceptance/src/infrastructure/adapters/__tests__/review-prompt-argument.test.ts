/** The largest review prompt still travels as one process argument, whole. */
import { describe, expect, it } from 'vitest';

import { defaultSpawn } from '../OcmReviewTransport.adapter.js';
import { MAX_OCM_PROMPT_BYTES } from '../review-prompt-builder.js';

/** Linux: the most bytes one argument may have, its final NUL included. */
const LINUX_ARGUMENT_LIMIT_BYTES = 131_072;

describe('MAX_OCM_PROMPT_BYTES', () => {
  it('stays at least 4000 bytes below the limit of one Linux argument', () => {
    expect(MAX_OCM_PROMPT_BYTES).toBe(127_000);
    expect(LINUX_ARGUMENT_LIMIT_BYTES - MAX_OCM_PROMPT_BYTES).toBeGreaterThanOrEqual(4_000);
  });

  it.skipIf(process.platform !== 'linux')('reaches a real process whole as one argument of exactly that size', async () => {
    // Quotes, a backslash, a line break and a two-byte letter: a step that quoted the prompt would change it.
    const unit = 'a "b" \'c\' $d `e` \\ é\n';
    const units = unit.repeat(Math.floor(MAX_OCM_PROMPT_BYTES / Buffer.byteLength(unit, 'utf8')));
    const prompt = units + 'x'.repeat(MAX_OCM_PROMPT_BYTES - Buffer.byteLength(units, 'utf8'));
    expect(Buffer.byteLength(prompt, 'utf8')).toBe(MAX_OCM_PROMPT_BYTES);

    const echo = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
    const result = await defaultSpawn(process.execPath, ['-e', echo, prompt], {});

    expect(result.errorCode).toBeUndefined();
    expect(result.exitCode).toBe(0);
    const received = JSON.parse(result.stdout) as string[];
    expect(received).toHaveLength(1);
    expect(received[0] === prompt).toBe(true);
  });
});
