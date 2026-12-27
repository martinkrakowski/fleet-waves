/**
 * Source-text assertions for the Request acceptance wiring (W5b). What the
 * buttons do is tested in `live-operations-card.test.ts`.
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
    expect(card).toContain('onClick={() => openWhenFree("acceptance", () => setAcceptanceOpen(true))}');
    expect(card).toContain('tone="accent"');
    expect(card).toContain('confirmLabel="Request acceptance"');
    expect(card).toContain('cancelLabel="Cancel"');
    expect(card).toContain('onConfirm={() => confirmAcceptance()}');
    expect(card).toContain('onCancel={() => setAcceptanceOpen(false)}');
    expect(card).toContain("confirmDisabled=");
    expect(card).toContain("<p>{confirmCopy?.doesNot}</p>");
    expect(card).toContain("<p>{spec.doesNot}</p>");
  });

  it("disables the confirm while the reviewer model is missing", () => {
    expect(card).toMatch(
      /confirmDisabled=\{\s*acceptancePending \|\|\s*acceptanceRequest === null \|\|\s*!acceptanceRequest\.ok\s*\}/,
    );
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

  it("disables the button with the eligibility reason", () => {
    expect(card).toContain("disabled={!eligibility.eligible}");
    expect(card).toContain("{eligibility.reason}");
  });

  it("leaves a trigger focusable while a write runs: never natively disabled for it", () => {
    expect(card.match(/(?<![-\w])disabled=\{[^}]*\}/g)).toEqual([
      "disabled={disabledReason !== null}",
      "disabled={!eligibility.eligible}",
      "disabled={acceptancePending}",
      "disabled={hint.disabledReason !== null}",
    ]);
    expect(card).toContain('aria-disabled={!eligibility.eligible || holding !== null ? "true" : undefined}');
    expect(card).toContain("if (mayStart(attemptWrites.get(data.attemptId), write)) open();");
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
    expect(card).toMatch(/async function sendAcceptance[\s\S]*?finish\("acceptance", banner, true\);/);
    expect(client).toContain("void router.refresh()");
  });

  it("refreshes on an unknown action outcome and shows what to do next", () => {
    expect(card).toMatch(
      /case "unknown":[\s\S]*?followUp: UNKNOWN_OUTCOME_FOLLOW_UP,\s*\},\s*true,/,
    );
    expect(card).toContain("<p>{banner.followUp}</p>");
    expect(card).toContain("writeAnswerPayload(result)");
  });

  it("gives unknown, timed out and different-head acceptance their own text", () => {
    expect(card).toContain('result.kind === "unknown"');
    expect(card).toContain('result.kind === "malformed-response"');
    expect(card).toContain("Acceptance answer named a different head.");
    expect(card).toContain("Request acceptance: the API answered 'accepted' after ");
    expect(card).toContain('unknownTitle("acceptance"');
    // Without the id: the page puts it in front for another attempt.
    expect(card).toContain("attemptWrites.finish(data.attemptId, write, spokenResult(bannerState), reload);");
  });

  it("reloads and says what to do after an unknown acceptance", () => {
    expect(card).toMatch(
      /result\.kind === "unknown"\)\) \{\s*banner = \{[\s\S]*?followUp: UNKNOWN_OUTCOME_FOLLOW_UP,/,
    );
    expect(client).toMatch(
      /write\.reload && attemptWrites\.takeReload\(data\.attemptId\)\) \{\s*void router\.refresh\(\);/,
    );
  });

  it("only opens a dialog on a click; a write follows its confirm alone", () => {
    expect(card.match(/onClick=\{[^\n]*/g)).toEqual([
      "onClick={() => openWhenFree(op, () => setPendingOp(op))}",
      'onClick={() => openWhenFree("acceptance", () => setAcceptanceOpen(true))}',
      "onClick={() => void copy(hint)}",
    ]);
    for (const name of ["confirmAction", "confirmAcceptance"]) {
      expect(card.match(new RegExp(`${name}\\(`, "g"))).toHaveLength(2);
      expect(card).toMatch(new RegExp(`onConfirm=\\{\\(\\) => ${name}\\(`));
    }
    expect(card.match(/executeWrite\(/g)).toHaveLength(1);
    expect(card.match(/requestAttemptAcceptance\(/g)).toHaveLength(1);
  });

  it("ties every card to its attempt, so dialogs and input do not move to another", () => {
    expect(client.match(/<LiveOperationsCard\s+key=\{data\.attemptId\}/g)).toHaveLength(3);
    expect(client.match(/<LiveOperationsCard/g)).toHaveLength(3);
  });

  it("keeps no write state in the card: the store holds it per attempt", () => {
    expect(card).toContain("useAttemptWrite(data.attemptId)");
    expect(card).not.toMatch(/useState[^\n]*(InFlight|Banner|Pending\(false)/);
    expect(card).toContain("const disabled = disabledReason !== null || held;");
    expect(client).toContain("announcementOn(data.attemptId, writtenId, text)");
  });

  it("keeps the mutating acceptance path out of the client component", () => {
    expect(client).toContain("LiveOperationsCard");
    expect(client).not.toContain("requestAttemptAcceptance");
    expect(client).not.toContain("fetch(");
    expect(client).not.toMatch(/console\./);
  });

  it("passes the found attempt down and hears results from the store", () => {
    expect(client).toContain('attempt={data.view === "found" ? data.attempt : null}');
    expect(client).toContain("attempt={data.attempt}");
    expect(client).toContain("attemptWrites.onResult(");
  });
});
