/**
 * Plan deterministic, budget-bounded parts for reviewing a changed-file diff.
 *
 * A source file and the test with the same base name are kept in one part
 * whenever that pair fits the budget. `.test`/`.spec` suffixes and a
 * `__tests__` directory identify tests. Groups are packed with one linear
 * first-fit-decreasing pass into at most six parts; there is no search and no
 * recursion. The result is either a complete ordered plan or a typed refusal;
 * no file is ever dropped.
 *
 * Hostile input is snapshotted once before it is read. The accepted input has
 * at most 2000 files, each with an own-data-property `path` and `diffBytes`.
 */
import { snapshotPlainData } from "@fleet/shared";
import type { IsProxy, PlainDataLimits } from "@fleet/shared";

/** One changed file and the size of its diff. */
export interface ReviewFile {
  readonly path: string;
  readonly diffBytes: number;
}

/** One bounded review part. */
export interface ReviewPart {
  readonly files: readonly ReviewFile[];
  readonly diffBytes: number;
}

/** The typed result of a review-part plan. */
export type ReviewPartsResult =
  | { readonly ok: true; readonly parts: readonly ReviewPart[] }
  | { readonly ok: false; readonly reason: "invalid-input" }
  | { readonly ok: false; readonly reason: "over-bound" }
  | {
      readonly ok: false;
      readonly reason: "cannot-split";
      readonly cause: "file-too-large";
      readonly path: string;
    }
  | {
      readonly ok: false;
      readonly reason: "cannot-split";
      readonly cause: "too-many-parts";
    };

/** The largest accepted changed-file list. */
export const REVIEW_PARTS_MAX_FILES = 2000;

/** The largest number of parts one plan may contain. */
export const REVIEW_PARTS_MAX_PARTS = 6;

const INVALID: ReviewPartsResult = Object.freeze({
  ok: false,
  reason: "invalid-input",
});
const OVER_BOUND: ReviewPartsResult = Object.freeze({
  ok: false,
  reason: "over-bound",
});

const REVIEW_PARTS_SNAPSHOT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 8,
  // One extra slot lets the planner distinguish the documented 2000-file
  // boundary from an array that is too large to snapshot safely.
  maxArrayLength: REVIEW_PARTS_MAX_FILES + 1,
  maxNodes: 8_192,
  maxStringLength: 4_096,
});

interface DiffSized {
  readonly diffBytes: number;
}

interface IndexedFile extends DiffSized {
  readonly file: ReviewFile;
  readonly index: number;
  readonly stem: string;
  readonly isTest: boolean;
}

interface ReviewGroup extends DiffSized {
  readonly files: readonly IndexedFile[];
  readonly diffBytes: number;
  readonly firstIndex: number;
}

interface OpenPart {
  readonly files: IndexedFile[];
  diffBytes: number;
  firstIndex: number;
}

interface StemName {
  readonly stem: string;
  readonly isTest: boolean;
}

const RADIX_BUCKETS = 256;
const DIFF_RADIX_PASSES = 7;
const INDEX_RADIX_PASSES = 2;

/** Stable ascending radix sort for bounded non-negative integers. */
function radixSort<T>(
  values: readonly T[],
  valueAt: (value: T) => number,
  passes: number,
): T[] {
  let sorted = [...values];
  for (let pass = 0; pass < passes; pass += 1) {
    const shift = pass * 8;
    const counts = new Uint32Array(RADIX_BUCKETS);
    for (const value of sorted) {
      const digit = Math.floor(valueAt(value) / 2 ** shift) % RADIX_BUCKETS;
      counts[digit] += 1;
    }
    let offset = 0;
    for (let bucket = 0; bucket < RADIX_BUCKETS; bucket += 1) {
      const count = counts[bucket] as number;
      counts[bucket] = offset;
      offset += count;
    }
    const next = new Array<T>(sorted.length);
    for (const value of sorted) {
      const digit = Math.floor(valueAt(value) / 2 ** shift) % RADIX_BUCKETS;
      next[counts[digit] as number] = value;
      counts[digit] += 1;
    }
    sorted = next;
  }
  return sorted;
}

/** Stable ascending radix sort for non-negative safe byte counts. */
function radixSortByDiffBytes<T extends DiffSized>(values: readonly T[]): T[] {
  return radixSort(values, (value) => value.diffBytes, DIFF_RADIX_PASSES);
}

/** Stable ascending radix sort for bounded input indexes. */
function radixSortByIndex(files: readonly IndexedFile[]): IndexedFile[] {
  return radixSort(files, (file) => file.index, INDEX_RADIX_PASSES);
}

