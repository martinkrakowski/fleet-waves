/**
 * Source-text assertions for the read-time live regions, in the style of
 * `sidebar-source.test.ts`. There is no DOM testing library; the web suite
 * reads component source as text.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const WEB_SRC = join(import.meta.dirname, "..");

const read = (...parts: string[]) =>
  readFileSync(join(WEB_SRC, ...parts), "utf8");

const SOURCES: readonly (readonly [string, string])[] = [
  ["run detail", read("app", "conductor", "components", "run-detail.tsx")],
  ["conductor", read("app", "conductor", "conductor-client.tsx")],
  ["orchestrators", read("app", "orchestrators", "orchestrators-client.tsx")],
  ["questions", read("app", "questions", "questions-client.tsx")],
  ["seats", read("app", "seats", "seats-client.tsx")],
];

/** Inner source text of each JSX element carrying `aria-live`. */
function liveElements(source: string): string[] {
  const pattern =
    /<([A-Za-z][A-Za-z0-9]*)\b[^>]*aria-live="polite"[^>]*>([\s\S]*?)<\/\1>/g;
  return [...source.matchAll(pattern)].map((match) => match[2]);
}

const announced = (source: string) => liveElements(source).join("\n");

describe("Read-time live regions", () => {
  it("no live element holds the read time", () => {
    for (const [name, source] of SOURCES) {
      const regions = liveElements(source);
      expect(regions.length, name).toBeGreaterThan(0);
      expect(source, name).toMatch(/<p className=\{styles\.meta\}>/);
      expect(source, name).not.toMatch(
        /<p className=\{styles\.meta\}[^>]*aria-live/,
      );
      expect(source, name).toContain("observedAtIso");
      for (const region of regions) {
        expect(region, name).not.toContain("read ${");
        expect(region, name).not.toContain("observedAtIso");
        expect(region.trim(), name).not.toBe("");
      }
    }
  });

  it("keeps state text in a live element", () => {
    const [runDetail, conductor, orchestrators, questions, seats] = SOURCES.map(
      (entry) => entry[1],
    );
    expect(announced(runDetail)).toContain("{reason}");
    expect(runDetail).toContain(
      'readFailureBanner("warn", "Run store unreadable", data.reason)',
    );
    expect(runDetail).toContain(
      'readFailureBanner("danger", "Read failed", data.reason)',
    );
    expect(announced(conductor)).toContain("capNote(schedule)");
    expect(announced(orchestrators)).toContain("counts.attached");
    expect(announced(questions)).toContain("{metaText}");
    expect(questions).toContain(
      'const metaText = data.view === "listed" ? summaryText(questions) : null;',
    );
    expect(announced(seats)).toContain("{metaText}");
    const seatsMeta = seats.slice(
      seats.indexOf("    metaText = "),
      seats.indexOf(";", seats.indexOf("    metaText = ")),
    );
    expect(seatsMeta).toContain("unhealthy");
    expect(seatsMeta).not.toContain("observedAtIso");
  });
});
