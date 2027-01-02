/**
 * The loader's error lines, rewritten so that they hold nothing from the file:
 * a name chosen in the file becomes its position (`hosts[0].runner.port`,
 * counted from 0 in the order of `Object.keys`) and a rule that quotes a value
 * gets a form without it. A caller that holds the file can look the name up.
 *
 * The answer is closed by default. A line is kept only when exactly one reading
 * of it as path and known rule fits the value; a name may itself contain dots,
 * brackets, quotes or a colon, so every name that fits is tried. Any other line
 * becomes `<path>: not valid`, with the part of the path all readings share.
 */
import * as K from './keys.js';
import { screenHostKey } from './parse.js';
import { readOwnDataProperty } from './policy-read.js';
import { RUNNER_AVAILABILITY_VALUES } from './types.js';

export interface Node {
  readonly keys?: ReadonlyMap<string, Node>;
  readonly item?: Node;
  /** The step is a name chosen in the file: `.name`, `["name"]`, or `.id` of a list entry. */
  readonly names?: { readonly form: 'host' | 'key' | 'quoted' | 'id'; readonly node: Node };
}

const LEAF: Node = {};

function obj(names: readonly string[], children: Readonly<Record<string, Node>> = {}): Node {
  return { keys: new Map(names.map((name) => [name, children[name] ?? LEAF])) };
}

const list = (item: Node = LEAF): Node => ({ item });

const HOST = obj(K.HOST_KEYS, {
  roles: list(),
  roleAliases: obj(K.HOST_ROLES),
  ciRunnerSlots: list(obj(K.CI_RUNNER_SLOT_KEYS)),
  hostd: obj(K.HOSTD_KEYS),
  runner: obj([...K.HOST_RUNNER_KEYS, ...K.AGY_ONLY_RUNNER_KEYS], {
    capabilities: obj(K.CAPABILITY_KEYS),
    gateSlot: obj(K.GATE_SLOT_KEYS),
    agyAcknowledgement: obj(K.AGY_ACKNOWLEDGEMENT_KEYS),
    guard: obj(K.AGY_GUARD_KEYS),
    projects: list(),
  }),
});

const CONDUCTOR = obj(K.CONDUCTOR_KEYS, {
  autoStart: obj(K.CONDUCTOR_AUTO_START_KEYS),
  reviewFixRounds: obj(K.CONDUCTOR_REVIEW_FIX_ROUNDS_KEYS),
  workOrders: obj(K.CONDUCTOR_WORK_ORDERS_KEYS),
  watchLogs: obj(K.CONDUCTOR_WATCH_LOGS_KEYS),
  orchestratorTick: obj(K.CONDUCTOR_ORCHESTRATOR_TICK_KEYS, {
    chain: list(),
    caps: obj(K.CONDUCTOR_ORCHESTRATOR_TICK_CAPS_KEYS),
    scratch: obj(K.CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_KEYS, {
      opencode: obj(K.CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_ENTRY_KEYS),
      agy: obj(K.CONDUCTOR_ORCHESTRATOR_TICK_SCRATCH_ENTRY_KEYS),
    }),
  }),
  reaper: obj(K.CONDUCTOR_REAPER_KEYS, {
    repairs: obj(K.CONDUCTOR_REAPER_REPAIR_KINDS),
    worktrees: obj(K.CONDUCTOR_REAPER_WORKTREE_KEYS, {
      extraRoots: list(
        obj(K.CONDUCTOR_REAPER_EXTRA_ROOT_KEYS, { forge: obj(K.CONDUCTOR_REAPER_EXTRA_ROOT_FORGE_KEYS) }),
      ),
    }),
    disk: obj(K.CONDUCTOR_REAPER_DISK_KEYS),
    archive: obj(K.CONDUCTOR_REAPER_ARCHIVE_KEYS, { excludeProjects: list() }),
  }),
});

