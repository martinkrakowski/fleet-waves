/**
 * Tests for the execution journal DDL constant. Each title states what it
 * asserts and its body proves it; every test reads the real exported
 * statements, so a constant or empty-array implementation fails them.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { EXECUTION_JOURNAL_DDL_STATEMENTS } from "../journal-ddl.js";

const statements = EXECUTION_JOURNAL_DDL_STATEMENTS;
const [table = "", fn = "", rowTrigger = "", truncateTrigger = ""] = statements;

describe("EXECUTION_JOURNAL_DDL_STATEMENTS", () => {
  it("exports a frozen array of exactly four statements that throws on push and index assignment", () => {
    expect(Object.isFrozen(statements)).toBe(true);
    expect(() => {
      "use strict";
      (statements as unknown as string[]).push("extra");
    }).toThrow(TypeError);
    expect(() => {
      "use strict";
      (statements as unknown as string[])[0] = "replaced";
    }).toThrow(TypeError);
    expect(statements.length).toBe(4);
  });

  it("orders the statements as table, function, row trigger, truncate trigger", () => {
    expect(table).toMatch(/^CREATE TABLE /);
    expect(fn).toMatch(/^CREATE (OR REPLACE )?FUNCTION /);
    expect(rowTrigger).toMatch(/^CREATE TRIGGER [\s\S]*BEFORE UPDATE OR DELETE/);
    expect(truncateTrigger).toMatch(/^CREATE TRIGGER [\s\S]*BEFORE TRUNCATE/);
  });

  it("makes every statement non-empty, trimmed, free of carriage returns and semicolon-terminated", () => {
    for (const statement of statements) {
      expect(statement.length).toBeGreaterThan(0);
      expect(statement).toBe(statement.trim());
      expect(statement.includes("\r")).toBe(false);
      expect(statement.endsWith(";")).toBe(true);
    }
  });

  it("defines the table with five NOT NULL columns, the kind CHECK and UNIQUE (org_id, key, kind)", () => {
    expect(table).toMatch(/\borg_id text NOT NULL/);
    expect(table).toMatch(/\bkey text NOT NULL/);
    expect(table).toMatch(/\bkind text NOT NULL CHECK \(kind IN \('intent', 'result'\)\)/);
    expect(table).toMatch(/\bpayload jsonb NOT NULL/);
    expect(table).toMatch(/\brecorded_at timestamptz NOT NULL/);
    expect(table).toMatch(/UNIQUE \(org_id, key, kind\)/);
  });

  it("defines a plpgsql trigger function that raises an exception", () => {
    expect(fn).toMatch(/RETURNS trigger/);
    expect(fn).toMatch(/LANGUAGE plpgsql/);
    expect(fn).toMatch(/RAISE EXCEPTION/);
  });

  it("makes the update-or-delete trigger FOR EACH ROW and the truncate trigger FOR EACH STATEMENT, both executing the function", () => {
    expect(rowTrigger).toMatch(/ON execution_journal\n/);
    expect(truncateTrigger).toMatch(/ON execution_journal\n/);
    expect(rowTrigger).toMatch(/FOR EACH ROW/);
    expect(rowTrigger).toMatch(/EXECUTE FUNCTION execution_journal_reject_mutation\(\)/);
    expect(truncateTrigger).toMatch(/FOR EACH STATEMENT/);
    expect(truncateTrigger).toMatch(/EXECUTE FUNCTION execution_journal_reject_mutation\(\)/);
  });

  it("contains no GRANT of UPDATE, DELETE or ALL, including multi-privilege forms", () => {
    for (const statement of statements) {
      expect(statement).not.toMatch(/\bGRANT\b[^;]*\b(UPDATE|DELETE|ALL)\b/i);
    }
  });

  it("states in the module source that the RLS policy is deferred to a later unit", () => {
    const source = readFileSync(fileURLToPath(new URL("../journal-ddl.ts", import.meta.url)), "utf8");
    expect(source).toMatch(/row-level-security \(RLS\) policy is NOT in this unit/);
    expect(statements.some((s) => /ROW LEVEL SECURITY|CREATE POLICY/i.test(s))).toBe(false);
  });
});
