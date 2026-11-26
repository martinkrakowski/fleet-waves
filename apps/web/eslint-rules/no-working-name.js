/**
 * Local ESLint rule keeping the working copy neutral: it reports any string
 * literal, template literal, JSX text or comment containing a configured
 * forbidden working name, without ever echoing the matched name.
 *
 * The forbidden-name configuration comes from exactly one source, resolved by
 * `loadForbiddenNames()`:
 * 1. the `FLEET_WEB_FORBIDDEN_NAMES` environment variable (comma-separated,
 *    trimmed, case-insensitive, empty entries ignored), or
 * 2. when that is unset, the ignored per-machine file `apps/web/.forbidden-names`
 *    (one name per line, trimmed, empty lines ignored).
 *
 * When neither source yields a name the rule is a no-op: an empty list is a
 * typed result, never a silent pass on a misconfiguration of the other kind
 * (an unreadable file is also an empty list, by the refusal contract).
 */
import { readFileSync } from 'node:fs';
import process from 'node:process';

const FORBIDDEN_NAMES_ENV = 'FLEET_WEB_FORBIDDEN_NAMES';
const DEFAULT_FILE_PATH = new URL('../.forbidden-names', import.meta.url);

/** O(k) over k entries; empty and whitespace-only entries are ignored. */
function parseNames(raw, split) {
  if (typeof raw !== 'string') return [];
  const names = [];
  for (const entry of raw.split(split)) {
    const name = entry.trim().toLowerCase();
    if (name !== '') names.push(name);
  }
  return names;
}

/**
 * Load the configured forbidden names, or an empty list when none is configured.
 *
 * `env` is read exactly once, through the property descriptor: a getter planted
 * on it is never invoked, a prototype-inherited key is ignored, and a
 * non-object `env` yields the file fallback rather than a throw.
 * `filePath` may be anything `readFileSync` accepts; a read failure (missing
 * file, unreadable, a directory) is refused as an empty list without echoing
 * the path or its contents. Cost: O(1) env/stat check plus an O(n) bounded
 * line scan of the file when it is readable.
 */
export function loadForbiddenNames({ env = process.env, filePath = DEFAULT_FILE_PATH } = {}) {
  if (env !== null && typeof env === 'object') {
    const descriptor = Object.getOwnPropertyDescriptor(env, FORBIDDEN_NAMES_ENV);
    if (descriptor && 'value' in descriptor) {
      const names = parseNames(descriptor.value, ',');
      if (names.length > 0) return names;
    }
  }
  try {
    return parseNames(readFileSync(filePath, 'utf8'), /\r\n|\r|\n/);
  } catch {
    return [];
  }
}

const rule = {
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Keep working copy neutral: report configured forbidden working names in literals, JSX text and comments.',
    },
    schema: [],
    messages: {
      forbiddenWorkingName:
        'Working copy must stay neutral: this text contains a configured forbidden working name.',
    },
  },
  create(context) {
    // Loaded inside create(), never at module import time, so tests can toggle
    // the environment per test case.
    const forbidden = loadForbiddenNames();
    if (forbidden.length === 0) return {};
    const containsForbidden = (text) => {
      if (typeof text !== 'string') return false;
      const haystack = text.toLowerCase();
      return forbidden.some((name) => haystack.includes(name));
    };
    const reportText = (text, target) => {
      if (containsForbidden(text)) context.report({ messageId: 'forbiddenWorkingName', ...target });
    };
    return {
      Literal(node) {
        if (typeof node.value === 'string') reportText(node.value, { node });
      },
      TemplateElement(node) {
        reportText(node.value.raw ?? node.value.cooked ?? '', { node });
      },
      JSXText(node) {
        reportText(node.value, { node });
      },
      Program() {
        // Comments are not AST nodes of their own; report by location.
        for (const comment of context.sourceCode.getAllComments()) {
          reportText(comment.value, { loc: comment.loc });
        }
      },
    };
  },
};

const plugin = { rules: { 'no-working-name': rule } };

export default plugin;