const POLICY = obj(K.POLICY_KEYS, {
  forbiddenRoutes: list(obj(K.FORBIDDEN_ROUTE_KEYS)),
  providerBudgets: list(obj(K.PROVIDER_BUDGET_KEYS)),
  liveTail: obj(K.LIVE_TAIL_KEYS),
  autoMerge: obj(K.AUTO_MERGE_KEYS),
  conductor: CONDUCTOR,
  board: obj(K.BOARD_KEYS),
  telemetry: obj(K.TELEMETRY_POLICY_KEYS),
  seats: obj(K.SEATS_POLICY_KEYS),
  sentinel: obj(K.SENTINEL_POLICY_KEYS, { invariants: obj(K.SENTINEL_INVARIANTS_KEYS) }),
  merge: obj(K.MERGE_KEYS, {
    repos: {
      names: {
        form: 'quoted',
        node: obj(K.MERGE_REPO_KEYS, {
          mergeRules: obj(K.MERGE_RULE_NAMES),
          veto: obj(K.MERGE_VETO_KEYS),
          prepare: list(),
          requiredContexts: list(),
        }),
      },
    },
  }),
  daemon: obj(K.POLICY_DAEMON_KEYS),
  unitSize: obj(K.UNIT_SIZE_KEYS, { tier1: obj(K.UNIT_SIZE_TIER_KEYS), tier2: obj(K.UNIT_SIZE_TIER_KEYS) }),
  dispatch: obj(K.DISPATCH_POLICY_KEYS),
});

const SEAT = obj(K.V2_SEAT_KEYS, { roles: list() });
const CHAIN = list(obj(K.CHAIN_STEP_KEYS, { triggers: list() }));

/** Both schema versions, and `installation`, the label of the file as a whole. */
export const ROOT = obj([...K.V1_ROOT_KEYS, ...K.V2_ROOT_KEYS, 'installation'], {
  tools: list(),
  hosts: { names: { form: 'host', node: HOST } },
  seats: { item: SEAT, names: { form: 'id', node: LEAF } },
  chains: obj(K.CHAIN_KEYS, Object.fromEntries(K.CHAIN_KEYS.map((role) => [role, CHAIN]))),
  policy: POLICY,
  shelf: obj([...K.SHELF_KEYS, ...K.GIT_SHELF_KEYS]),
  forge: obj([...K.FORGE_KEYS, ...K.GITHUB_FORGE_KEYS]),
  verification: obj(K.VERIFICATION_KEYS, {
    procedures: {
      names: { form: 'key', node: obj(K.PROCEDURE_KEYS, { args: list(), coverage: obj(K.PROCEDURE_COVERAGE_KEYS) }) },
    },
  }),
  waves: obj(K.WAVES_KEYS),
  owner: obj(K.OWNER_KEYS),
  decisions: obj([...K.JEV_DECISIONS_KEYS, ...K.ANSWER_FILE_DECISIONS_KEYS], {
    disabledProjects: list(),
    consumers: obj(K.DECISION_CONSUMERS_KEYS, {
      'knowledge-ranking': obj(K.KNOWLEDGE_RANKING_CONSUMER_KEYS),
      'claim-triage': obj(K.CLAIM_TRIAGE_CONSUMER_KEYS),
      'merge-veto': obj(K.MERGE_VETO_CONSUMER_KEYS),
    }),
  }),
  daemon: obj(K.DAEMON_KEYS, { shadow: obj(K.DAEMON_SHADOW_KEYS) }),
  runner: obj(K.RUNNER_KEYS, { fallbackChain: list(obj(K.SEAT_KEYS)) }),
  worktree: obj(K.WORKTREE_KEYS),
  reviewer: obj(K.REVIEWER_KEYS),
});

/**
 * The two rules the loader writes for the cache folder of a host. They are named
 * and held apart from the list of fixed rules, so that the copy-paste check does
 * not read their texts as a copy of that list.
 */
const CACHE_ROOT_PATH_RULE =
  'must be an absolute path other than "/" with no empty, "." or ".." segment, trailing slash or control character';
const CACHE_ROOT_OVERLAP_RULE =
  'must not be, lie inside or contain the worktreeRoot of its host';

/**
 * The three rules the loader writes for the check-to-app map of a merge
 * repository. They are named and held apart from the list of fixed rules, so
 * that the copy-paste check does not read their texts as a copy of that list.
 */
const CONTEXT_APP_NAME_RULE = 'every name must be listed in requiredContexts';
const CONTEXT_APP_SLUG_RULE = 'every app must match ^[a-z0-9][a-z0-9-]{0,99}$';
const CONTEXT_APP_PREMERGE_RULE =
  'premerge is a commit status and can name no app';

