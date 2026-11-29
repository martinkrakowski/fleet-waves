/**
 * The pure backfill-links matcher (feature-progress view plan §5, PV6-1):
 * proposes lane links for a project's merged pull requests from branch names
 * and exact unit-id tokens in titles, one proposal per pull request, every
 * ambiguous or unmatched pull request reported instead of guessed. Pure
 * domain code: never throws, never performs anything; untrusted input is read
 * only through `snapshotPlainData` bounded by `BACKFILL_LINKS_PLAIN_DATA_LIMITS`
 * (one bounded enumeration per object, every check cost-bounded), and every
 * refusal is a typed result — never a throw, never a pass.
 */

import type { IsProxy, PlainDataLimits } from '@fleet/shared';
import { snapshotPlainData } from '@fleet/shared';

import {
  CANONICAL_ISO_PATTERN,
  PLAN_ID_PATTERN,
  PLAN_PROJECT_ID_PATTERN,
  PLANNED_LANE_ID_PATTERN,
} from './lane-plan-records.js';
import { isPlanSecretShaped } from './lane-plan-sidecar.js';

/**
 * Resource bounds sized from realistic installation counts (plan §6): the
 * widest stored shape is 200 plans × 300 lanes plus 5,000 links and 500
 * merged pull requests, with byte caps per forge-provided text field.
 */
export const BACKFILL_LINKS_LIMITS = Object.freeze({
  maxPlans: 200,
  maxLanesPerPlan: 300,
  maxExistingLinks: 5000,
  maxPullRequests: 500,
  maxTitleBytes: 200,
  maxHeadRefBytes: 256,
  maxRepositoryBytes: 200,
  maxAliases: 16,
});

/** The snapshot bounds for the whole input: depth 8 (input → plans → plan → lanes → lane → aliases → alias string, with headroom), the array bound is the links cap. */
export const BACKFILL_LINKS_PLAIN_DATA_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 8,
  maxKeys: 24,
  maxArrayLength: 5000,
  maxNodes: 1_048_576,
  maxStringLength: 16_384,
});

/** One lane as the matcher needs it. */
export interface BackfillLaneInput {
  readonly laneId: string;
  readonly aliases: readonly string[];
}

/** One plan's lanes as the matcher needs them; stored records carry more fields and are accepted. */
export interface BackfillPlanInput {
  readonly planId: string;
  readonly lanes: readonly BackfillLaneInput[];
}

/** One stored link; `planId` is null for a lane with no plan. */
export interface BackfillExistingLinkInput {
  readonly repository: string;
  readonly number: number;
  readonly planId: string | null;
  readonly laneId: string;
}

/** One merged pull request as the forge read returns it. */
export interface BackfillMergedPullRequestInput {
  readonly number: number;
  readonly headRef: string;
  readonly title: string;
  readonly mergedAtIso: string;
}

export interface BackfillLinksInput {
  readonly projectId: string;
  readonly repository: string;
  readonly plans: readonly BackfillPlanInput[];
  readonly existingLinks: readonly BackfillExistingLinkInput[];
  readonly mergedPullRequests: readonly BackfillMergedPullRequestInput[];
}

export type BackfillMatchedBy = 'branch' | 'title' | 'both';

/** The one proposal a pull request may carry; `laneId` is the lane's current id, an alias match resolved. */
export interface BackfillProposal {
  readonly repository: string;
  readonly number: number;
  readonly projectId: string;
  readonly planId: string;
  readonly laneId: string;
  readonly matchedBy: BackfillMatchedBy;
}

export interface BackfillCandidate {
  readonly planId: string;
  readonly laneId: string;
}

export interface BackfillAmbiguous {
  readonly repository: string;
  readonly number: number;
  readonly candidates: readonly BackfillCandidate[];
}

export interface BackfillUnmatched {
  readonly repository: string;
  readonly number: number;
}

export interface BackfillAlreadyLinked {
  readonly repository: string;
  readonly number: number;
  readonly planId: string | null;
  readonly laneId: string;
}

