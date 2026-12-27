/**
 * Source-text checks for the root layout's landmark and skip link. The layout
 * wraps every route in the app's one `<main>`, so no page or component may
 * render another; the scan reads this repository's own web and UI sources.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "../../../..");
const LAYOUT = "apps/web/src/app/layout.tsx";
/** A main landmark as JSX, as a `createElement` call or as a role. */
const MAIN = /<main\b|createElement\(\s*["']main["']|\brole(?:=|:\s*)["']main["']/g;

function readSource(file: string): string {
  return readFileSync(join(REPO, file), "utf8");
}

function sourceFiles(root: string): string[] {
  return readdirSync(join(REPO, root), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /(?<!\.test)\.tsx?$/.test(entry.name))
    .map((entry) => relative(REPO, join(entry.parentPath, entry.name)));
}

describe("root layout landmarks", () => {
  it("has exactly one main element in the app", () => {
    const files = [...sourceFiles("apps/web/src"), ...sourceFiles("packages/ui/src")];
    // One entry per main element, so a second one is reported by its file name.
    const mains = files.flatMap((file) =>
      Array.from(readSource(file).matchAll(MAIN), () => file),
    );
    expect(mains).toEqual([LAYOUT]);
  });

  it("points the skip link at the main element", () => {
    const layout = readSource(LAYOUT);
    const firstInBody = /<body>\s*<a ([^>]*)>\s*Skip to content\s*<\/a>/.exec(layout)?.[1];
    const mainId = /<main\b[^>]*\bid="([^"]+)"/.exec(layout)?.[1];
    expect(mainId).toBe("main-content");
    expect(firstInBody).toContain(`href="#${mainId}"`);
    expect(firstInBody).toContain('className="skip-link"');
  });

  it("lets the skip link's target take the focus", () => {
    expect(readSource(LAYOUT)).toMatch(/<main\b[^>]*\btabIndex=\{-1\}/);
  });
});