/** Every rule that holds no value. */
const FIXED_RULES: ReadonlySet<string> = new Set([
  'a seat must not hold implementer and a reviewer role',
  'agyAcknowledgement is stale; re-confirm with init or /settings',
  'at least one host must hold the lane-runner role',
  'at least one role is required',
  'does not match the reader',
  'duplicate project id',
  'duplicate provider',
  'duplicate seat id',
  'duplicate slot name',
  'entries must be unique',
  'every alias must match ^[a-z][a-z0-9-]{0,31}$ and hold no secret-shaped value',
  'every key must be a known host role',
  'every project id must be a non-empty id of at most 128 characters with no secret-shaped value',
  'every seat is free and policy.useFreeSeats is false; add a paid or plan-quota seat',
  'exactly one host must hold the orchestrator role',
  'full requires an acknowledgement of the current security text',
  'full requires the declared isolation floor (scoped-worktree filesystem, restricted network egress, process tree termination)',
  'has an unknown key',
  'host name must not contain secret-shaped text; rename it with fleet hosts rename',
  'a host name is too long',
  'invalid host name',
  'invalid JSON',
  'invalid procedure name',
  'key must be <owner>/<repo>',
  'key must not contain secret-shaped text',
  'looks like a placeholder; generate at least 32 random bytes',
  'must be 1 while the bundled runner program dials the server at port + 1',
  'must be 64 to 256 lowercase hex characters (32 to 128 random bytes)',
  'must be "local" or "ssh"',
  'must be "local" when the host holds the orchestrator role',
  'must be "off", "shadow", or "on"',
  'must be a bare provider model id (not model ids with the `openrouter` prefix or model ids with the `opencode` prefix)',
  'must be a boolean',
  'must be a finite number 0.5..50 or null',
  'must be a known agy runner mode',
  'must be a known cost class',
  'must be a known filesystem scope',
  'must be a known forge mode',
  'must be a known host role',
  'must be a known provider',
  'must be a known review tool',
  'must be a known runner kind',
  'must be a known seat role',
  'must be a known trigger',
  'must be a list of distinct roles from first-pass, fix, review, pre-merge',
  'must be a lowercase container name matching ^[a-z0-9][a-z0-9-]*$',
  'must be a non-empty array',
  'must be a non-empty id',
  'must be a non-empty seat identifier',
  'must be a non-empty string',
  'must be a non-negative number',
  'must be a plain data property',
  'must be a positive number',
  'must be a project id (lowercase letters, digits, hyphen)',
  'must be a provider identifier',
  'must be a string',
  'must be a systemd service unit name ending in .service and not starting with "-"',
  'must be a valid GitHub login (1-39 characters of A-Z, a-z, 0-9, or -, with no leading, trailing, or consecutive hyphen)',
  'must be absent when transport is "local"',
  'must be an absolute clone path, different from path',
  'must be an absolute directory path other than "/", with no empty, "." or ".." segment',
  'must be an absolute directory path with no ".." segment',
  'must be an absolute normalised path (not /) with no empty, "." or ".." segment and at most 512 characters',
  'must be an absolute path',
  'must be an absolute path (not /) with no empty, "." or ".." segment',
  'must be an absolute path no longer than 4096 characters',
  'must be an absolute path with no spaces or quotes',
  'must be an absolute path with no spaces, quotes or NUL',
  'must be an array',
  'must be an array of at most 2 distinct tier-1 or tier-2 strings',
  'must be an array of project ids (letters, digits, ".", "_", "-"; at most 64 characters; no duplicates; at most 256 ids)',
  'must be an https URL',
  'must be an ISO 8601 timestamp',
  'must be an object',
  'must be an object with only path, repository, forge',
  'must be an ssh alias',
  'must be base64 of exactly 32 bytes',
  'must be healthy or unhealthy',
  'must be off, record or require',
  'must be one of ask-owner, hold',
  'must be one of collector, phoenix',
  'must be one of human-gate, auto-attest',
  'must be one of local, ci',
  'must be one of worktree, own',
  'must be one of off, on',
  'must be one of off, shadow, act',
  'must be one of off, shadow, live',
  'must be one of summaries, full',
  'must be one of tests, files, checks',
  'must be one of vitest-summary, hexagen-lint-json, eslint-json',
  'must be one single-line command',
  'must be present (no array hole)',
  'must be 1 or 2',
  'must be true',
  'must be unique',
  'must be { owner, repo }',
  'must contain seat ids',
  'must name a declared host',
  'must name a host whose runner is not agy',
  'must name a host with the lane-runner role',
  'must not name its own host',
  'requires runner.guard',
  'must equal owner.publicKey when both are present',
  'must have at most 16 entries',
  'must hold plain data properties only',
  'must map at most 32 safe absolute root paths to numbers from 0 to 1000000',
  'must match ^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+$ and must not start with "-", so it can never be read as an ssh option',
  'must match ^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$',
  'must match ^[a-z0-9][a-z0-9._-]{0,63}$',
  'must match ^[a-z][a-z0-9-]{0,31}$ and hold no secret-shaped value',
  'must not be empty unless mode is off',
  'must not be, lie inside or contain a worktreeRoot, an extra root or its repository',
  'must not contain secret-shaped text',
  'must not contain whitespace, control characters or shell metacharacters',
  'must not exceed decisions.monthlyBudgetUsd',
  'must not have leading or trailing whitespace',
  'must not look like a credential or secret',
  'must not use a reserved key',
  'must be an executable name or path without flag prefix or parent traversal',
  'must be less than intervalSeconds',
  'must leave room for the ssh forward port',
  'derived dial port must be unique across hosts',
  'minFreePercent must be less than clearFreePercent',
  'needs lanes',
  'not accepted on an agy runner',
  'only allowed with state inactive',
  'refused',
  'repeats an earlier root',
  'required',
  'required when enabled',
  'required when the host holds the lane-runner role',
  'required when transport is "ssh"',
  'roles must not repeat',
  'escalation-seat-equals-reviewer',
  'escalation-seat-not-in-fix-chain',
  'unknown-escalation-seat',
  'seat ids must be unique',
  'the candidate is not a schema version 2 file',
  'the host does not hold that role',
  'too many or too long patterns to check',
  'two projects share an alias',
  'unknown key',
  'unknown seat',
  'unknown seat id',
  'unreadable',
  'owner-key-accessor',
  'owner-key-invalid-format',
  'owner-key-invalid-type',
  'owner-key-required',
  'owner-key-secret-shape',
  'owner-key-too-long',
  'owner-section-invalid',
  'owner-section-prototype-pollution',
  'owner-section-unknown-key',
  // The named rules close the list, so that their texts are not a copy of it.
  CACHE_ROOT_PATH_RULE,
  CACHE_ROOT_OVERLAP_RULE,
  CONTEXT_APP_NAME_RULE,
  CONTEXT_APP_SLUG_RULE,
  CONTEXT_APP_PREMERGE_RULE,
]);

