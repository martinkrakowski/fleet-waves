/**
 * Contrast contracts for button and dialog tone colours.
 *
 * The checks read the three stylesheets as text and resolve every custom
 * property from the theme block being checked. They take the colours from the
 * component rules themselves, so a brand token substituted back into a tone
 * rule is caught instead of quietly passing against a copied colour table.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const APP_DIR = join(import.meta.dirname);
const REPO_ROOT = join(APP_DIR, "..", "..", "..", "..");

const read = (...parts: string[]) =>
  readFileSync(join(...parts), "utf8");

const GLOBALS = read(APP_DIR, "globals.css");
const BUTTON = read(REPO_ROOT, "packages", "ui", "src", "Button.module.css");
const ALERT = read(REPO_ROOT, "packages", "ui", "src", "AlertBox.module.css");

const THEMES = ["light", "dark"] as const;
const TONES = ["accent", "ok", "warn", "danger", "decision"] as const;

type Rgb = [number, number, number];
type Colour = { rgb: Rgb; alpha: number };
type Source = { value: string; over?: string };
type Pair = { selector: string; foreground: string; background: Source };

function themeBlock(theme: (typeof THEMES)[number]): string {
  const pattern =
    theme === "light"
      ? /:root,\s*:root\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/
      : /:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/;
  const block = GLOBALS.match(pattern)?.[1];
  expect(block, `expected the ${theme} token block`).toBeTruthy();
  return block ?? "";
}

function variables(block: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    result.set(match[1], match[2].trim());
  }
  return result;
}

function hasRule(css: string, selector: string): boolean {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\n)${escaped}\\s*\\{[^}]*\\}`).test(css);
}

function rule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`))?.[1];
  if (body === undefined) {
    throw new Error(`missing rule ${selector}`);
  }
  return body;
}

function property(css: string, selector: string, name: string): string {
  const body = rule(css, selector);
  const value = body.match(new RegExp(`(?:^|[;\\n])\\s*${name}\\s*:\\s*([^;]+);`))?.[1];
  if (value === undefined) {
    throw new Error(`missing ${name} in ${selector}`);
  }
  return value.trim();
}

function parseColour(value: string, vars: Map<string, string>, where: string): Colour {
  const text = value.trim();
  const hex = text.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return { rgb: [(n >> 16) & 255, (n >> 8) & 255, n & 255], alpha: 1 };
  }
  const rgba = text.match(/^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/);
  if (rgba) {
    return {
      rgb: [Number(rgba[1]), Number(rgba[2]), Number(rgba[3])],
      alpha: Number(rgba[4]),
    };
  }
  const rgb = text.match(/^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*\)$/);
  if (rgb) {
    return { rgb: [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])], alpha: 1 };
  }
  const cssVar = text.match(/^var\(\s*(--[a-z0-9-]+)(?:\s*,\s*.+)?\)$/);
  if (cssVar) {
    const resolved = vars.get(cssVar[1]);
    if (resolved === undefined) {
      throw new Error(`${where}: undefined variable ${cssVar[1]}`);
    }
    return parseColour(resolved, vars, where);
  }
  throw new Error(`${where}: cannot parse colour ${text}`);
}

function composite(foreground: Colour, background: Colour): Rgb {
  const alpha = foreground.alpha;
  return [0, 1, 2].map(
    (i) =>
      Math.round(foreground.rgb[i] * alpha + background.rgb[i] * (1 - alpha)),
  ) as Rgb;
}

function resolve(source: Source, vars: Map<string, string>, where: string): Rgb {
  const colour = parseColour(source.value, vars, where);
  if (source.over === undefined) {
    return colour.rgb;
  }
  return composite(colour, parseColour(source.over, vars, where));
}

function contrast(foreground: Rgb, background: Rgb): number {
  const light = (rgb: Rgb) => {
    const channels = rgb.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const a = light(foreground);
  const b = light(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function tonePairs(file: string, css: string, selector: string): Pair[] {
  return [
    {
      selector: `${file} ${selector}`,
      foreground: property(css, selector, "color"),
      background: { value: "var(--bg-surface)" },
    },
  ];
}

function buttonPairs(requireSolidHover: boolean): Pair[] {
  const pairs: Pair[] = [];
  for (const tone of TONES) {
    const name = tone.charAt(0).toUpperCase() + tone.slice(1);
    const outline = `.tone${name}`;
    const outlineHover = `${outline}:hover:not(:disabled)`;
    const solid = `.solid${outline}`;
    const solidHover = `${solid}:hover:not(:disabled)`;
    const outlineText = property(BUTTON, outline, "color");
    const solidText = property(BUTTON, solid, "color");
    const solidFill = property(BUTTON, solid, "background");
    pairs.push(
      {
        selector: `Button.module.css ${outline}`,
        foreground: outlineText,
        background: { value: "var(--bg-surface)" },
      },
      {
        selector: `Button.module.css ${outlineHover}`,
        foreground: outlineText,
        background: {
          value: property(BUTTON, outlineHover, "background"),
          over: "var(--bg-surface)",
        },
      },
      {
        selector: `Button.module.css ${solid}`,
        foreground: solidText,
        background: { value: solidFill },
      },
    );
    if (requireSolidHover || hasRule(BUTTON, solidHover)) {
      pairs.push({
        selector: `Button.module.css ${solidHover}`,
        foreground: solidText,
        background: { value: property(BUTTON, solidHover, "background") },
      });
    }
  }
  return pairs;
}

function dialogPairs(): Pair[] {
  return TONES.flatMap((tone) => {
    const name = tone.charAt(0).toUpperCase() + tone.slice(1);
    return tonePairs("AlertBox.module.css", ALERT, `.tone${name}`);
  });
}

function contrastFor(
  theme: (typeof THEMES)[number],
  pair: Pair,
  vars: Map<string, string>,
): number {
  const where = `${theme} ${pair.selector}`;
  return contrast(
    resolve({ value: pair.foreground }, vars, where),
    resolve(pair.background, vars, where),
  );
}

describe("button and dialog tone contrast", () => {
  it("every enabled button tone reaches 4.5 to 1 in both themes", () => {
    expect(contrast([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);
    for (const theme of THEMES) {
      const vars = variables(themeBlock(theme));
      for (const pair of buttonPairs(false)) {
        const ratio = contrastFor(theme, pair, vars);
        expect(
          ratio,
          `${theme} ${pair.selector}: ${ratio.toFixed(2)} to 1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("every tone rule resolves to a defined colour in both themes", () => {
    const pairs = [...buttonPairs(true), ...dialogPairs()];
    for (const theme of THEMES) {
      const vars = variables(themeBlock(theme));
      for (const pair of pairs) {
        expect(
          () => contrastFor(theme, pair, vars),
          `${theme} ${pair.selector}`,
        ).not.toThrow();
      }
    }
  });

  it("every dialog tone reaches 4.5 to 1 in both themes", () => {
    for (const theme of THEMES) {
      const vars = variables(themeBlock(theme));
      for (const pair of dialogPairs()) {
        const ratio = contrastFor(theme, pair, vars);
        expect(
          ratio,
          `${theme} ${pair.selector}: ${ratio.toFixed(2)} to 1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
