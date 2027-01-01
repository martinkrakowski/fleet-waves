/**
 * Source-text assertions for the Lanes client component.
 *
 * Rendering the TSX under vitest needs a JSX/test transform configuration the
 * workspace does not provide (and this lane may not add), so the same
 * contracts are pinned against the component sources, in the style of
 * `scroll-containment.test.ts`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const LANES_DIR = join(import.meta.dirname);

const read = (...parts: string[]) =>
  readFileSync(join(LANES_DIR, ...parts), "utf8");

describe("LanesClient live-source wiring", () => {
  const client = read("lanes-client.tsx");
  const row = read("components", "lane-row.tsx");
  const capacity = read("components", "capacity-card.tsx");
  const kpi = read("components", "lanes-kpi-row.tsx");
  const attention = read("components", "attention-card.tsx");
  const refresh = read("use-auto-refresh.ts");

  it("labels live API rows and opens the attempt view for every row with an id", () => {
    expect(client).toContain("live · GET /v1/attempts");
    expect(client).not.toContain('import { attempts');
    expect(row).toMatch(
      /import\s*\{[^}]*\bliveViewHref\b[^}]*\}\s*from\s*"\.\.\/derive"/,
    );
    expect(row).toContain("liveViewHref(attempt)");
    expect(row).not.toContain("href={attemptHref(");
    expect(row).toContain("no live view");
    expect(row).toContain('aria-disabled="true"');
    expect(row).toContain("no attempt id recorded");
    expect(row).not.toContain("the attempt view does not read the API yet");
    expect(row).toContain("observedLine(attempt, note)");
    expect(capacity).toMatch(
      /import\s*\{[^}]*\bliveViewHref\b[^}]*\}\s*from\s*"\.\.\/derive"/,
    );
    expect(capacity).toContain("liveViewHref(a)");
    expect(capacity).not.toContain("href={attemptHref(");
    expect(capacity).toContain("no attempt id recorded");
  });

  it("reports that the API does not serve the slot budget", () => {
    expect(capacity).toContain("slot budget not served");
    expect(capacity).toContain('a.slot ?? "unrecorded"');
    expect(capacity).toContain("a.queueBound !== null");
    expect(kpi).toContain("slot budget not served by the API");
  });

  it("labels recorded rows without a slot", () => {
    // The wording itself is pinned by derive.test.ts (unknownAttention).
    expect(attention).toContain("unknownAttention(a, note)");
  });

  it("refreshes only the visible live source on a schedule", () => {
    expect(refresh).toContain("30_000");
    expect(refresh).toContain(
      "shouldRefresh(source, fallbackReason, document.visibilityState)",
    );
    expect(refresh).toContain("router.refresh()");
    expect(refresh).toContain("[source, fallbackReason, intervalMs, router]");
  });

  it("still polls every 30 s and now also subscribes to change signals", () => {
    expect(refresh).toContain("30_000");
    expect(client).toContain("useChangeSignals(");
  });
});

describe("LanesClient fixture fallback wiring", () => {
  const client = read("lanes-client.tsx");
  const row = read("components", "lane-row.tsx");

  it("labels the fixture fallback with its reason", () => {
    expect(client).toContain('fixture · {data.fallbackReason}');
    expect(client).toContain('variant="gap"');
    expect(client).toContain("Sample data, not this station");
  });

  it("keeps the Open link for fixture rows", () => {
    expect(row).toContain("<Link className={styles.openLink} href={href}>");
    expect(row).toContain("Open");
  });
});

describe("LanesClient last known wiring", () => {
  const client = read("lanes-client.tsx");
  const row = read("components", "lane-row.tsx");
  const capacity = read("components", "capacity-card.tsx");
  const css = read("lanes.module.css");

  it("takes every lanes value from the shown data", () => {
    expect(client).toContain("rememberLive(data, null)");
    expect(client).toContain("resolveLastKnown(data, remembered)");
    expect(client).toContain("useAutoRefresh(data.source, data.fallbackReason)");
    expect(client).toContain("const rows = shown.attempts");
    expect(client).toContain("const scopedCount = shown.attempts");
    expect(client).toContain("const queued = shown.attempts");
    expect(client).toContain("const unknown = shown.attempts");
    expect(client).toContain("const blocked = shown.attempts");
    expect(client).toContain("const heldAttempts = shown.attempts");
    expect(client).toContain("const pendingAttempts = shown.attempts");
    expect(client).toMatch(/scopeNote=\{kpiScopeNote\(\s*shown\.total,/);
    expect(client).toContain("slots={shown.capacity?.slots ?? null}");
    expect(client).toContain("host={shown.capacity?.host ?? null}");
    expect(client).toContain("port={shown.capacity?.port ?? null}");
    expect(client).toContain("workOrders={shown.workOrders}");
    expect(client).toContain("attempts={shown.attempts}");
    expect(client).toContain("capacity={shown.capacity}");
    expect(client).not.toContain("data.attempts");
    expect(client).not.toContain("data.workOrders");
    expect(client).not.toContain("data.capacity");
  });

  it("never shows the live chip while offline", () => {
    expect(client).toContain(
      "offlineNotice(shown.observedAtIso, Date.parse(data.observedAtIso))",
    );
    expect(client).toMatch(
      /if \(stale\) \{[\s\S]*?<RouteChip variant="gap">\s*offline/,
    );
    expect(client).toMatch(
      /<RouteChip variant="gap">\s*offline[\s\S]*?\} else if \(shown\.source === "api"\)/,
    );
    expect(client).toContain(
      "Offline, showing the last known lanes. Links are disabled while offline.",
    );
    expect(client).toContain(
      'className={stale ? `${styles.lanes} ${styles.stale}` : styles.lanes}',
    );
    expect(client).toContain("className={stale ? styles.stale : undefined}");
    expect(css).toContain(".stale {");
  });

  it("announces offline status politely while keeping last-known lanes accessible", () => {
    const statusRegion = client.match(
      /<div role="status" aria-live="polite">([\s\S]*?)<\/div>/,
    )?.[1];
    expect(statusRegion).toBeDefined();
    expect(statusRegion).toMatch(/\{stale\s*&&\s*\(/);
    expect(statusRegion).toContain(
      "Offline, showing the last known lanes. Links are disabled while offline.",
    );
    expect(client).not.toMatch(
      /\{stale\s*&&\s*\(\s*<div role="status" aria-live="polite">/,
    );
    expect(client).toContain("<p className={styles.meta}>{meta}</p>");
    expect(client).not.toMatch(
      /<p className=\{styles\.meta\}[^>]*(?:aria-live|role)=/,
    );
    expect(client).not.toContain("inert");
    expect(client).toMatch(/<LaneRow[\s\S]*?offline=\{stale\}[\s\S]*?\/>/);
    expect(client).toMatch(/<CapacityCard[\s\S]*?offline=\{stale\}[\s\S]*?\/>/);
    expect(client).not.toContain("aria-hidden");
    for (const component of [row, capacity]) {
      expect(component).toContain('aria-disabled="true"');
      expect(component).toContain('title="links are disabled while offline"');
      expect(component).toContain('title="no attempt id recorded"');
    }
    expect(row).toContain("offline = false");
    expect(capacity).toContain("offline = false");
  });

  it("keeps dimmed offline lane rows at readable contrast", () => {
    const opacity = css.match(
      /\.stale\s*\{\s*opacity:\s*([\d.]+)\s*;/,
    )?.[1];
    expect(opacity).toBeDefined();
    expect(Number(opacity)).toBeGreaterThanOrEqual(0.9);
  });
});
