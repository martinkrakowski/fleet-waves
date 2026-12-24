/**
 * The pull-dispatch runbook states which repositories a pull start accepts.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const runbook = readFileSync(
  new URL("../../../../docs/runbooks/pull-dispatch.md", import.meta.url),
  "utf8",
).replace(/\s+/g, " ");

describe("pull-dispatch runbook: accepted repositories", () => {
  it("names the keys of gateCommands as the accepted repositories", () => {
    expect(runbook).toContain(
      "The repositories a pull start accepts are the keys of `gateCommands` in that same config.",
    );
  });

  it("says a launcher without gateCommands refuses every start as not-registered", () => {
    expect(runbook).toContain(
      "A `laneLauncher` with no `gateCommands` accepts none, and every start is refused `not-registered`.",
    );
  });

  it("says the render-config repositories list is not that set", () => {
    expect(runbook).toContain(
      "The `repositories` list printed by `fleet-v2 hostd render-config` is not that set.",
    );
  });
});
