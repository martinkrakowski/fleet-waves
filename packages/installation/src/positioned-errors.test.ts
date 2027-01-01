import { readdirSync, readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import * as K from './keys.js';
import { checkInstallationModel } from './load.js';
import { parseInstallation } from './parse.js';
import { type Node, positionedErrors, positionedRule, ROOT } from './positioned-errors.js';
import { RUNNER_AVAILABILITY_VALUES } from './types.js';

type Json = Record<string, unknown>;

const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { registerHooks } = require('node:module');
const { existsSync } = require('node:fs');
const { fileURLToPath } = require('node:url');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      const source = specifier.slice(0, -3) + '.ts';
      try {
        if (existsSync(fileURLToPath(new URL(source, context.parentURL)))) {
          return nextResolve(source, context);
        }
      } catch {
        // Fall through to the default resolution.
      }
    }
    return nextResolve(specifier, context);
  },
});
void (async () => {
  const load = (name) => import(new URL(name, workerData.folder).href);
  const { positionedErrors } = await load('./positioned-errors.ts');
  const { parseInstallation } = await load('./parse.ts');
  const { checkInstallationModel } = await load('./load.ts');
  const parsed = parseInstallation(workerData.raw);
  const errors = parsed.ok ? checkInstallationModel(parsed.installation).errors : parsed.errors;
  const answers = positionedErrors(workerData.raw, errors);
  parentPort.postMessage({
    errors: errors.length,
    answers: answers.length,
    unknown: answers.filter((answer) => answer.endsWith(': not valid')).length,
  });
})();
`;

/** How many errors the worker found, how many answers it got and how many of those are the closed default. */
type Counts = { readonly errors: number; readonly answers: number; readonly unknown: number };

/**
 * Run positionedErrors in its own worker under a hard deadline: synchronous
 * code that runs away blocks only the worker, which the deadline terminates so
 * the test fails instead of passing or hanging the runner. The worker finds the
 * errors itself and answers with counts: a list of long lines takes gigabytes
 * once it is copied from one thread to the other.
 */
function positionedErrorsWithin(raw: unknown, deadlineMs: number): Promise<Counts> {
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: { folder: new URL('./', import.meta.url).href, raw },
    execArgv: ['--no-warnings'],
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, counts?: Counts): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      if (counts === undefined) {
        reject(error ?? new Error('positionedErrors gave no counts'));
      } else {
        resolve(counts);
      }
    };
    const timer = setTimeout(() => {
      finish(new Error(`positionedErrors did not finish within ${deadlineMs} ms`));
    }, deadlineMs);
    worker.once('message', (counts: Counts) => finish(undefined, counts));
    worker.once('error', (error: Error) => finish(error));
    worker.once('exit', (code: number) => {
      if (code !== 0) {
        finish(new Error(`positionedErrors worker exited with ${code}`));
      }
    });
  });
}

const MARK = 'Qz9xKv7wJq';
const FRAGMENTS = Array.from({ length: MARK.length - 5 }, (_, at) => MARK.slice(at, at + 6));

function example(name: string): Json {
  return JSON.parse(readFileSync(new URL(`../../../installation.example/${name}/fleet.json`, import.meta.url), 'utf8'));
}

/** The multi-machine example with the sections and names it leaves out. */
function fullV2(): Json {
  const file = example('multi-machine');
  const hosts = file.hosts as Record<string, Json>;
  Object.assign(hosts['lane-host'], {
    hostd: { mode: 'shadow', sshAlias: 'agent.example' },
    roleAliases: { 'lane-runner': 'alias.example' },
    ciRunnerSlots: [{ name: 'slot-a', unit: 'slot-a.service' }],
  });
  Object.assign(file.policy as Json, {
    useFreeSeats: true,
    liveTail: { content: 'full' },
    unitSize: { tier2: { maxOwnedFiles: 6, maxChangedLines: 450 } },
    providerBudgets: [{ provider: 'example-provider', monthlyUsd: 10 }],
    conductor: {
      enabled: true,
      premergeMode: 'human-gate',
      reviewFixRounds: { tier1: 1, tier2: 2 },
      reaper: { enabled: true, worktrees: { extraRoots: [{ path: '/srv/extra', repository: '/srv/clone' }] } },
    },
    merge: { repos: { 'owner/repo': { projectId: 'example', requiredContexts: ['gate'], prepare: ['yarn'] } } },
    telemetry: { enabled: false, projectName: 'fleet' },
  });
  file.decisions = { provider: 'answer-file', answerFile: '/srv/answers.json' };
  file.stateDir = '/srv/state';
  return file;
}

function errorsOf(candidate: unknown): readonly string[] {
  const parsed = parseInstallation(candidate);
  return parsed.ok ? checkInstallationModel(parsed.installation).errors : parsed.errors;
}

type Slot = { readonly holder: Json; readonly key: string; readonly path: readonly string[] };

/** Every property and list entry below `value`, outermost first. */
function slots(value: unknown, above: readonly string[] = []): Slot[] {
  if (typeof value !== 'object' || value === null) {
    return [];
  }
  return Object.entries(value).flatMap(([key, entry]) => {
    const path = [...above, key];
    return [{ holder: value as Json, key, path }, ...slots(entry, path)];
  });
}

/** Sets `holder` to these entries, in this order. */
function refill(holder: Json, entries: readonly (readonly [string, unknown])[]): void {
  for (const key of Object.keys(holder)) {
    delete holder[key];
  }
  for (const [key, entry] of entries) {
    holder[key] = entry;
  }
}

function rename(holder: Json, from: string, to: string): void {
  refill(holder, Object.entries(holder).map(([key, entry]) => [key === from ? to : key, entry]));
}

/** `place` names the entry that was marked, and `nth` is the text's place in the list tried there. */
type Marked = {
  readonly file: Json;
  readonly mark: readonly string[];
  readonly text: string;
  readonly place: string;
  readonly nth: number;
};

/** The file, and one copy of it for each string value and chosen name, holding the marker there. */
function marked(file: Json): Marked[] {
  const sections = [['hosts'], ['verification', 'procedures'], ['policy', 'merge', 'repos']];
  const named = (copy: Json): Json[] =>
    sections.map((path) => path.reduce((holder, key) => (holder[key] ?? {}) as Json, copy));
  const values = slots(file).flatMap(({ holder, key, path }, at) =>
    typeof holder[key] === 'string'
      ? [MARK, `${MARK}/${MARK}`, `${MARK}-free`].map((text, nth) => {
          const copy = structuredClone(file);
          slots(copy)[at].holder[key] = text;
          return { file: copy, mark: path, text, place: path.join('.'), nth };
        })
      : [],
  );
  const names = named(file).flatMap((holder, section) =>
    Object.keys(holder).flatMap((key) =>
      [MARK, `${MARK}/${MARK}`, `a: ${MARK}`].map((text, nth) => {
        const copy = structuredClone(file);
        rename(named(copy)[section], key, text);
        const place = [...sections[section], key].join('.');
        return { file: copy, mark: [...sections[section], text], text, place, nth };
      }),
    ),
  );
  return [{ file, mark: [], text: '', place: '', nth: 0 }, ...values, ...names];
}

/**
 * Whether every break is tried at `path` of the copy marked at `mark`: at or
 * below the mark, one beside the mark or beside anything that holds it (removing
 * an earlier entry moves the marked one), or the same field of a neighbour.
 * Elsewhere one is tried, as all of them take too long. Every slot of the
 * unmarked file is below its empty mark.
 */
function near(mark: readonly string[], path: readonly string[]): boolean {
  const below = mark.every((key, at) => key === path[at]);
  const beside = path.slice(0, -1).every((key, at) => key === mark[at]);
  const sameField = path.length === mark.length && path.filter((key, at) => key !== mark[at]).length === 1;
  return below || beside || sameField;
}

/**
 * All are applied in turn to one copy, so each must replace what the one before
 * left. Removing the entry comes last: a key set again after it moves to the end.
 */
const BREAKS: readonly ((slot: Slot) => void)[] = [
  ({ holder, key }) => (holder[key] = -1),
  ({ holder, key }) => (holder[key] = MARK),
  ({ holder, key }) => (holder[key] = []),
  ({ holder, key }) => (holder[key] = { [MARK]: MARK }),
  ({ holder, key }) => (holder[key] = [MARK, MARK]),
  ({ holder, key }) => delete holder[key],
];

/** The kinds tried far from a mark, by mark text and slot and by marked place and slot. */
type Far = { readonly texts: Map<string, number[]>; readonly places: Map<string, number[]> };

function note(map: Map<string, number[]>, key: string, kind: number): void {
  map.set(key, [...(map.get(key) ?? []), kind]);
}

/** The keys that got fewer different kinds than `least` asks of their number of tries. */
function short(map: Map<string, number[]>, least: (tries: number) => number): string[] {
  return [...map].filter(([, tried]) => new Set(tried).size < least(tried.length)).map(([key]) => key);
}

/**
 * Checks the copy, then visits each of its slots: near the mark with every break,
 * in turn; further off with one. The slot is put back after each visit, so one
 * copy serves them all: a copy for each slot costs a large part of the sweep.
 * Each copy with the same mark text gets the next kind at a far slot, and the
 * copies of one place start at different kinds. Returns the slots visited.
 */
function sweep(copy: Marked, check: (candidate: unknown) => void, far: Far): number {
  const { file, mark, text, place, nth } = copy;
  check(file);
  const shared = structuredClone(file);
  const sharedSlots = slots(shared);
  let visited = 0;
  for (const [at, slot] of sharedSlots.entries()) {
    const entries = Object.entries(slot.holder);
    if (near(mark, slot.path)) {
      for (const broken of BREAKS) {
        broken(slot);
        check(shared);
      }
    } else {
      const kind = (at + (far.texts.get(`${text} ${at}`)?.length ?? 0) + nth) % BREAKS.length;
      note(far.texts, `${text} ${at}`, kind);
      note(far.places, `${place} ${at}`, kind);
      BREAKS[kind](slot);
      check(shared);
    }
    refill(slot.holder, entries);
    visited += 1;
  }
  // Key order included: each break was undone.
  expect(JSON.stringify(shared)).toBe(JSON.stringify(file));
  return visited;
}

/** The parts a file's copies are swept in, each a test with its own time limit. */
const PARTS = Array.from({ length: 8 }, (_, at) => at + 1);

describe('positionedErrors', () => {
  // The second number counts the copies of the file and the last the distinct pairs of error and answer. Both are
  // exact: update them when the example file gains or loses a string value or a chosen name, or an error text does.
  describe.each([
    ['version 1', () => example('v1'), 82, 8_600, 70],
    ['version 2', fullV2, 346, 190_000, 487],
  ])('over a broken %s file', (label, build, count, floor, distinct) => {
    // The parts add to these in order, and the last test reads them: run the whole group.
    let copies: readonly Marked[] = [];
    let covered = 0;
    let visited = 0;
    const leaked = new Set<string>();
    const unknown = new Set<string>();
    const pairs = new Set<string>();
    const far: Far = { texts: new Map(), places: new Map() };
    const check = (candidate: unknown): void => {
      const errors = errorsOf(candidate);
      const answers = positionedErrors(candidate, errors);
      // Not an assertion here: there is one call for each draft, and they add up.
      if (answers.length !== errors.length) {
        unknown.add(`${errors.length} errors => ${answers.length} answers`);
      }
      covered += errors.length;
      answers.forEach((answer, at) => {
        pairs.add(`${errors[at]} => ${answer}`);
        if (FRAGMENTS.some((fragment) => answer.includes(fragment))) {
          leaked.add(`${errors[at]} => ${answer}`);
        }
        if (answer.endsWith(': not valid')) {
          unknown.add(`${errors[at]} => ${answer}`);
        }
      });
    };

    it.each(PARTS)(
      `answers every error of a broken ${label} file, with nothing from the file: part %i of ${PARTS.length}`,
      (part) => {
        if (part === 1) {
          expect(errorsOf(build())).toEqual([]);
          copies = marked(build());
        }
        expect(copies).toHaveLength(count);
        const from = Math.floor((count * (part - 1)) / PARTS.length);
        const to = Math.floor((count * part) / PARTS.length);
        visited += copies.slice(from, to).reduce((sum, copy) => sum + sweep(copy, check, far), 0);
      },
      60_000,
    );

    it(`has tried every break of the ${label} file over all its parts`, () => {
      expect(visited).toBe(count * slots(build()).length);
      expect(short(far.texts, (tries) => Math.min(tries, BREAKS.length))).toEqual([]);
      expect(short(far.places, (tries) => (tries < 3 ? 0 : 2))).toEqual([]);
      expect(far.places.size).toBeGreaterThan(0);
      expect(pairs.size).toBe(distinct);
      expect([...leaked]).toEqual([]);
      expect([...unknown]).toEqual([]);
      expect(covered).toBeGreaterThan(floor);
    });
  });

  it('answers the closed default when reading the file fails', () => {
    const hosts = new Proxy(
      {},
      {
        ownKeys: (): never => {
          throw new Error(MARK);
        },
      },
    );
    expect(positionedErrors({ hosts }, [`hosts.${MARK}.transport: required`])).toEqual(['installation: not valid']);
  });

  it('gives a name its position and drops a quoted value', () => {
    const raw = fullV2();
    expect(
      positionedErrors(raw, [
        'hosts.lane-host.runner.port: required',
        'hosts.lane-host.roleAliases.lane-runner: must be a non-empty string',
        'verification.procedures.example-review.args[0]: must be a non-empty string',
        'policy.merge.repos["owner/repo"].prepare[0]: required',
        'policy.merge.repos[#4]: must be an object',
        'seats.reviewer: model "example-provider/grok-4.7" looks free but costClass is "paid"; declare it free or remove it',
        'chains.reviewer: the free seat "reviewer" must not be the only seat of the role',
        'policy.forbiddenRoutes[0]: seat "implementer" matches the forbidden route (example-provider/glm-5.3)',
        'chains.fix[0]: references unknown seat "gone"',
      ]),
    ).toEqual([
      'hosts[1].runner.port: required',
      'hosts[1].roleAliases.lane-runner: must be a non-empty string',
      'verification.procedures[1].args[0]: must be a non-empty string',
      'policy.merge.repos[0].prepare[0]: required',
      'policy.merge.repos[4]: must be an object',
      'seats[2]: the model looks free but costClass is "paid"; declare it free or remove it',
      'chains.reviewer: the free seat seats[2] must not be the only seat of the role',
      'policy.forbiddenRoutes[0]: the seat seats[0] matches the forbidden route',
      'chains.fix[0]: references an unknown seat',
    ]);
  });

  it('reads a chosen name only from where it starts to where it ends', () => {
    expect(positionedErrors({ hosts: { '': {} } }, ['hosts.runner.port: required'])).toEqual(['hosts: not valid']);
    expect(positionedErrors({ hosts: { a: {} } }, ['hosts.a[0]: required'])).toEqual(['hosts[0]: not valid']);
  });

  it('finds the seat rule whose text is the line when a model holds the words of another', () => {
    const model = `m" shares the implementer chain's model family (`;
    const raw = { seats: [{ id: 'x', model }] };
    expect(
      positionedErrors(raw, [`policy.forbiddenRoutes[0]: seat "x" matches the forbidden route (${model})`]),
    ).toEqual(['policy.forbiddenRoutes[0]: the seat seats[0] matches the forbidden route']);
  });

  it('names neither host when two names fit one path', () => {
    const raw = { hosts: { ci: { runner: 5 }, 'ci.runner': 5 } };
    expect(positionedErrors(raw, ['hosts.ci.runner: must be an object'])).toEqual(['hosts: not valid']);
    expect(positionedErrors(raw, ['hosts.ci.runner.runner: must be an object'])).toEqual([
      'hosts[1].runner: must be an object',
    ]);
  });

  const HARD_NAMES = ['a.b', 'a: b', 'x]["y', 'runner', '0', '__proto__', '', 'n'.repeat(300), 'pre', 'prefix', '10'];

  it('finds each hard name by position', () => {
    const hosts = JSON.parse(`{${HARD_NAMES.map((name) => `${JSON.stringify(name)}: {}`).join(',')}}`) as Json;
    const names = Object.keys(hosts);
    expect(names.slice(0, 2)).toEqual(['0', '10']);
    const raw = { hosts, verification: { procedures: { ...hosts } }, policy: { merge: { repos: { ...hosts } } } };
    names.forEach((name, at) => {
      expect(
        positionedErrors(raw, [
          `hosts.${name}.runner.port: required`,
          `verification.procedures.${name}: must be an object`,
          `policy.merge.repos[${JSON.stringify(name)}].veto.mode: required`,
        ]),
      ).toEqual([
        `hosts[${at}].runner.port: required`,
        `verification.procedures[${at}]: must be an object`,
        `policy.merge.repos[${at}].veto.mode: required`,
      ]);
    });
  });

  it('finds a withheld host name only when one host is withheld', () => {
    const line = 'hosts.<host key withheld>.transport: required';
    const long = 'k'.repeat(24);
    expect(positionedErrors({ hosts: { a: {}, [long]: {} } }, [line])).toEqual(['hosts[1].transport: required']);
    expect(positionedErrors({ hosts: { [long]: {}, [`${long}2`]: {} } }, [line])).toEqual(['hosts: not valid']);
  });

  it('answers only the recognised path for a line it does not know', () => {
    const raw = { hosts: { [MARK]: {} } };
    expect(
      positionedErrors(raw, [
        `hosts.${MARK}.runner.port: holds ${MARK}`,
        `hosts.${MARK}.${MARK}: required`,
        `${MARK}: required`,
        MARK,
        `/srv/${MARK}/fleet.json: unreadable`,
      ]),
    ).toEqual([
      'hosts[0].runner.port: not valid',
      'hosts[0]: not valid',
      'installation: not valid',
      'installation: not valid',
      'installation: not valid',
    ]);
  });

  it('keeps the refusal of a file whose route patterns are past the work limit', () => {
    const file = example('multi-machine');
    (file.policy as Json).forbiddenRoutes = [{ tool: 'a', modelPattern: `${MARK}${'a'.repeat(100_000)}` }];
    (file.seats as Json[])[0].model = `${MARK}-${'a'.repeat(10_000)}`;
    const errors = errorsOf(file);
    const refusal = 'policy.forbiddenRoutes: too many or too long patterns to check';
    expect(errors).toContain(refusal);
    expect(positionedErrors(file, errors)).toContain(refusal);
  });

  it('keeps the line that says that not every error is listed', () => {
    const note = 'installation: only the first 1000 errors are listed';
    expect(positionedErrors({}, [note])).toEqual([note]);
    expect(positionedErrors({}, [`/etc/fleet.json: ${'x'.repeat(5000)}`], '/etc/fleet.json')).toEqual([
      'installation: not valid',
    ]);
  });

  it('places a loader line that is within the length limit only without the file path', () => {
    const file = `/srv/${'d'.repeat(100)}/fleet.json`;
    const rule = `at most ${'1'.repeat(2000)} entries`;
    expect(`${file}: ${rule}`.length).toBeGreaterThan(2048);
    expect(positionedErrors({}, [`${file}: ${rule}`], file)).toEqual([`installation: ${rule}`]);
  });

  it('replaces the file path of a loader line', () => {
    const file = `/srv/${MARK}/fleet.json`;
    expect(positionedErrors(undefined, [`${file}: unreadable`, `${file}: invalid JSON`], file)).toEqual([
      'installation: unreadable',
      'installation: invalid JSON',
    ]);
  });

  it.each([undefined, null, 5, MARK, [MARK]])('answers for a candidate that is %j', (candidate) => {
    expect(positionedErrors(candidate, errorsOf(candidate))).toEqual(['installation: must be an object']);
    expect(positionedErrors(candidate, ['hosts.a: required'])).toEqual(['hosts: not valid']);
  });

  it('never runs a getter', () => {
    let runs = 0;
    const trap = {
      enumerable: true,
      get: (): never => {
        runs += 1;
        throw new Error(MARK);
      },
    };
    const raw = Object.defineProperties({}, { hosts: trap, seats: trap });
    const hosts = Object.defineProperty({}, 'a', trap);
    const seats = Object.defineProperty([], '0', trap);
    for (const value of [raw, { hosts, seats }]) {
      positionedErrors(value, ['hosts.a.transport: required', 'seats.x: unknown key']);
    }
    expect(runs).toBe(0);
  });

  it('answers thousands of errors of a 256 KiB candidate', async () => {
    const hosts = Object.fromEntries(Array.from({ length: 14_000 }, (_, at) => [`h.${at}`, { x: 1 }]));
    const candidate = { schemaVersion: 2, hosts };
    expect(JSON.stringify(candidate).length).toBeGreaterThan(200 * 1024);
    expect(JSON.stringify(candidate).length).toBeLessThanOrEqual(256 * 1024);
    const { errors, answers, unknown } = await positionedErrorsWithin(candidate, 15_000);
    expect(errors).toBeGreaterThan(10_000);
    expect(answers).toBe(errors);
    expect(unknown).toBe(0);
  }, 30_000);

  /** Shapes whose cost would grow with name length times errors; the worker deadline bounds a runaway regression. */
  it.each([
    [
      'many host names that are written alike',
      (file: Json) => {
        const bad = { transport: 0, roles: Array(8).fill(0), tmpDir: 0 };
        file.hosts = Object.fromEntries(Array.from({ length: 3000 }, (_, at) => [`${'k'.repeat(20)}${at}`, bad]));
      },
    ],
    [
      'one long name over many errors',
      (file: Json) => {
        const procedures = (file.verification as { procedures: Json }).procedures;
        procedures['a'.repeat(16_000)] = { command: 'x', args: Array(100_000).fill(0) };
      },
    ],
  ])('answers %s', async (_label, shape) => {
    const candidate = example('multi-machine');
    shape(candidate);
    expect(JSON.stringify(candidate).length).toBeLessThanOrEqual(256 * 1024);
    const { errors, answers } = await positionedErrorsWithin(candidate, 30_000);
    expect(errors).toBeGreaterThan(30_000);
    expect(answers).toBe(errors);
  }, 60_000);

  it('answers the recognised path for a name that thousands of places share', () => {
    const hosts = Object.fromEntries(Array.from({ length: 5000 }, (_, at) => [`${'k'.repeat(20)}${at}`, {}]));
    const line = 'hosts.<host key withheld>.transport: required';
    expect(positionedErrors({ hosts }, [line])).toEqual(['hosts: not valid']);
  });

  it('does not read a line longer than the limit', () => {
    const answer = (length: number): string[] => {
      const name = 'a'.repeat(length);
      return positionedErrors({ verification: { procedures: { [name]: {} } } }, [
        `verification.procedures.${name}.command: required`,
      ]);
    };
    expect(answer(2000)).toEqual(['verification.procedures[0].command: required']);
    expect(answer(2048)).toEqual(['installation: not valid']);
  });

  it('gives a line up when the steps it takes reach the limit', () => {
    const answer = (count: number): string[] => {
      // Each name is the start of the next one, so every one of them is a step of the longest.
      const names = Array.from({ length: count }, (_, at) => `a${':'.repeat(at)}`);
      const procedures = Object.fromEntries(names.map((name) => [name, {}]));
      return positionedErrors({ verification: { procedures } }, [
        `verification.procedures.${names[count - 1]}.command: required`,
      ]);
    };
    expect(answer(1000)).toEqual(['verification.procedures[999].command: required']);
    expect(answer(1400)).toEqual(['installation: not valid']);
  });

  it('counts the characters searched for the end of a name as work', () => {
    // No separator ends the long name: these lines cost the list twice their length, or once if the search is free.
    const unended = Array<string>(30_000).fill(`hosts.${'a'.repeat(2000)}`);
    const answers = positionedErrors({ hosts: { b: {} } }, [...unended, 'hosts.b.transport: required']);
    expect(answers.at(-1)).toBe('installation: not valid');
  }, 30_000);

  it('answers the lines left as unknown when the work for one list is used up', () => {
    const raw = { verification: { procedures: { ['a'.repeat(1950)]: {} } } };
    const errors = Array.from(
      { length: 40_000 },
      (_, at) => `verification.procedures.${'a'.repeat(1950)}.args[${at}]: must be a non-empty string`,
    );
    const answers = positionedErrors(raw, errors);
    const used = answers.indexOf('installation: not valid');
    expect(used).toBeGreaterThan(5000);
    expect(used).toBeLessThan(20_000);
    expect(answers).toEqual(
      errors.map((_, at) =>
        at < used ? `verification.procedures[0].args[${at}]: must be a non-empty string` : 'installation: not valid',
      ),
    );
    // The work is counted for one call, not for the process.
    expect(positionedErrors(raw, [errors[used]])).toEqual([
      `verification.procedures[0].args[${used}]: must be a non-empty string`,
    ]);
  }, 30_000);
});

