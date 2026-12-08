/**
 * Source-text assertions for the Request acceptance wiring (W5b), because
 * this workspace has no component-render test transform.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const CARD = join(import.meta.dirname, "live-operations-card.tsx");
const CLIENT = join(import.meta.dirname, "..", "attempt-client.tsx");

const card = readFileSync(CARD, "utf8");
const client = readFileSync(CLIENT, "utf8");

describe("LiveOperationsCard acceptance wiring", () => {
  it("imports the four @fleet/ui pieces it needs", () => {
    for (const name of ["AlertBox", "Banner", "Button", "TextInput"]) {
      expect(card).toContain(`  ${name},`);
    }
    expect(card).toContain('from "@fleet/ui";');
  });

  it("opens the AlertBox and waits for an explicit confirm, never firing on click", () => {
    expect(card).toContain('onClick={() => setAcceptanceOpen(true)}');
    expect(card).toContain('tone="accent"');
    expect(card).toContain('confirmLabel="Request acceptance"');
    expect(card).toContain('cancelLabel="Cancel"');
    expect(card).toContain('onConfirm={() => void confirmAcceptance()}');
    expect(card).toContain('onCancel={() => setAcceptanceOpen(false)}');
    expect(card).toContain("confirmDisabled=");
  });

  it("disables the confirm while the reviewer model is missing", () => {
    expect(card).toContain("!acceptanceRequest.ok");
    expect(card).toContain("Reviewer model is required.");
  });

  it("uses the pure acceptance helpers", () => {
    expect(card).toContain("acceptanceEligibility(data)");
    expect(card).toContain("buildAcceptanceRequest(");
    expect(card).toContain("acceptanceConfirmCopy(");
  });

  it("sends the write through requestAttemptAcceptance, never a direct fetch", () => {
    expect(card).toContain("requestAttemptAcceptance({");
    expect(card).not.toContain("fetch(");
    expect(card).not.toMatch(/console\./);
  });

  it("disables the button with the eligibility reason and repeats clicks while pending", () => {
    expect(card).toContain("disabled={!eligibility.eligible || acceptancePending}");
    expect(card).toContain("{eligibility.reason}");
  });

  it("renders the reviewer model input empty by default, with the seat as read-only hint only", () => {
    expect(card).toContain('label="Reviewer model"');
    expect(card).toContain('value={reviewerModel}');
    expect(card).toContain('useState("")');
    expect(card).toContain("eligibility.reviewerSeat !== null");
    expect(card).not.toContain("reviewerModel={");
  });

  it("renders the server's typed outcome in a Banner and refreshes after a settled response", () => {
    expect(card).toContain('tone: "ok"');
    expect(card).toContain('tone: "warn"');
    expect(card).toContain('tone: "danger"');
    expect(card).toContain("result.receiptId");
    expect(card).toContain("result.candidateHeadSha");
    expect(card).toContain("result.reason");
    expect(card).toContain("onActionComplete(");
    expect(card).toContain("void router.refresh()");
  });

  it("keeps the mutating acceptance path out of the client component", () => {
    expect(client).toContain("LiveOperationsCard");
    expect(client).not.toContain("requestAttemptAcceptance");
    expect(client).not.toContain("fetch(");
    expect(client).not.toMatch(/console\./);
  });

  it("passes the found attempt and the action-complete callback down", () => {
    expect(client).toContain('attempt={data.view === "found" ? data.attempt : null}');
    expect(client).toContain("attempt={data.attempt}");
    expect(client).toContain("onActionComplete={onActionComplete}");
  });
});