export type ProposeBackfillLinksResult =
  | {
      readonly ok: true;
      readonly proposals: readonly BackfillProposal[];
      readonly ambiguous: readonly BackfillAmbiguous[];
      readonly unmatched: readonly BackfillUnmatched[];
      readonly alreadyLinked: readonly BackfillAlreadyLinked[];
    }
  | {
      readonly ok: false;
      readonly code: 'invalid' | 'hostile';
      readonly reason: string;
    };

/** Prototype-polluting keys are refused by name, never matched dynamically. */
const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/**
 * The unit-id token alphabet: the id patterns' characters, plus every Unicode
 * letter or digit — a token is bounded on both sides by the string ends or a
 * separator that is neither alphanumeric (Unicode-aware) nor one of `._-`, so
 * `PV1é` is the single token `PV1é` (never `PV1`) and `PV1` never matches
 * `PV10` or prose.
 */
const TOKEN_SEPARATOR = /[^\p{L}\p{N}._-]+/u;

/** The link key separator: refused by every text check in this module, so it cannot collide. */
const KEY_SEPARATOR = '\u0000';

const REPOSITORY_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)?$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The record's own enumerable string keys, or null when one is a
 * prototype-polluting key. The value is the frozen plain snapshot, so one
 * `Object.keys` over it is O(own keys) and reads nothing but the copy.
 */
function readableKeys(record: Record<string, unknown>): readonly string[] | null {
  const keys = Object.keys(record);
  for (const key of keys) {
    if (POLLUTING_KEYS.includes(key)) {
      return null;
    }
  }
  return keys;
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function isForbiddenTextCodePoint(codePoint: number): boolean {
  if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f)) {
    return true;
  }
  if (codePoint === 0x2028 || codePoint === 0x2029) {
    return true;
  }
  if (codePoint >= 0x202a && codePoint <= 0x202e) {
    return true;
  }
  return codePoint >= 0x2066 && codePoint <= 0x2069;
}

/** A bounded plain-text field: non-empty, byte-capped, control-character-free and never secret-shaped. */
function textError(value: unknown, maxBytes: number, label: string): string | null {
  if (typeof value !== 'string') {
    return `${label} must be a string`;
  }
  if (isPlanSecretShaped(value)) {
    return `${label} contains a secret-shaped value and was refused`;
  }
  if (value.length === 0 || utf8Bytes(value) > maxBytes) {
    return `${label} must be plain text of at most ${maxBytes} bytes`;
  }
  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.codePointAt(index);
    if (codePoint !== undefined && isForbiddenTextCodePoint(codePoint)) {
      return `${label} must be plain text of at most ${maxBytes} bytes`;
    }
  }
  return null;
}

function idError(value: unknown, pattern: RegExp, label: string): string | null {
  if (typeof value !== 'string') {
    return `${label} must be a string`;
  }
  if (isPlanSecretShaped(value)) {
    return `${label} contains a secret-shaped value and was refused`;
  }
  if (!pattern.test(value)) {
    return `${label} must be a plain id`;
  }
  return null;
}

function prNumberError(value: unknown, label: string): string | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    return `${label} must be a positive integer`;
  }
  return null;
}

function linkKey(repository: string, number: number): string {
  return `${repository}${KEY_SEPARATOR}${String(number)}`;
}

interface ValidatedLane {
  readonly laneId: string;
  readonly aliases: readonly string[];
}

interface ValidatedPlan {
  readonly planId: string;
  readonly lanes: readonly ValidatedLane[];
}

interface ValidatedExistingLink {
  readonly repository: string;
  readonly number: number;
  readonly planId: string | null;
  readonly laneId: string;
}

interface ValidatedMergedPullRequest {
  readonly number: number;
  readonly headRef: string;
  readonly title: string;
  readonly mergedAtIso: string;
}

interface ValidatedInput {
  readonly projectId: string;
  readonly repository: string;
  readonly plans: readonly ValidatedPlan[];
  readonly existingLinks: readonly ValidatedExistingLink[];
  readonly mergedPullRequests: readonly ValidatedMergedPullRequest[];
}