/** Rules whose only variable parts are constants of the loader. */
const CONSTANT_RULES: readonly RegExp[] = [
  /^must be an integer \d+\.\.\d+$/,
  /^must be an integer (from|between) \d+ (to|and) \d+$/,
  /^must be an integer 1 or greater$/,
  /^must be a number (from|between) [\d.]+ (to|and) [\d.]+$/,
  /^must be a number greater than 0$/,
  /^must be at most \d+ characters$/,
  /^must be a non-blank string of \d+ to \d+ characters$/,
  /^must be a non-empty array of at most \d+ project ids$/,
  /^must hold \d+ to \d+ entries$/,
  /^must contain at most \d+ seat ids$/,
  /^must list at most \d+ roots$/,
  /^at most \d+ entries$/,
  /^only the first \d+ errors are listed$/,
  new RegExp(`^must be one of ${RUNNER_AVAILABILITY_VALUES.join(', ')}$`),
  new RegExp(`^names must be among ${K.MERGE_RULE_NAMES.join(', ')}$`),
  new RegExp(`^must be one of ${K.MERGE_RULE_MODES.join(', ')}$`),
  /^must be one of active, inactive(, trial)?$/,
  /^must be (a short plain text|an ISO date and time with a zone)$/,
  /^must name a lane-runner host with runner kind "(opencode|agy)"$/,
  /^owner-key-installation-untrusted \((the path is a symlink|the file handle could not be fstat-ed|it is not a regular file|it is not owned by the process uid|the group or other write bit is set|its realpath could not be resolved|its identity could not be statted|identity-changed|a hosts\.\*\.worktreeRoot is malformed|it lies inside a hosts\.\*\.worktreeRoot|it lies inside a git checkout or worktree)\); move the installation file out of every checkout to ~\/\.config\/fleet-v2\/fleet\.json \(0600 in a 0700 directory\) and set FLEET_INSTALLATION_FILE to that path$/,
];