/** Whether a name chosen in the file holds another one below it. */
function holdsChosenBelow(node: Node, inside: boolean): boolean {
  if (node.names !== undefined && (inside || holdsChosenBelow(node.names.node, true))) {
    return true;
  }
  const further = [...(node.keys?.values() ?? []), ...(node.item === undefined ? [] : [node.item])];
  return further.some((next) => holdsChosenBelow(next, inside));
}

/** Sample text for the parts of a template that are not numbers or names. */
const SAMPLES: Readonly<Record<string, string>> = {
  "RUNNER_AVAILABILITY_VALUES.join(', ')": RUNNER_AVAILABILITY_VALUES.join(', '),
  "MERGE_RULE_NAMES.join(', ')": K.MERGE_RULE_NAMES.join(', '),
  "MERGE_RULE_MODES.join(', ')": K.MERGE_RULE_MODES.join(', '),
  "states.join(', ')": 'active, inactive',
  'requiredSeatRole(role)': 'reviewer',
  'seat.costClass': 'paid',
  variantPart: '',
  tool: 'agy',
  code: 'owner-key-too-long',
  reason: 'the path is a symlink',
  list: 'x(unhealthy)',
  'seat.id': 'x',
  'seat.model': 'x',
  'step.seatId': 'x',
};

/** The placeholders of a rule that are numbers: each is read as one. */
const NUMBERS: ReadonlySet<string> = new Set([
  'bounds.min',
  'bounds.max',
  'lengths.min',
  'lengths.max',
  'maxArgs',
  'SENTINEL_INVARIANTS_BOUNDS[field].min',
  'SENTINEL_INVARIANTS_BOUNDS[field].max',
  'MERGE_POLICY_BOUNDS.prepareArgMaxLength',
  'MERGE_POLICY_BOUNDS.repositories.max',
  'AGY_GUARD_SETTLE_MAX',
  'CONDUCTOR_ORCHESTRATOR_TICK_CHAIN_MAX',
  'EXTRA_ROOTS_MAX',
  'MAX_GATE_SLOTS',
  'MAX_LISTED_ERRORS',
  'MAX_PROVIDER_BUDGETS',
  'MAX_RUNNER_PROJECTS',
  'MAX_RUNNER_RANK',
  'MAX_TUNNEL_OFFSET',
]);

