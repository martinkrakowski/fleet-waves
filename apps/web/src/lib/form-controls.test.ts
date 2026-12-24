/** The labels, errors and names of the shared form controls, read from their rendered HTML. */
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { StatCard, Switch, Textarea } from "@fleet/ui";

/** The attributes of every opening tag of one name, in document order. */
function tags(html: string, name: string): Record<string, string>[] {
  return [...html.matchAll(new RegExp(`<${name}\\b([^>]*)>`, "g"))].map((tag) =>
    Object.fromEntries(
      [...(tag[1] ?? "").matchAll(/([\w-]+)="([^"]*)"/g)].map((pair) => [
        pair[1],
        pair[2],
      ]),
    ),
  );
}

const noop = () => undefined;
const toggle = (label: string, id?: string) =>
  createElement(Switch, { checked: false, onChange: noop, label, id });

describe("shared form controls", () => {
  it("a switch without an id is bound to its label", () => {
    const html = renderToStaticMarkup(
      createElement(Fragment, null, toggle("First"), toggle("Second")),
    );
    const ids = tags(html, "button").map((button) => button.id);
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(2);
    expect(tags(html, "label").map((label) => label.for)).toEqual(ids);
  });

  it("a text area without an id is bound to its label and its error", () => {
    const html = renderToStaticMarkup(
      createElement(Textarea, {
        label: "Answer",
        error: "Required",
        "aria-invalid": false,
      }),
    );
    const [area] = tags(html, "textarea");
    const [message] = tags(html, "span").filter((span) => span.role === "alert");
    expect(area?.id).toBeTruthy();
    expect(tags(html, "label")[0]?.for).toBe(area?.id);
    expect(message?.id).toBeTruthy();
    expect(area?.["aria-describedby"]).toBe(message?.id);
    expect(area?.["aria-invalid"]).toBe("true");
  });

  it("a text area names its error and the description of its caller", () => {
    const render = (error?: string) =>
      renderToStaticMarkup(
        createElement(Textarea, {
          error,
          "aria-describedby": "hint",
          "aria-invalid": "grammar",
        }),
      );
    const failed = render("Required");
    const [message] = tags(failed, "span").filter(
      (span) => span.role === "alert",
    );
    expect(tags(failed, "textarea")[0]?.["aria-describedby"]).toBe(
      `hint ${message?.id}`,
    );
    const [valid] = tags(render(), "textarea");
    expect(valid?.["aria-describedby"]).toBe("hint");
    expect(valid?.["aria-invalid"]).toBe("grammar");
  });

  it("keeps the id a caller gives", () => {
    const html = renderToStaticMarkup(
      createElement(
        Fragment,
        null,
        toggle("Blocking only", "blocking"),
        createElement(Textarea, { label: "Answer", id: "answer", error: "Required" }),
      ),
    );
    expect(tags(html, "button")[0]?.id).toBe("blocking");
    expect(tags(html, "textarea")[0]?.id).toBe("answer");
    expect(tags(html, "textarea")[0]?.["aria-describedby"]).toBe("answer-error");
    expect(tags(html, "label").map((label) => label.for)).toEqual([
      "blocking",
      "answer",
    ]);
  });

  it("a progress bar takes its name from the card label", () => {
    const html = renderToStaticMarkup(
      createElement(StatCard, { label: "Passed", value: "3", progress: 40 }),
    );
    const [bar] = tags(html, "div").filter((div) => div.role === "progressbar");
    const id = bar?.["aria-labelledby"];
    expect(id).toBeTruthy();
    expect(html).toMatch(new RegExp(`<span id="${id}"[^>]*>Passed</span>`));
  });
});