type ValidateResult =
  | { readonly ok: true; readonly input: ValidatedInput }
  | { readonly ok: false; readonly code: 'invalid' | 'hostile'; readonly reason: string };

/** A field validator's answer: a validated value, or a refusal with its code. */
type FieldResult<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'invalid'; readonly reason: string }
  | { readonly kind: 'hostile'; readonly reason: string };

/** An array field: an over-length array is a resource bound (`hostile`), a non-array is a shape error. */
function arrayField(value: unknown, maxLength: number, label: string): FieldResult<readonly unknown[]> {
  if (!Array.isArray(value)) {
    return { kind: 'invalid', reason: `${label} must be an array` };
  }
  if (value.length > maxLength) {
    return { kind: 'hostile', reason: `${label} must hold at most ${maxLength} entries` };
  }
  return { kind: 'ok', value: value as readonly unknown[] };
}

/**
 * Validates the frozen plain snapshot. Every check is O(own keys) or O(items)
 * over already-enumerated copies; the first error wins and is reported with a
 * path-shaped label only — never a value.
 */
function validateSnapshot(value: unknown): ValidateResult {
  if (!isRecord(value)) {
    return { ok: false, code: 'hostile', reason: 'the input is not a plain record' };
  }
  const keys = readableKeys(value);
  if (keys === null) {
    return { ok: false, code: 'hostile', reason: 'the input carries a prototype-polluting key' };
  }
  for (const required of ['projectId', 'repository', 'plans', 'existingLinks', 'mergedPullRequests']) {
    if (!keys.includes(required)) {
      return { ok: false, code: 'invalid', reason: `the input must have the key ${required}` };
    }
  }
  if (keys.length !== 5) {
    return {
      ok: false,
      code: 'invalid',
      reason: 'the input must have exactly the keys projectId, repository, plans, existingLinks and mergedPullRequests',
    };
  }
  const projectId = idError(value['projectId'], PLAN_PROJECT_ID_PATTERN, 'projectId');
  if (projectId !== null) {
    return { ok: false, code: 'invalid', reason: projectId };
  }
  const repository = textError(value['repository'], BACKFILL_LINKS_LIMITS.maxRepositoryBytes, 'repository');
  if (repository !== null) {
    return { ok: false, code: 'invalid', reason: repository };
  }
  if (!REPOSITORY_PATTERN.test(value['repository'] as string)) {
    return { ok: false, code: 'invalid', reason: 'repository must be a repository name' };
  }
  const plans = validatePlans(value['plans']);
  if (plans.kind !== 'ok') {
    return { ok: false, code: plans.kind, reason: plans.reason };
  }
  const existingLinks = validateExistingLinks(value['existingLinks']);
  if (existingLinks.kind !== 'ok') {
    return { ok: false, code: existingLinks.kind, reason: existingLinks.reason };
  }
  const mergedPullRequests = validateMergedPullRequests(value['mergedPullRequests']);
  if (mergedPullRequests.kind !== 'ok') {
    return { ok: false, code: mergedPullRequests.kind, reason: mergedPullRequests.reason };
  }
  return {
    ok: true,
    input: {
      projectId: value['projectId'] as string,
      repository: value['repository'] as string,
      plans: plans.value,
      existingLinks: existingLinks.value,
      mergedPullRequests: mergedPullRequests.value,
    },
  };
}