/** The texts an expression can give, one for each branch; empty when it is built elsewhere. */
function textsOf(node: ts.Expression, constants: ReadonlyMap<string, string>): string[] {
  if (ts.isStringLiteralLike(node)) {
    return [node.text];
  }
  if (ts.isConditionalExpression(node)) {
    return [...textsOf(node.whenTrue, constants), ...textsOf(node.whenFalse, constants)];
  }
  if (ts.isBinaryExpression(node)) {
    return textsOf(node.left, constants).flatMap((left) =>
      textsOf(node.right, constants).map((right) => left + right),
    );
  }
  if (!ts.isTemplateExpression(node)) {
    return [];
  }
  // A whole rule handed in from elsewhere is read where it is written.
  if (node.templateSpans.some((span) => span.expression.getText() === 'problem')) {
    return [];
  }
  return node.templateSpans.reduce<string[]>(
    (heads, span) => {
      const source = span.expression.getText();
      const branches = textsOf(span.expression, constants);
      const listed = constants.get(source) ?? SAMPLES[source] ?? (NUMBERS.has(source) ? '7' : undefined);
      // An unlisted placeholder stays marked; the test fails when it is part of a rule.
      const parts = branches.length > 0 ? branches : [listed ?? `§${source.replace(/\s+/g, '')}§`];
      return heads.flatMap((head) => parts.map((part) => head + part + span.literal.text));
    },
    [node.head.text],
  );
}

