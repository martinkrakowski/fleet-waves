/**
 * The relaunch runbook matches the CLI usage and the apply's refusal type.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const read = (relative: string): string =>
  readFileSync(new URL(`../../../../${relative}`, import.meta.url), "utf8");

const rawRunbook = read("docs/runbooks/relaunch.md");
const runbook = rawRunbook.replace(/\s+/g, " ");
const cutover = read("docs/runbooks/cutover.md");
const usageLines = read("apps/cli/src/index.ts")
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line.startsWith("relaunch ") && line.includes("--"));
const port = read(
  "packages/work-execution/src/application/ports/in/ApplyRelaunchPort.in-port.ts",
);

const subcommands = new Set<string>();
const flags = new Set<string>();
for (const line of usageLines) {
  const command = /^relaunch ([a-z-]+)/.exec(line);
  if (command !== null) subcommands.add(command[1]);
  for (const flag of line.match(/--[a-z][a-z0-9-]*/g) ?? []) flags.add(flag);
}

const typeBody = /export type ApplyRelaunchRefusalReason\s*=([\s\S]*?);/.exec(port)?.[1] ?? "";
const refusalCodes = new Set(
  (typeBody.match(/'([a-z][a-z0-9-]*)'/g) ?? []).map((item) => item.slice(1, -1)),
);

const commandLines = rawRunbook
  .split("\n")
  .filter((line) => line.trim().startsWith("fleet-v2 relaunch "));
const runbookTokens = new Set(
  commandLines.join(" ").match(/--[a-z][a-z0-9-]*|[a-z][a-z0-9-]*/g) ?? [],
);

const refusalStart = rawRunbook.indexOf("## Refusals");
const nextSection = rawRunbook.indexOf("\n## ", refusalStart + 1);
const refusalSection = rawRunbook.slice(refusalStart, nextSection === -1 ? undefined : nextSection);
const tableCodes = new Set(
  refusalSection
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .slice(2)
    .flatMap((line) => line.split("|")[1]?.match(/`([a-z][a-z0-9-]*)`/g) ?? [])
    .map((item) => item.slice(1, -1)),
);

describe("relaunch runbook", () => {
  it("names every relaunch command and flag that the usage text prints", () => {
    expect(usageLines.length, "usage lines in the CLI help").toBeGreaterThan(0);
    expect(subcommands.size, "relaunch subcommands parsed from usage").toBeGreaterThan(0);
    expect(flags.size, "relaunch flags parsed from usage").toBeGreaterThan(0);
    for (const command of [...subcommands].sort()) {
      expect(runbookTokens.has(command), `command ${command} named in the runbook`).toBe(true);
    }
    for (const flag of [...flags].sort()) {
      expect(runbookTokens.has(flag), `flag ${flag} named in the runbook`).toBe(true);
    }
  });

  it("names only refusal codes that relaunch apply can return", () => {
    expect(refusalCodes.size, "codes parsed from ApplyRelaunchRefusalReason").toBeGreaterThan(0);
    expect(tableCodes.size, "codes named in the runbook table").toBeGreaterThan(0);
    const unknown = [...tableCodes].filter((code) => !refusalCodes.has(code)).sort();
    const missing = [...refusalCodes].filter((code) => !tableCodes.has(code)).sort();
    expect(unknown, `codes outside the refusal type: ${unknown.join(", ")}`).toEqual([]);
    expect(missing, `codes missing from the runbook table: ${missing.join(", ")}`).toEqual([]);
  });

  it("says that one apply call runs one wave and that apply does not check the driver lease", () => {
    expect(runbook).toContain(
      'each live apply call runs one wave (`"outcome": "applied"`, `"wave": <n>`); repeat the same call until it answers `"wave": null`.',
    );
    expect(runbook).toContain(
      "`relaunch apply` does not check the driver lease: this step is the operator's.",
    );
  });

  it("the cutover runbook no longer calls relaunch plan and apply missing", () => {
    expect(cutover).not.toContain("`relaunch plan` and `relaunch apply` are not commands");
    expect(cutover).not.toContain("relaunch apply/adopt does not exist yet");
    expect(cutover).toContain("see `relaunch.md`");
  });
});
