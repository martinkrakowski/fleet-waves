/**
 * The workspace adapter learns from the attempt records what kind of folder a lane works in. Built without them it
 * takes every lane for a linked worktree, which suits a test but no program: each program must hand them over.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPOSITORY = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SOURCE_FOLDERS = ['apps', 'packages'];
const SKIPPED_FOLDERS = new Set(['node_modules', 'dist', '__tests__', 'test', '.output', '.nitro', '.next', '.turbo', 'coverage']);
const SCAN_LIMIT_MS = 60_000;

function sourcesIn(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return SKIPPED_FOLDERS.has(entry.name) ? [] : sourcesIn(path);
    return entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.(?:test|d)\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/** For each `new WorkspaceAdapter(...)` in the text: whether its options name `laneRecords`. */
function constructions(text: string): boolean[] {
  const found: boolean[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'WorkspaceAdapter') {
      const options = node.arguments?.[0];
      found.push(
        options !== undefined && ts.isObjectLiteralExpression(options) &&
        options.properties.some((property) => property.name !== undefined && ts.isIdentifier(property.name) && property.name.text === 'laneRecords'),
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('source.ts', text, ts.ScriptTarget.Latest));
  return found;
}

describe('programs that build the workspace adapter', () => {
  it('sees whether the lane records are handed over', () => {
    expect(constructions('new WorkspaceAdapter({ executor, laneRecords: records }); new WorkspaceAdapter({ laneRecords });')).toEqual([true, true]);
    expect(constructions('new WorkspaceAdapter({ executor }); new WorkspaceAdapter(); new WorkspaceAdapter(options);')).toEqual([false, false, false]);
  });

  it('hand it the lane records in every place', () => {
    const places = SOURCE_FOLDERS.flatMap((folder) => sourcesIn(join(REPOSITORY, folder))).flatMap((path) => {
      const text = readFileSync(path, 'utf8');
      return text.includes('WorkspaceAdapter(') ? constructions(text).map((handed) => ({ file: relative(REPOSITORY, path), handed })) : [];
    });
    expect(places.length).toBeGreaterThanOrEqual(2);
    expect(places.filter((place) => !place.handed)).toEqual([]);
  }, SCAN_LIMIT_MS);
});
