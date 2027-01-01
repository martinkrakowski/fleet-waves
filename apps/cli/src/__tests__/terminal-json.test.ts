// The terminal-safe JSON helper: the characters a terminal acts on are
// escaped, and the parsed value stays the one `JSON.stringify` produced.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  FEATURE_PROGRESS_SCHEMA_VERSION,
  type FeatureProgressRowStatus,
  type FeatureProgressView,
} from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli, type CliIo } from '../index.js';
import { terminalJson, terminalText } from '../terminal-json.js';

const dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function tempStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-v2-terminal-json-test-'));
  dirs.push(dir);
  return dir;
}

async function cli(argv: readonly string[], runtime?: FleetCliRuntime): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (text) => { out.push(text); }, stderr: (text) => { err.push(text); } };
  const code = await runCli(argv, io, runtime);
  return { code, stdout: out.join(''), stderr: err.join('') };
}

const HOSTILE = '\u007f\u0085\u2028\u2029\u202a\u202e\u2066\u2069';

describe('terminalJson', () => {
  it('terminalJson escapes control and direction characters and parses to the same value', () => {
    const value = { text: `before${HOSTILE}after` };
    const json = terminalJson(value);

    for (const escape of [
      '\\u007f',
      '\\u0085',
      '\\u2028',
      '\\u2029',
      '\\u202a',
      '\\u202e',
      '\\u2066',
      '\\u2069',
    ]) {
      expect(json, escape).toContain(escape);
    }
    for (const character of HOSTILE) {
      expect(json, character).not.toContain(character);
    }
    expect(JSON.parse(json)).toEqual(value);
  });

  it('terminalJson leaves plain text, accents and emoji as they are', () => {
    const value = { plain: 'plain text', accent: 'café', emoji: '🚀' };
    expect(terminalJson(value)).toBe(JSON.stringify(value));
  });

  it('terminalJson prints null for a value without JSON', () => {
    expect(terminalJson(undefined)).toBe('null');
  });

  it('terminalJson keeps the parsed value of a text with direction marks', () => {
    const value = { text: 'a\u061cb\u200ec\u200fd' };
    const json = terminalJson(value);

    for (const escape of ['\\u061c', '\\u200e', '\\u200f']) {
      expect(json, escape).toContain(escape);
    }
    for (const mark of ['\u061c', '\u200e', '\u200f']) {
      expect(json, mark).not.toContain(mark);
    }
    expect(JSON.parse(json)).toEqual(value);
  });
});

describe('terminalText', () => {
  it('terminalText keeps one text on one line and writes its control and direction characters as escapes', () => {
    expect(terminalText('one\u000a\u0001\u0085\u202ecaf\u00e9 \u{1f680}')).toBe('one\\u000a\\u0001\\u0085\\u202ecaf\u00e9 \u{1f680}');
  });

  it('terminalText leaves a backslash of the text as it is', () => {
    expect(terminalText('a\\u0085\u0085')).toBe('a\\u0085\\u0085');
  });

  it('terminalText writes the three direction marks as escapes', () => {
    expect(terminalText('a\u061cb\u200ec\u200fd')).toBe('a\\u061cb\\u200ec\\u200fd');
    expect(terminalText('\u061b\u200d\u2010')).toBe('\u061b\u200d\u2010');
  });
});

describe('board and progress output', () => {
  it('board and progress print a direction mark as an escape', async () => {
    const stateDir = tempStateDir();
    const runtime = createFleetCliRuntime({ stateDir });
    const mark = '\u200e';

    const view: FeatureProgressView = {
      schemaVersion: FEATURE_PROGRESS_SCHEMA_VERSION,
      readAtIso: '2026-12-30T12:00:00.000Z',
      sources: [],
      complete: true,
      featureSets: [
        {
          featureSetId: 'alpha',
          title: `Title ${mark}`,
          status: 'ready' as FeatureProgressRowStatus,
          percentDone: 0,
          counts: null,
          unlinkedMergedCount: null,
          planIds: ['project-a/plan-a'],
          notRead: [],
        },
      ],
    };
    const progressSpy = vi
      .spyOn(runtime.execution.readFeatureProgress, 'readFeatureProgress')
      .mockResolvedValue({ outcome: 'read', progress: view });

    const progress = await cli(
      ['--state-dir', stateDir, 'progress', '--project', 'project-a', '--now', '2026-12-30T12:00:00.000Z'],
      runtime,
    );
    expect(progress.code).toBe(0);
    expect(progress.stdout).toContain('Title \\u200e');
    expect(progress.stdout).not.toContain(mark);

    progressSpy.mockRestore();

    const real = await runtime.execution.readWorkBoard.readWorkBoard({});
    if (real.outcome !== 'read') throw new Error(real.reason);
    expect(real.board.sources.length).toBeGreaterThan(0);
    const boardSpy = vi.spyOn(runtime.execution.readWorkBoard, 'readWorkBoard').mockResolvedValue({
      outcome: 'read',
      board: {
        ...real.board,
        sources: real.board.sources.map((source) => ({ ...source, repository: `repo${mark}x` })),
      },
    });

    const board = await cli(['--state-dir', stateDir, 'board'], runtime);
    expect(board.code).toBe(0);
    expect(board.stdout).toContain('repo\\u200ex');
    expect(board.stdout).not.toContain(mark);

    boardSpy.mockRestore();
    rmSync(stateDir, { recursive: true, force: true });
  });
});