interface FileSeat {
  readonly index: number;
  readonly id: string;
  readonly model: string;
}

function text(record: unknown, key: string): string {
  const value = isRecord(record) ? readOwnDataProperty(record, key) : undefined;
  return typeof value === 'string' ? value.trim() : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function child(value: unknown, key: string): unknown {
  return isRecord(value) ? readOwnDataProperty(value, key) : undefined;
}

function fileSeats(raw: unknown): readonly FileSeat[] {
  const seats = child(raw, 'seats');
  if (!Array.isArray(seats)) {
    return [];
  }
  return Object.keys(seats).map((key) => {
    const seat = child(seats, key);
    return { index: Number(key), id: text(seat, 'id'), model: text(seat, 'model') };
  });
}

/** Rules that quote a value: the written form, and the form without it. */
const SEAT_RULES: readonly {
  readonly pattern: RegExp;
  readonly written: (seat: FileSeat) => string;
  readonly without: (name: string) => string;
}[] = [
  {
    pattern: /^the free seat "[\s\S]*" must not be the only seat of the role$/,
    written: (seat) => `the free seat "${seat.id}" must not be the only seat of the role`,
    without: (name) => `the free ${name} must not be the only seat of the role`,
  },
  {
    pattern: /^seat "[\s\S]*" shares the implementer chain's model family \([\s\S]*\)$/,
    written: (seat) => `seat "${seat.id}" shares the implementer chain's model family (${seat.model})`,
    without: (name) => `the ${name} shares the implementer chain's model family`,
  },
  {
    pattern: /^seat "[\s\S]*" matches the forbidden route \([\s\S]*\)$/,
    written: (seat) => `seat "${seat.id}" matches the forbidden route (${seat.model})`,
    without: (name) => `the ${name} matches the forbidden route`,
  },
];

const VALUE_RULES: readonly (readonly [RegExp, string])[] = [
  [/^no usable seat \([\s\S]*\)$/, 'no usable seat'],
  [/^references unknown seat "[\s\S]*"$/, 'references an unknown seat'],
  [/^model "[\s\S]*" yields an empty model family$/, "the seat's model yields an empty model family"],
  [
    /^seat "[\s\S]*" does not hold the role "(implementer|reviewer|high-risk-reviewer)"$/,
    'the seat does not hold the role "$1"',
  ],
  [
    /^model "[\s\S]*" looks free but costClass is "(paid|plan-quota)"; declare it free or remove it$/,
    'the model looks free but costClass is "$1"; declare it free or remove it',
  ],
];

/** For each seat rule, what each written text is answered as; filled on first use. */
type Written = Map<(typeof SEAT_RULES)[number], ReadonlyMap<string, string>>;

function writtenBy(rule: (typeof SEAT_RULES)[number], seats: readonly FileSeat[]): ReadonlyMap<string, string> {
  const answers = new Map<string, string>();
  for (const seat of seats) {
    const written = rule.written(seat);
    answers.set(written, rule.without(answers.has(written) ? 'seat' : `seat seats[${seat.index}]`));
  }
  return answers;
}

/**
 * A seat id or model can hold the words of another rule, so more than one rule
 * can match a line: the one that wrote this very text answers it.
 */
function seatAnswer(
  matching: readonly (typeof SEAT_RULES)[number][],
  rule: string,
  seats: readonly FileSeat[],
  written: Written,
): string {
  for (const seatRule of matching) {
    let answers = written.get(seatRule);
    if (answers === undefined) {
      answers = writtenBy(seatRule, seats);
      written.set(seatRule, answers);
    }
    const answer = answers.get(rule);
    if (answer !== undefined) {
      return answer;
    }
  }
  return matching[0].without('seat');
}

/** The rule as it may be answered, or undefined for a text that is not known. */
export function positionedRule(
  rule: string,
  seats: readonly FileSeat[] = [],
  written: Written = new Map(),
): string | undefined {
  if (FIXED_RULES.has(rule) || CONSTANT_RULES.some((pattern) => pattern.test(rule))) {
    return rule;
  }
  const seatRules = SEAT_RULES.filter(({ pattern }) => pattern.test(rule));
  if (seatRules.length > 0) {
    return seatAnswer(seatRules, rule, seats, written);
  }
  const value = VALUE_RULES.find(([pattern]) => pattern.test(rule));
  return value === undefined ? undefined : rule.replace(value[0], value[1]);
}

/** The most steps tried for one line before it is given up. */
const MAX_TRIES = 4000;
const MAX_LINE_LENGTH = 2048;
/**
 * The most work for one list of errors, in characters read; a step counts as
 * STEP_WORK of them. The lines left when it is used up are answered as unknown.
 */
const MAX_CALL_WORK = 100_000_000;
const STEP_WORK = 64;
/**
 * No name chosen in the file holds another one below it, so every place a name
 * stands for reads the rest of a line alike: two of them already show that no
 * reading is the only one, and where the readings part.
 */
const PLACES_TRIED = 2;

/** One place of the file that holds chosen names: its keys, and the positions each written name stands for. */
interface Place {
  readonly keys: readonly string[];
  readonly names: ReadonlyMap<string, readonly number[]>;
}

/** What is read from the file once and used for every line. */
type Shared = Pick<Walk, 'seats' | 'places' | 'written' | 'budget'>;

interface Walk {
  readonly line: string;
  readonly seats: readonly FileSeat[];
  readonly written: Written;
  readonly places: Map<object, Place>;
  /** The work left for the whole list of errors. */
  readonly budget: { left: number };
  readonly answers: Set<string>;
  readonly ends: (readonly string[])[];
  tries: number;
}

/** One more step of the line, of `length` characters read. */
function spend(walk: Walk, length: number): void {
  walk.tries += 1;
  walk.budget.left -= STEP_WORK + length;
}

interface Step {
  readonly end: number;
  readonly shown: string;
  readonly node: Node;
  readonly value: unknown;
}

function placeAt(walk: Walk, value: object, form: 'host' | 'key' | 'quoted' | 'id'): Place {
  const known = walk.places.get(value);
  if (known !== undefined) {
    return known;
  }
  const keys = Object.keys(value);
  const names = new Map<string, number[]>();
  const add = (name: string, position: number): void => {
    const positions = names.get(name);
    if (positions === undefined) {
      names.set(name, [position]);
    } else {
      positions.push(position);
    }
  };
  if (form === 'id') {
    for (const seat of walk.seats) {
      add(seat.id, seat.index);
    }
  } else {
    keys.forEach((key, position) => {
      add(form === 'quoted' ? JSON.stringify(key) : key, position);
      const screened = form === 'host' ? screenHostKey(key) : key;
      if (screened !== key) {
        add(screened, position);
      }
    });
  }
  const place = { keys, names };
  walk.places.set(value, place);
  return place;
}

/** Where a chosen name can end: after a quoted name, and after any other. */
const QUOTED_NAME_END = /\]/g;
const NAME_END = /[.:[]/g;

/** Each way the text at `at` can be a name chosen in the file. */
function nameSteps(walk: Walk, node: Node, value: unknown, at: number): Step[] {
  const { line } = walk;
  const names = node.names;
  if (names === undefined || !isRecord(value)) {
    return [];
  }
  const quoted = names.form === 'quoted';
  if (line[at] !== (quoted ? '[' : '.')) {
    return [];
  }
  const found: Step[] = [];
  const place = placeAt(walk, value, names.form);
  const nameEnd = quoted ? QUOTED_NAME_END : NAME_END;
  let from = at + 1;
  nameEnd.lastIndex = from;
  while (walk.tries < MAX_TRIES) {
    const end = nameEnd.exec(line)?.index;
    if (end === undefined) {
      // What was searched after the last separator was read too.
      walk.budget.left -= line.length - from;
      break;
    }
    from = end + 1;
    const name = line.slice(at + 1, end);
    spend(walk, name.length);
    const unnamed = quoted ? /^#(\d+)$/.exec(name) : null;
    const positions = unnamed === null ? (place.names.get(name) ?? []) : [Number(unnamed[1])];
    for (const position of positions.slice(0, PLACES_TRIED)) {
      spend(walk, 0);
      found.push({
        end: quoted ? end + 1 : end,
        shown: `[${position}]`,
        node: names.node,
        value: child(value, place.keys[position]),
      });
    }
  }
  return found;
}

const INDEX = /\[(\d+)\]/y;
const FIXED_KEY = /[^.:[]+/y;

/** Each way the text at `at` goes one step further down the schema. */
function steps(walk: Walk, node: Node, value: unknown, at: number): Step[] {
  const found = nameSteps(walk, node, value, at);
  INDEX.lastIndex = at;
  const index = node.item === undefined ? null : INDEX.exec(walk.line);
  if (node.item !== undefined && index !== null) {
    found.push({ end: INDEX.lastIndex, shown: index[0], node: node.item, value: child(value, index[1]) });
  }
  const separator = at === 0 ? '' : '.';
  if (walk.line.startsWith(separator, at)) {
    FIXED_KEY.lastIndex = at + separator.length;
    const key = FIXED_KEY.exec(walk.line)?.[0];
    const next = key === undefined ? undefined : node.keys?.get(key);
    if (key !== undefined && next !== undefined) {
      found.push({ end: FIXED_KEY.lastIndex, shown: `${separator}${key}`, node: next, value: child(value, key) });
    }
  }
  return found;
}

function visit(walk: Walk, node: Node, value: unknown, at: number, path: readonly string[]): void {
  spend(walk, 0);
  if (walk.tries >= MAX_TRIES) {
    return;
  }
  const atRule = at > 0 && walk.line.startsWith(': ', at);
  if (atRule) {
    walk.budget.left -= walk.line.length - at;
    const rule = positionedRule(walk.line.slice(at + 2), walk.seats, walk.written);
    if (rule !== undefined) {
      walk.answers.add(`${path.join('')}: ${rule}`);
    }
  }
  const further = steps(walk, node, value, at);
  if (atRule || further.length === 0) {
    walk.ends.push(path);
  }
  for (const step of further) {
    visit(walk, step.node, step.value, step.end, [...path, step.shown]);
  }
}

function sharedPath(paths: readonly (readonly string[])[]): string {
  const [first = [], ...others] = paths;
  let length = 0;
  while (length < first.length && others.every((path) => path[length] === first[length])) {
    length += 1;
  }
  return first.slice(0, length).join('') || 'installation';
}

function positionedLine(line: string, raw: unknown, shared: Shared): string {
  const walk: Walk = { line, ...shared, answers: new Set(), ends: [], tries: 0 };
  walk.budget.left -= line.length;
  visit(walk, ROOT, raw, 0, []);
  if (walk.tries >= MAX_TRIES) {
    return 'installation: not valid';
  }
  const [answer] = walk.answers;
  return walk.answers.size === 1 ? answer : `${sharedPath(walk.ends)}: not valid`;
}

/**
 * One line for each error, in the same order, that holds nothing from the file.
 * `raw` is the decoded value the errors are about. `file` is the path that the
 * loader's unreadable, invalid JSON and owner trust lines begin with.
 */
export function positionedErrors(raw: unknown, errors: readonly string[], file?: string): string[] {
  const prefix = file === undefined ? undefined : `${file}: `;
  let shared: Shared | undefined;
  return errors.map((error) => {
    try {
      shared ??= { seats: fileSeats(raw), places: new Map(), written: new Map(), budget: { left: MAX_CALL_WORK } };
      if (shared.budget.left <= 0) {
        return 'installation: not valid';
      }
      // A line that is too long with the path is too long without it: it is not copied.
      const line =
        prefix !== undefined && error.length <= MAX_LINE_LENGTH + prefix.length && error.startsWith(prefix)
          ? `installation: ${error.slice(prefix.length)}`
          : error;
      // A line too long to walk is not read at all.
      return line.length > MAX_LINE_LENGTH ? 'installation: not valid' : positionedLine(line, raw, shared);
    } catch {
      return 'installation: not valid';
    }
  });
}