/** The expressions of one node that become error text. */
function errorExpressions(node: ts.Node): readonly ts.Expression[] {
  if (ts.isCallExpression(node)) {
    const callee = node.expression.getText();
    if (callee === 'errors.push' || callee === 'problems.push') {
      return node.arguments;
    }
    const problem = { readRequiredEnum: 4, parseRoles: 3 }[callee];
    return problem === undefined ? [] : [node.arguments[problem]];
  }
  if (ts.isPropertyAssignment(node) && ['errors', 'problems', 'error'].includes(node.name.getText())) {
    return ts.isArrayLiteralExpression(node.initializer) ? node.initializer.elements : [node.initializer];
  }
  return [];
}

function errorTexts(source: ts.SourceFile, constants: ReadonlyMap<string, string>): string[] {
  const found: string[] = [];
  const walk = (node: ts.Node, within: string): void => {
    const name = ts.isFunctionDeclaration(node) ? (node.name?.text ?? '') : within;
    const expressions = [...errorExpressions(node)];
    if (ts.isReturnStatement(node) && node.expression !== undefined && /(Errors?|Reasons?)$/.test(name)) {
      // A function that returns several lines writes them as a list.
      expressions.push(
        ...(ts.isArrayLiteralExpression(node.expression) ? node.expression.elements : [node.expression]),
      );
    }
    const texts = expressions.flatMap((expression) => textsOf(expression, constants));
    found.push(
      ...(name === 'ownerTrustReason'
        ? texts.map((reason) => `owner-key-installation-untrusted (${reason}); ${constants.get('OWNER_TRUST_REMEDY')}`)
        : texts),
    );
    ts.forEachChild(node, (child) => walk(child, name));
  };
  walk(source, '');
  return found;
}

