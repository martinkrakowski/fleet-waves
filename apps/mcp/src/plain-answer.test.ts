// Direct unit tests for copyPlainAnswer: a small checked copy of a parsed
// `/v1` answer. Every input is JSON text parsed here, because that is the only
// origin the function is written for.
import { describe, expect, it } from "vitest";
import { copyPlainAnswer, type PlainAnswerResult } from "./plain-answer.js";

function parsed(text: string): unknown {
  return JSON.parse(text);
}

function copied(result: PlainAnswerResult): unknown {
  if (!result.ok) {
    throw new Error(`expected a copy, got refusal ${result.reason}`);
  }
  return result.value;
}

/** JSON text of `depth` nested objects, the top one being depth 1. */
function nestedText(depth: number): string {
  let text = "{}";
  for (let level = 1; level < depth; level += 1) {
    text = `{"n":${text}}`;
  }
  return text;
}

/** JSON text of one object with `propertyCount` number properties. */
function flatText(propertyCount: number): string {
  const entries: string[] = [];
  for (let index = 0; index < propertyCount; index += 1) {
    entries.push(`"k${index}":${index}`);
  }
  return `{${entries.join(",")}}`;
}

describe("copyPlainAnswer", () => {
  it("gives a frozen copy that shares nothing with its input", () => {
    const input = parsed(
      '{"outer":{"list":[1,"two",false,null],"flag":true},"count":2}',
    ) as { outer: { list: unknown[]; flag: boolean }; count: number };
    const copy = copied(copyPlainAnswer(input)) as typeof input;

    expect(JSON.parse(JSON.stringify(copy))).toEqual(input);
    expect(copy).not.toBe(input);
    expect(copy.outer).not.toBe(input.outer);
    expect(copy.outer.list).not.toBe(input.outer.list);
    expect(Object.getPrototypeOf(copy)).toBeNull();
    expect(Object.getPrototypeOf(copy.outer)).toBeNull();
    expect(Object.isFrozen(copy)).toBe(true);
    expect(Object.isFrozen(copy.outer)).toBe(true);
    expect(Object.isFrozen(copy.outer.list)).toBe(true);

    input.outer.list.push("later");
    input.outer.flag = false;
    input.count = 3;
    expect(copy.outer.list).toEqual([1, "two", false, null]);
    expect(copy.outer.flag).toBe(true);
    expect(copy.count).toBe(2);

    expect(() => {
      copy.count = 4;
    }).toThrow(TypeError);
    expect(() => {
      copy.outer.list.push("later");
    }).toThrow(TypeError);
    expect(copy.count).toBe(2);
    expect(copy.outer.list).toEqual([1, "two", false, null]);
  });

  it("refuses a top value that is not an object", () => {
    const refused = ["null", "[]", "[1,2]", '"text"', "42", "true", "false"];
    for (const text of refused) {
      expect(copyPlainAnswer(parsed(text))).toEqual({
        ok: false,
        reason: "not-an-object",
      });
    }
    expect(copied(copyPlainAnswer(parsed("{}")))).toEqual({});
  });

  it("refuses a reserved key at any depth", () => {
    const refused = [
      '{"__proto__":{"polluted":true}}',
      '{"constructor":{"prototype":{"polluted":true}}}',
      '{"outer":{"prototype":1}}',
      '{"list":[{"__proto__":1}]}',
      '{"list":[{"constructor":1}]}',
    ];
    for (const text of refused) {
      expect(copyPlainAnswer(parsed(text))).toEqual({
        ok: false,
        reason: "reserved-key",
      });
    }
    expect(
      copied(copyPlainAnswer(parsed('{"proto":1,"construct":2,"protos":3}'))),
    ).toEqual({ proto: 1, construct: 2, protos: 3 });
  });

  it("refuses a number that is not finite", () => {
    expect(copyPlainAnswer(parsed('{"big":1e400}'))).toEqual({
      ok: false,
      reason: "non-finite-number",
    });
    expect(copyPlainAnswer(parsed('{"small":-1e400}'))).toEqual({
      ok: false,
      reason: "non-finite-number",
    });
    expect(copyPlainAnswer(parsed('{"list":[0,1e400]}'))).toEqual({
      ok: false,
      reason: "non-finite-number",
    });
    expect(copied(copyPlainAnswer(parsed('{"finite":1.5,"list":[0,-2]}')))).toEqual(
      { finite: 1.5, list: [0, -2] },
    );
  });

  it("copies up to the limits and refuses one past them", () => {
    const deepest = copied(copyPlainAnswer(parsed(nestedText(8)))) as Record<
      string,
      unknown
    >;
    let cursor = deepest;
    for (let level = 1; level < 8; level += 1) {
      cursor = cursor.n as Record<string, unknown>;
    }
    expect(cursor).toEqual({});
    expect(Object.isFrozen(cursor)).toBe(true);
    expect(copyPlainAnswer(parsed(nestedText(9)))).toEqual({
      ok: false,
      reason: "too-deep",
    });

    const full = copied(copyPlainAnswer(parsed(flatText(1_999)))) as Record<
      string,
      unknown
    >;
    expect(Object.keys(full)).toHaveLength(1_999);
    expect(full.k0).toBe(0);
    expect(full.k1998).toBe(1_998);
    expect(Object.isFrozen(full)).toBe(true);
    expect(copyPlainAnswer(parsed(flatText(2_000)))).toEqual({
      ok: false,
      reason: "too-many-nodes",
    });
  });

  it("copies an array-like object as an object, never as an array", () => {
    const input = parsed('{"0":"a","1":"b","length":2}');
    const copy = copied(copyPlainAnswer(input));
    expect(Array.isArray(copy)).toBe(false);
    expect(copy).not.toBe(input);
    expect(copy).toEqual({ 0: "a", 1: "b", length: 2 });
    expect(Object.getPrototypeOf(copy)).toBeNull();
    expect(Object.isFrozen(copy)).toBe(true);
  });
});
