import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Card } from "@fleet/ui";

function sectionTag(html: string): string {
  const tag = html.match(/^<section[^>]*>/);
  expect(tag).not.toBeNull();
  return tag?.[0] ?? "";
}

describe("Card", () => {
  it("forwards aria-label and aria-labelledby onto the card section", () => {
    const html = renderToStaticMarkup(
      <Card aria-label="Work orders" aria-labelledby="orders-title" title="Work orders">
        content
      </Card>,
    );
    const tag = sectionTag(html);
    expect(tag).toContain('aria-label="Work orders"');
    expect(tag).toContain('aria-labelledby="orders-title"');
    expect(html).toMatch(/<h2[^>]*>Work orders<\/h2>/);
    expect(html).toContain("content");
  });

  it("omits aria-label and aria-labelledby when not provided", () => {
    const html = renderToStaticMarkup(<Card title="Summary">content</Card>);
    const tag = sectionTag(html);
    expect(tag).not.toContain("aria-label");
    expect(tag).not.toContain("aria-labelledby");
    expect(html).toMatch(/<h2[^>]*>Summary<\/h2>/);
    expect(html).toContain("content");

    const empty = sectionTag(
      renderToStaticMarkup(<Card aria-label="" aria-labelledby="">content</Card>),
    );
    expect(empty).not.toContain("aria-label");
    expect(empty).not.toContain("aria-labelledby");
  });
});