/** Key lists the schema does not name, with the lists that hold all their keys. */
const COVERED: Readonly<Record<string, readonly string[]>> = {
  AGY_HOST_RUNNER_KEYS: [...K.HOST_RUNNER_KEYS, ...K.AGY_ONLY_RUNNER_KEYS],
  LOCAL_SHELF_KEYS: K.GIT_SHELF_KEYS,
  NO_DECISIONS_KEYS: K.JEV_DECISIONS_KEYS,
  NO_FORGE_KEYS: K.GITHUB_FORGE_KEYS,
  V2_VERIFICATION_KEYS: K.VERIFICATION_KEYS,
};

describe('the schema of positionedErrors', () => {
  it('has no chosen name below another one, as trying two places for a shared name needs', () => {
    expect(holdsChosenBelow(ROOT, false)).toBe(false);
  });

  it('holds every key list of the parser', () => {
    const module = readFileSync(new URL('./positioned-errors.ts', import.meta.url), 'utf8');
    const lists = Object.entries(K as Readonly<Record<string, readonly string[]>>);
    const missing = lists.filter(
      ([name]) => !(name in COVERED) && !new RegExp(`K\\.${name}\\b`).test(module),
    );
    expect(missing.map(([name]) => name)).toEqual([]);
    for (const [name, keys] of lists.filter(([name]) => name in COVERED)) {
      expect(COVERED[name]).toEqual(expect.arrayContaining([...keys]));
    }
  });
});