/** Validates the plans array; an over-count is a resource-bound refusal. */
function validatePlans(value: unknown): FieldResult<readonly ValidatedPlan[]> {
  const entries = arrayField(value, BACKFILL_LINKS_LIMITS.maxPlans, 'plans');
  if (entries.kind !== 'ok') {
    return entries;
  }
  const plans: ValidatedPlan[] = [];
  for (const entry of entries.value) {
    if (!isRecord(entry)) {
      return { kind: 'invalid', reason: 'each plan must be a record' };
    }
    const keys = readableKeys(entry);
    if (keys === null) {
      return { kind: 'hostile', reason: 'each plan must not carry a prototype-polluting key' };
    }
    if (!keys.includes('planId') || !keys.includes('lanes')) {
      return { kind: 'invalid', reason: 'each plan must have the keys planId and lanes' };
    }
    const planId = idError(entry['planId'], PLAN_ID_PATTERN, 'plan.planId');
    if (planId !== null) {
      return { kind: 'invalid', reason: planId };
    }
    const lanes = validateLanes(entry['lanes']);
    if (lanes.kind !== 'ok') {
      return lanes;
    }
    plans.push({ planId: entry['planId'] as string, lanes: lanes.value });
  }
  return { kind: 'ok', value: plans };
}

function validateLanes(value: unknown): FieldResult<readonly ValidatedLane[]> {
  const entries = arrayField(value, BACKFILL_LINKS_LIMITS.maxLanesPerPlan, 'plan.lanes');
  if (entries.kind !== 'ok') {
    return entries;
  }
  const lanes: ValidatedLane[] = [];
  for (const entry of entries.value) {
    if (!isRecord(entry)) {
      return { kind: 'invalid', reason: 'each lane must be a record' };
    }
    const keys = readableKeys(entry);
    if (keys === null) {
      return { kind: 'hostile', reason: 'each lane must not carry a prototype-polluting key' };
    }
    if (!keys.includes('laneId') || !keys.includes('aliases')) {
      return { kind: 'invalid', reason: 'each lane must have the keys laneId and aliases' };
    }
    const laneId = idError(entry['laneId'], PLANNED_LANE_ID_PATTERN, 'lane.laneId');
    if (laneId !== null) {
      return { kind: 'invalid', reason: laneId };
    }
    const aliases = validateAliases(entry['aliases']);
    if (aliases.kind !== 'ok') {
      return aliases;
    }
    lanes.push({ laneId: entry['laneId'] as string, aliases: aliases.value });
  }
  return { kind: 'ok', value: lanes };
}

function validateAliases(value: unknown): FieldResult<readonly string[]> {
  const entries = arrayField(value, BACKFILL_LINKS_LIMITS.maxAliases, 'lane.aliases');
  if (entries.kind !== 'ok') {
    return entries;
  }
  const aliases: string[] = [];
  for (const entry of entries.value) {
    const alias = idError(entry, PLANNED_LANE_ID_PATTERN, 'lane alias');
    if (alias !== null) {
      return { kind: 'invalid', reason: alias };
    }
    aliases.push(entry as string);
  }
  return { kind: 'ok', value: aliases };
}

function validateExistingLinks(value: unknown): FieldResult<readonly ValidatedExistingLink[]> {
  const entries = arrayField(value, BACKFILL_LINKS_LIMITS.maxExistingLinks, 'existingLinks');
  if (entries.kind !== 'ok') {
    return entries;
  }
  const links: ValidatedExistingLink[] = [];
  for (const entry of entries.value) {
    if (!isRecord(entry)) {
      return { kind: 'invalid', reason: 'each existing link must be a record' };
    }
    const keys = readableKeys(entry);
    if (keys === null) {
      return { kind: 'hostile', reason: 'each existing link must not carry a prototype-polluting key' };
    }
    for (const required of ['repository', 'number', 'planId', 'laneId']) {
      if (!keys.includes(required)) {
        return { kind: 'invalid', reason: `each existing link must have the key ${required}` };
      }
    }
    const repository = textError(entry['repository'], BACKFILL_LINKS_LIMITS.maxRepositoryBytes, 'link.repository');
    if (repository !== null) {
      return { kind: 'invalid', reason: repository };
    }
    const number = prNumberError(entry['number'], 'link.number');
    if (number !== null) {
      return { kind: 'invalid', reason: number };
    }
    const rawPlanId = entry['planId'];
    if (rawPlanId !== null) {
      const planId = idError(rawPlanId, PLAN_ID_PATTERN, 'link.planId');
      if (planId !== null) {
        return { kind: 'invalid', reason: planId };
      }
    }
    const laneId = idError(entry['laneId'], PLANNED_LANE_ID_PATTERN, 'link.laneId');
    if (laneId !== null) {
      return { kind: 'invalid', reason: laneId };
    }
    links.push({
      repository: entry['repository'] as string,
      number: entry['number'] as number,
      planId: (rawPlanId ?? null) as string | null,
      laneId: entry['laneId'] as string,
    });
  }
  return { kind: 'ok', value: links };
}

