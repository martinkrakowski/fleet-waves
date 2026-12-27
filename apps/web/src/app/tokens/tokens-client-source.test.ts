import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const clientSource = readFileSync(new URL("./tokens-client.tsx", import.meta.url), "utf8");
const navSource = readFileSync(new URL("../../shell/view-nav.tsx", import.meta.url), "utf8");
const sidebarSource = readFileSync(new URL("../../shell/sidebar.tsx", import.meta.url), "utf8");

describe("tokens client source", () => {
  it("create, rotate and revoke each open an AlertBox and do not call the action on click alone", () => {
    expect(clientSource).toContain('open={dialog === "create"}');
    expect(clientSource).toContain('open={dialog === "rotate"}');
    expect(clientSource).toContain('open={dialog === "revoke"}');
    expect(clientSource).toContain("<p>{createCopy.does}</p>");
    expect(clientSource).toContain("<p>{createCopy.doesNot}</p>");
    expect(clientSource).toContain("<p>{createCopy.route}</p>");
    expect(clientSource).toContain("<p>{rotateCopy.does}</p>");
    expect(clientSource).toContain("<p>{rotateCopy.doesNot}</p>");
    expect(clientSource).toContain("<p>{rotateCopy.route}</p>");
    expect(clientSource).toContain("<p>{revokeCopy.does}</p>");
    expect(clientSource).toContain("<p>{revokeCopy.doesNot}</p>");
    expect(clientSource).toContain("<p>{revokeCopy.route}</p>");
    expect(clientSource).toContain("busy={submitting}");
    expect(clientSource).toContain("confirmDisabled={submitting}");
    expect(clientSource).toContain("onCancel={() => setDialog(null)}");

    expect(clientSource).toMatch(
      /onConfirm=\{\(\) => \{\s*void perform\(\(\) => createApiToken\(/,
    );
    expect(clientSource).toMatch(
      /onConfirm=\{\(\) => \{\s*void perform\(\(\) => rotateApiToken\(/,
    );
    expect(clientSource).toMatch(
      /onConfirm=\{\(\) => \{\s*void perform\(\(\) => revokeApiToken\(/,
    );
    expect(clientSource).not.toMatch(/onClick=\{\(\) => \{[^}]*createApiToken/);
    expect(clientSource).not.toMatch(/onClick=\{\(\) => \{[^}]*rotateApiToken/);
    expect(clientSource).not.toMatch(/onClick=\{\(\) => \{[^}]*revokeApiToken/);
  });

  it("the rotate and revoke dialogs name their target and disable confirm without one", () => {
    const rotateStart = clientSource.indexOf('open={dialog === "rotate"}');
    const rotateEnd = clientSource.indexOf("</AlertBox>", rotateStart);
    expect(rotateStart).toBeGreaterThan(-1);
    expect(rotateEnd).toBeGreaterThan(rotateStart);
    const rotateBlock = clientSource.slice(rotateStart, rotateEnd);
    expect(rotateBlock).toContain("<p>{target.line}</p>");
    expect(rotateBlock).toContain("confirmDisabled={submitting || !target.found}");
    expect(rotateBlock.indexOf("<p>{target.line}</p>")).toBeLessThan(
      rotateBlock.indexOf("<p>{rotateCopy.does}</p>"),
    );

    const revokeStart = clientSource.indexOf('open={dialog === "revoke"}');
    const revokeEnd = clientSource.indexOf("</AlertBox>", revokeStart);
    expect(revokeStart).toBeGreaterThan(-1);
    expect(revokeEnd).toBeGreaterThan(revokeStart);
    const revokeBlock = clientSource.slice(revokeStart, revokeEnd);
    expect(revokeBlock).toContain("<p>{target.line}</p>");
    expect(revokeBlock).toContain("confirmDisabled={submitting || !target.found}");
    expect(revokeBlock.indexOf("<p>{target.line}</p>")).toBeLessThan(
      revokeBlock.indexOf("<p>{revokeCopy.does}</p>"),
    );
  });

  it("the token list is read again only after an action succeeded", () => {
    const start = clientSource.indexOf("async function perform(");
    expect(start).toBeGreaterThan(-1);
    const perform = clientSource.slice(start, clientSource.indexOf("async function copySecret("));
    // After the refusal branch has returned, and nowhere else.
    expect(perform).toMatch(
      /if \(!result\.ok\) \{\s*setBanner\([^\n]*\);\s*setDialog\(null\);\s*return;\s*\}\s*(\/\/[^\n]*\s*)?router\.refresh\(\);/,
    );
    expect(clientSource.split("router.refresh()")).toHaveLength(2);
  });

  it("the secret is shown once with a copy button and is not written to storage", () => {
    expect(clientSource).toContain("Copy secret");
    expect(clientSource).toContain("Dismiss secret");
    expect(clientSource).toContain("navigator.clipboard.writeText");
    expect(clientSource).toContain("Copied.");
    expect(clientSource).toContain("Copy failed.");
    expect(clientSource).not.toContain("localStorage");
    expect(clientSource).not.toContain("sessionStorage");
    expect(clientSource).not.toContain("document.cookie");
    expect(clientSource).not.toContain("console.");
  });

  it("the page states that client state is not a record", () => {
    expect(clientSource).toContain("Client state is not a record.");
  });

  it("Tokens is a non-sample view and the rail says it reads the API when configured", () => {
    const seatsIndex = navSource.indexOf('href: "/seats"');
    const tokensIndex = navSource.indexOf('href: "/tokens"');
    const briefIndex = navSource.indexOf('href: "/brief"');
    expect(seatsIndex).toBeGreaterThanOrEqual(0);
    expect(tokensIndex).toBeGreaterThan(seatsIndex);
    expect(briefIndex).toBeGreaterThan(tokensIndex);
    expect(navSource).toMatch(/href: "\/tokens",[\s\S]*?label: "Tokens",[\s\S]*?sample: false/);
    expect(sidebarSource).toContain(
      "Knowledge shows sample data · other views read the API when configured",
    );
  });
});