describe('the rules of positionedErrors', () => {
  it('hold every error text of the sources', () => {
    const directory = new URL('./', import.meta.url);
    const sources = readdirSync(directory, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts') && !/\.test\.ts$|__tests__|^positioned-errors\.ts$/.test(name))
      .map((name) =>
        ts.createSourceFile(name, readFileSync(new URL(name, directory), 'utf8'), ts.ScriptTarget.Latest, true),
      );
    const constants = new Map<string, string>();
    for (const source of sources) {
      source.forEachChild((node) => {
        if (!ts.isVariableStatement(node)) {
          return;
        }
        for (const { name, initializer } of node.declarationList.declarations) {
          const [text] = initializer === undefined ? [] : textsOf(initializer, constants);
          if (text !== undefined) {
            constants.set(name.getText(), text);
          }
        }
      });
    }
    const texts = sources.flatMap((source) => errorTexts(source, constants));
    // A path holds no space, so what follows `path: ` is the rule; a bare text is a rule already.
    const rules = texts.map((text) => text.replace(/^[^ ]*: /, ''));
    expect(rules.length).toBeGreaterThan(300);
    const unlisted = rules.flatMap((rule) => [...rule.matchAll(/§([^§]*)§/g)].map((match) => match[1]));
    expect([...new Set(unlisted)], 'list each in SAMPLES, or in NUMBERS when it is a number').toEqual([]);
    expect(rules.filter((rule) => positionedRule(rule) === undefined)).toEqual([]);
  });
});