function validateMergedPullRequests(value: unknown): FieldResult<readonly ValidatedMergedPullRequest[]> {
  const entries = arrayField(value, BACKFILL_LINKS_LIMITS.maxPullRequests, 'mergedPullRequests');
  if (entries.kind !== 'ok') {
    return entries;
  }
  const pullRequests: ValidatedMergedPullRequest[] = [];
  for (const entry of entries.value) {
    if (!isRecord(entry)) {
      return { kind: 'invalid', reason: 'each merged pull request must be a record' };
    }
    const keys = readableKeys(entry);
    if (keys === null) {
      return { kind: 'hostile', reason: 'each merged pull request must not carry a prototype-polluting key' };
    }
    for (const required of ['number', 'headRef', 'title', 'mergedAtIso']) {
      if (!keys.includes(required)) {
        return { kind: 'invalid', reason: `each merged pull request must have the key ${required}` };
      }
    }
    const number = prNumberError(entry['number'], 'pull request number');
    if (number !== null) {
      return { kind: 'invalid', reason: number };
    }
    const headRef = textError(entry['headRef'], BACKFILL_LINKS_LIMITS.maxHeadRefBytes, 'pull request headRef');
    if (headRef !== null) {
      return { kind: 'invalid', reason: headRef };
    }
    const title = textError(entry['title'], BACKFILL_LINKS_LIMITS.maxTitleBytes, 'pull request title');
    if (title !== null) {
      return { kind: 'invalid', reason: title };
    }
    const mergedAtIso = entry['mergedAtIso'];
    if (typeof mergedAtIso !== 'string' || !CANONICAL_ISO_PATTERN.test(mergedAtIso)) {
      return { kind: 'invalid', reason: 'pull request mergedAtIso must be a canonical UTC ISO-8601 time' };
    }
    pullRequests.push({
      number: entry['number'] as number,
      headRef: entry['headRef'] as string,
      title: entry['title'] as string,
      mergedAtIso,
    });
  }
  return { kind: 'ok', value: pullRequests };
}

/** The id tokens a branch may carry: the exact head ref and its trailing `/`-segment. */
function branchTokensOf(headRef: string): readonly string[] {
  const slash = headRef.lastIndexOf('/');
  if (slash < 0 || slash + 1 === headRef.length) {
    return [headRef];
  }
  return [headRef, headRef.slice(slash + 1)];
}

/**
 * The pure matcher: every merged pull request, sorted deterministically by
 * number ascending, gets at most one proposal. Candidates come from the plans'
 * lane ids and aliases (an alias match resolves to the lane's current id);
 * branch matches use the exact head ref or its trailing `/<id>` segment
 * (`feat/<id>`, `fix/<id>` and `<planId>/<id>` included), title matches use
 * exact unit-id tokens bounded by string ends or non-id separators, so `PV1`
 * never matches `PV10` and a prose word matches only when it equals the id.
 * Already-linked `(repository, number)` pairs are reported, never proposed;
 * ambiguous matches carry every candidate; nothing throws.
 */
