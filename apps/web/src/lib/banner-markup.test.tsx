/** Markup contracts for the shared Banner primitive. */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Banner, type SemanticTone } from "@fleet/ui";

const TONES: SemanticTone[] = [
  "neutral",
  "accent",
  "ok",
  "warn",
  "danger",
  "decision",
];

function renderBanner(tone: SemanticTone): string {
  return renderToStaticMarkup(
    <Banner
      tone={tone}
      title="Notice title"
      meta="Notice meta"
      actions={<span>Notice action</span>}
    >
      Notice body
    </Banner>,
  );
}

describe("Banner markup", () => {
  it("renders every tone as a plain div without a landmark or a live region", () => {
    for (const tone of TONES) {
      const html = renderBanner(tone);
      expect(html).toMatch(/^<div\b/);
      expect(html).not.toContain("<aside");
      expect(html).not.toContain("role=");
      expect(html).not.toContain("aria-live");
      expect(html).toContain("Notice title");
      expect(html).toContain("Notice body");
      expect(html).toContain("Notice meta");
      expect(html).toContain("Notice action");
    }
  });

  it("keeps the title, body, meta and actions in order", () => {
    const html = renderBanner("neutral");
    const parts = [
      "Notice title",
      "Notice body",
      "Notice meta",
      "Notice action",
    ];
    const positions = parts.map((part) => html.indexOf(part));
    expect(positions.every((position) => position >= 0)).toBe(true);
    for (let index = 1; index < positions.length; index += 1) {
      expect(positions[index]).toBeGreaterThan(positions[index - 1]);
    }
  });
});
