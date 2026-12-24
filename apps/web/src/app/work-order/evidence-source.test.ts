/**
 * Source-text assertions for the work-order head evidence panel, in the style
 * of `timeline-source.test.ts`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const WORK_ORDER_DIR = join(import.meta.dirname);

const read = (...parts: string[]) =>
  readFileSync(join(WORK_ORDER_DIR, ...parts), "utf8");

describe("work-order head evidence wiring", () => {
  const panel = read("components", "head-evidence-panel.tsx");
  const map = read("map-evidence.ts");
  const live = read("live.ts");
  const control = read("components", "finding-disposition-control.tsx");

  it("renders evidence as plain text with no unsafe or client behaviour", () => {
    expect(panel).toContain("<time");
    expect(panel).toContain("tallyText(");
    expect(panel).toContain("kindText(");
    expect(panel).not.toContain("dangerouslySetInnerHTML");
    expect(panel).not.toContain("AlertBox");
    expect(panel).not.toContain("onConfirm");
    expect(panel).not.toContain("fetch(");
    expect(panel).not.toContain("aria-live");
    expect(panel).not.toContain("href=");
    expect(panel).not.toContain("hostId");
    expect(panel).not.toContain("evidenceRef");
    expect(panel).not.toContain("filePath");
    expect(panel).not.toContain('"use client"');
    expect(panel).not.toContain("passed");
  });

  it("checks the session and the lock store before any write is sent", () => {
    const post = control.indexOf("await postWriteOperation(");
    expect(post).toBeGreaterThan(0);
    const session = control.indexOf("readStoredWebSessionId() === null");
    expect(session).toBeGreaterThan(0);
    expect(session).toBeLessThan(post);
    expect(control).toContain("canPersistDispositionLock(window.sessionStorage)");
    expect(control.indexOf("canPersistDispositionLock(")).toBeLessThan(post);
    const pending = control.indexOf("writeDispositionLock(");
    expect(pending).toBeGreaterThan(0);
    expect(pending).toBeLessThan(post);
  });

  it("renders the disposition control inside each finding, server-side", () => {
    expect(panel).toContain("FindingDispositionControl");
    expect(panel).toContain("assessmentId={evidence.assessmentId}");
    expect(panel).toContain("candidateHeadSha={evidence.candidateHeadSha}");
    expect(panel).toContain("assessmentState={evidence.state}");
    expect(panel).toContain("findingId={finding.findingId}");
    expect(panel).toContain(
      "dispositions write via POST /v1/findings/:id/disposition",
    );
    expect(panel).not.toContain("write-proxy");
  });

  it("requires AlertBox confirmation before posting a disposition", () => {
    expect(control).toContain('"use client"');
    expect(control).toContain("AlertBox");
    expect(control).toContain("onConfirm");
    expect(control).toContain("router.refresh()");
    expect(control).not.toContain("dangerouslySetInnerHTML");
    expect(control).not.toContain("write-proxy");
    // The write is sent only inside onConfirm: the import statement is the
    // only occurrence outside it, and it never carries the call parentheses.
    const confirmAt = control.indexOf("onConfirm");
    const callAt = control.indexOf("postWriteOperation(");
    expect(confirmAt).toBeGreaterThan(-1);
    expect(callAt).toBeGreaterThan(confirmAt);
    expect(control.split("postWriteOperation(").length - 1).toBe(1);
  });

  it("the disposition dialog is busy while its write runs", () => {
    const dialog = control.slice(control.indexOf("<AlertBox"), control.indexOf("</AlertBox>"));
    expect(dialog).toMatch(/\sbusy=\{submitting\}\s/);
  });

  it("maps evidence without carrying provenance or location fields", () => {
    expect(map).not.toContain("filePath:");
    expect(map).not.toContain("hostId:");
    expect(map).not.toContain("evidenceRef:");
    expect(map).toContain("reviewTally");
  });

  it("batches evidence reads beside the journals on the server", () => {
    expect(live).toContain("Promise.all(");
    expect(live).toContain("readEvidencePanel(");
  });
});