export function proposeBackfillLinks(input: unknown, isProxy: IsProxy): ProposeBackfillLinksResult {
  if (typeof isProxy !== 'function') {
    return { ok: false, code: 'hostile', reason: 'the Proxy detector must be a function' };
  }
  const snapped = snapshotPlainData(input, isProxy, BACKFILL_LINKS_PLAIN_DATA_LIMITS);
  if (!snapped.ok) {
    return { ok: false, code: 'hostile', reason: `hostile input refused (${snapped.reason})` };
  }
  const validated = validateSnapshot(snapped.value);
  if (!validated.ok) {
    return validated;
  }
  const { projectId, repository, plans, existingLinks, mergedPullRequests } = validated.input;

  // One id → candidates index built once, so a PR's match work is O(its own
  // tokens) and never rescans every lane. Deduplication per id is a Set of
  // candidate keys, so building the index stays O(own keys) per insertion —
  // never a scan of the accumulated list.
  const candidatesById = new Map<string, Map<string, BackfillCandidate>>();
  for (const plan of plans) {
    for (const lane of plan.lanes) {
      const candidate: BackfillCandidate = { planId: plan.planId, laneId: lane.laneId };
      const candidateKey = `${plan.planId}${KEY_SEPARATOR}${lane.laneId}`;
      for (const id of [lane.laneId, ...lane.aliases]) {
        let byKey = candidatesById.get(id);
        if (byKey === undefined) {
          byKey = new Map();
          candidatesById.set(id, byKey);
        }
        if (!byKey.has(candidateKey)) {
          byKey.set(candidateKey, candidate);
        }
      }
    }
  }

  const linked = new Set<string>();
  for (const link of existingLinks) {
    linked.add(linkKey(link.repository, link.number));
  }

  const proposals: BackfillProposal[] = [];
  const ambiguous: BackfillAmbiguous[] = [];
  const unmatched: BackfillUnmatched[] = [];
  const alreadyLinked: BackfillAlreadyLinked[] = [];

  const sorted = [...mergedPullRequests].sort((left, right) => left.number - right.number);
  const seenNumbers = new Set<number>();
  for (const pullRequest of sorted) {
    if (seenNumbers.has(pullRequest.number)) {
      continue;
    }
    seenNumbers.add(pullRequest.number);
    if (linked.has(linkKey(repository, pullRequest.number))) {
      const existing = existingLinks.find(
        (link) => link.repository === repository && link.number === pullRequest.number,
      );
      alreadyLinked.push({
        repository,
        number: pullRequest.number,
        planId: existing?.planId ?? null,
        laneId: existing?.laneId ?? '',
      });
      continue;
    }

    // One candidate per distinct (planId, laneId), carrying how it matched.
    const matched = new Map<string, { candidate: BackfillCandidate; branch: boolean; title: boolean }>();
    const consider = (id: string, viaBranch: boolean, viaTitle: boolean): void => {
      const candidates = candidatesById.get(id);
      if (candidates === undefined) {
        return;
      }
      for (const candidate of candidates.values()) {
        const mapKey = `${candidate.planId}${KEY_SEPARATOR}${candidate.laneId}`;
        const known = matched.get(mapKey);
        if (known === undefined) {
          matched.set(mapKey, { candidate, branch: viaBranch, title: viaTitle });
          continue;
        }
        if (viaBranch) {
          known.branch = true;
        }
        if (viaTitle) {
          known.title = true;
        }
      }
    };
    for (const token of branchTokensOf(pullRequest.headRef)) {
      consider(token, true, false);
    }
    for (const token of pullRequest.title.split(TOKEN_SEPARATOR)) {
      consider(token, false, true);
    }

    if (matched.size === 0) {
      unmatched.push({ repository, number: pullRequest.number });
      continue;
    }
    if (matched.size > 1) {
      ambiguous.push({
        repository,
        number: pullRequest.number,
        candidates: [...matched.values()].map((entry) => entry.candidate),
      });
      continue;
    }
    const only = [...matched.values()][0];
    const matchedBy: BackfillMatchedBy =
      only.branch && only.title ? 'both' : only.branch ? 'branch' : 'title';
    proposals.push({
      repository,
      number: pullRequest.number,
      projectId,
      planId: only.candidate.planId,
      laneId: only.candidate.laneId,
      matchedBy,
    });
  }

  return { ok: true, proposals, ambiguous, unmatched, alreadyLinked };
}