/** Descending radix sort that keeps input order among equal byte counts. */
function radixSortByDiffBytesDescending<T extends DiffSized>(
  values: readonly T[],
): T[] {
  const descending = radixSortByDiffBytes(values).reverse();
  const stable = new Array<T>(descending.length);
  let writeIndex = 0;
  let start = 0;
  while (start < descending.length) {
    let end = start + 1;
    const bytes = (descending[start] as T).diffBytes;
    while (end < descending.length) {
      if ((descending[end] as T).diffBytes !== bytes) {
        break;
      }
      end += 1;
    }
    for (let index = end - 1; index >= start; index -= 1) {
      stable[writeIndex] = descending[index] as T;
      writeIndex += 1;
    }
    start = end;
  }
  return stable;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readChangedFile(value: unknown): ReviewFile | null {
  if (!isRecord(value)) {
    return null;
  }
  const keys = Object.keys(value);
  if (
    keys.length !== 2 ||
    !keys.includes("path") ||
    !keys.includes("diffBytes")
  ) {
    return null;
  }
  const path = value.path;
  const diffBytes = value.diffBytes;
  if (
    typeof path !== "string" ||
    path.length === 0 ||
    typeof diffBytes !== "number" ||
    !Number.isSafeInteger(diffBytes) ||
    diffBytes < 0
  ) {
    return null;
  }
  return Object.freeze({ path, diffBytes });
}

function readChangedFiles(value: readonly unknown[]): ReviewFile[] | null {
  const files: ReviewFile[] = [];
  const paths = new Set<string>();
  for (const item of value) {
    const file = readChangedFile(item);
    if (file === null || paths.has(file.path)) {
      return null;
    }
    paths.add(file.path);
    files.push(file);
  }
  return files;
}

/** The logical base name shared by a source file and its test. */
function stemName(path: string): StemName {
  const separator = path.lastIndexOf("/");
  const directory = separator === -1 ? "" : path.slice(0, separator);
  const basename = separator === -1 ? path : path.slice(separator + 1);
  const directoryParts = directory.length === 0 ? [] : directory.split("/");
  const isTestDirectory = directoryParts.includes("__tests__");

  const testMatch = /^(.*)\.(?:test|spec)\.[^./]+$/.exec(basename);
  let baseName: string;
  if (testMatch !== null) {
    baseName = testMatch[1] as string;
  } else {
    const extension = basename.lastIndexOf(".");
    baseName = extension > 0 ? basename.slice(0, extension) : basename;
  }

  return {
    stem: baseName,
    isTest: isTestDirectory || testMatch !== null,
  };
}

/** True when the values fit together without exceeding the safe byte budget. */
function fitsTogether(left: number, right: number, budget: number): boolean {
  return left <= budget - right;
}

function makeGroup(files: readonly IndexedFile[]): ReviewGroup {
  const ordered = [...files].sort((left, right) => left.index - right.index);
  let diffBytes = 0;
  let firstIndex = ordered[0]?.index ?? 0;
  for (const file of ordered) {
    diffBytes += file.file.diffBytes;
    firstIndex = Math.min(firstIndex, file.index);
  }
  return {
    files: Object.freeze(ordered),
    diffBytes,
    firstIndex,
  };
}

function makeIndexedFiles(
  files: readonly ReviewFile[],
): readonly IndexedFile[] {
  return Object.freeze(
    files.map((file, index) => {
      const name = stemName(file.path);
      return Object.freeze({
        file,
        diffBytes: file.diffBytes,
        index,
        stem: name.stem,
        isTest: name.isTest,
      });
    }),
  );
}

/**
 * Pair sources and tests with the same base name. The largest source is
 * matched with the smallest remaining test when they fit; when it cannot fit
 * even that smallest test, it cannot fit any remaining test and stays alone.
 * This gives a maximal one-to-one pairing in one linear pass after two
 * stable linear-time radix sorts.
 */
function pairStemFiles(
  files: readonly IndexedFile[],
  budget: number,
): readonly ReviewGroup[] {
  const sources = radixSortByDiffBytesDescending(
    files.filter((file) => !file.isTest),
  );
  const tests = radixSortByDiffBytes(files.filter((file) => file.isTest));
  const groups: ReviewGroup[] = [];
  let sourceIndex = 0;
  let testIndex = 0;

  while (sourceIndex < sources.length && testIndex < tests.length) {
    const source = sources[sourceIndex] as IndexedFile;
    const test = tests[testIndex] as IndexedFile;
    if (fitsTogether(source.diffBytes, test.diffBytes, budget)) {
      groups.push(makeGroup([source, test]));
      sourceIndex += 1;
      testIndex += 1;
    } else {
      groups.push(makeGroup([source]));
      sourceIndex += 1;
    }
  }

  for (; sourceIndex < sources.length; sourceIndex += 1) {
    groups.push(makeGroup([sources[sourceIndex] as IndexedFile]));
  }
  for (; testIndex < tests.length; testIndex += 1) {
    groups.push(makeGroup([tests[testIndex] as IndexedFile]));
  }
  return groups;
}

function buildGroups(
  files: readonly IndexedFile[],
  budget: number,
): readonly ReviewGroup[] {
  const byStem = new Map<string, IndexedFile[]>();
  for (const file of files) {
    const bucket = byStem.get(file.stem);
    if (bucket === undefined) {
      byStem.set(file.stem, [file]);
    } else {
      bucket.push(file);
    }
  }

  const groups: ReviewGroup[] = [];
  for (const bucket of byStem.values()) {
    groups.push(...pairStemFiles(bucket, budget));
  }
  return groups;
}

/**
 * Pack groups with first-fit-decreasing: largest group first, each group into
 * the first open part that fits, opening a new part only when none fits. The
 * pass is O(P * G) with P capped at six and G at the file count, so the whole
 * plan stays linear in the input size. Returns null when a seventh part would
 * be required.
 */
function packFirstFitDecreasing(
  groups: readonly ReviewGroup[],
  budget: number,
): readonly ReviewPart[] | null {
  const descending = radixSortByDiffBytesDescending(groups);
  const openParts: OpenPart[] = [];

  for (const group of descending) {
    let target = -1;
    for (let index = 0; index < openParts.length; index += 1) {
      const part = openParts[index] as OpenPart;
      if (group.diffBytes <= budget - part.diffBytes) {
        target = index;
        break;
      }
    }
    if (target === -1) {
      if (openParts.length === REVIEW_PARTS_MAX_PARTS) {
        return null;
      }
      openParts.push({
        files: [...group.files],
        diffBytes: group.diffBytes,
        firstIndex: group.firstIndex,
      });
    } else {
      const part = openParts[target] as OpenPart;
      part.files.push(...group.files);
      part.diffBytes += group.diffBytes;
      part.firstIndex = Math.min(part.firstIndex, group.firstIndex);
    }
  }

  const parts = openParts
    .slice()
    .sort((left, right) => left.firstIndex - right.firstIndex)
    .map((part) => reviewPart(part.files, part.diffBytes));
  return Object.freeze(parts);
}

function reviewPart(
  files: readonly IndexedFile[],
  diffBytes: number,
): ReviewPart {
  const orderedFiles = Object.freeze(
    radixSortByIndex(files).map((entry) => entry.file),
  );
  return Object.freeze({ files: orderedFiles, diffBytes });
}

function fileTooLarge(path: string): ReviewPartsResult {
  return Object.freeze({
    ok: false,
    reason: "cannot-split",
    cause: "file-too-large",
    path,
  });
}

function tooManyParts(): ReviewPartsResult {
  return Object.freeze({
    ok: false,
    reason: "cannot-split",
    cause: "too-many-parts",
  });
}

/**
 * Plan a bounded review of changed files.
 *
 * `changedFiles` must be a dense array of records with exactly the own data
 * properties `path` and `diffBytes`; paths must be unique, non-empty strings
 * of at most 4096 characters; diff sizes must be non-negative safe integers.
 * `byteBudget` must be a positive safe integer. `isProxy` must be a trusted,
 * accurate, side-effect-free Proxy detector, as required by the shared
 * snapshot kernel. Each caller value is snapshotted once before it is read.
 * Invalid or hostile input returns `invalid-input`, more than 2000 files
 * returns `over-bound`, and a file larger than the budget or a plan needing a
 * seventh part returns a typed `cannot-split` result.
 *
 * Parts are ordered by their first input file, and files within a part retain
 * input order. Cost: one own-key enumeration per snapshotted record plus O(F)
 * item work, with F capped at the named 2000-file constant. Stable radix
 * sorting uses seven fixed passes over byte counts and two over input
 * indexes. The first-fit-decreasing pass is O(P * F) with P capped at six, so
 * the total stays O(F) time and O(F) space, with no recursion or search.
 */
export function planReviewParts(
  changedFiles: unknown,
  byteBudget: unknown,
  isProxy: IsProxy,
): ReviewPartsResult {
  try {
    const filesSnapshot = snapshotPlainData(
      changedFiles,
      isProxy,
      REVIEW_PARTS_SNAPSHOT_LIMITS,
    );
    if (!filesSnapshot.ok) {
      if (
        filesSnapshot.reason === "too-many-items" &&
        filesSnapshot.path === null
      ) {
        return OVER_BOUND;
      }
      return INVALID;
    }
    if (!Array.isArray(filesSnapshot.value)) {
      return INVALID;
    }
    const snapshotFiles: readonly unknown[] = filesSnapshot.value;
    if (snapshotFiles.length > REVIEW_PARTS_MAX_FILES) {
      return OVER_BOUND;
    }
    const files = readChangedFiles(snapshotFiles);
    if (files === null) {
      return INVALID;
    }

    const budgetSnapshot = snapshotPlainData(byteBudget, isProxy);
    if (
      !budgetSnapshot.ok ||
      !Number.isSafeInteger(budgetSnapshot.value) ||
      (budgetSnapshot.value as number) <= 0
    ) {
      return INVALID;
    }
    const budget = budgetSnapshot.value as number;

    for (const file of files) {
      if (file.diffBytes > budget) {
        return fileTooLarge(file.path);
      }
    }

    const groups = buildGroups(makeIndexedFiles(files), budget);
    const parts = packFirstFitDecreasing(groups, budget);
    if (parts === null) {
      return tooManyParts();
    }
    return Object.freeze({ ok: true, parts });
  } catch {
    return INVALID;
  }
}
