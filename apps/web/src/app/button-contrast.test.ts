/**
 * Contrast contracts for button and dialog tone colours and the selected ring.
 *
 * The checks read the three stylesheets as text and resolve every custom
 * property from the theme block being checked. They take the colours from the
 * component rules themselves, so a brand token substituted back into a tone
 * rule is caught instead of quietly passing against a copied colour table.
 *
 * For each tone, variant and state the winning declaration is picked the way a
 * browser picks it (specificity, then order), so a later duplicate or a more
 * specific override is what gets measured. CSS the reader does not understand
 * is refused, never skipped.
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

/** Every rule that draws the ring of a selected row or card. */
const SELECTED_RINGS = [
  { css: read(APP_DIR, "lanes", "lanes.module.css"), selector: ".laneSel", base: ".lane" },
  {
    css: read(APP_DIR, "brief", "brief.module.css"),
    selector: '.woItem[aria-current="true"]',
    base: ".woItem",
  },
  { css: read(APP_DIR, "attempt", "attempt.module.css"), selector: ".siblingCurrent", base: ".sibling" },
];

const THEMES = ["light", "dark"] as const;
const TONES = ["neutral", "accent", "ok", "warn", "danger", "decision"] as const;
const VARIANTS = ["outline", "solid", "ghost"] as const;
/** Pseudo-classes that hold in each state; pressing or focusing may also hover. */
const STATES: Record<string, readonly string[]> = {
  rest: [],
  hover: ["hover"],
  focus: ["focus", "focus-visible"],
  "focus and hover": ["focus", "focus-visible", "hover"],
  active: ["active", "focus", "hover"],
  "keyboard active": ["active", "focus", "focus-visible"],
};
/** Every page surface a button can sit on; it shows through ghost and dimmed buttons. */
const SURFACES = ["var(--bg-surface)", "var(--bg-surface-secondary)", "var(--body-bg)"] as const;

type Rgb = [number, number, number];
type Colour = { rgb: Rgb; alpha: number };
type Source = { value: string; over?: string };
type Rule = { selector: string; specificity: number; parts: string[]; body: string };

const THEME_SELECTORS: Record<(typeof THEMES)[number], string> = {
  light: ':root, :root[data-theme="light"]',
  dark: ':root[data-theme="dark"]',
};

/**
 * The tokens of one theme, read from its top-level block only. A token that is set a second
 * time, in that block or under any other rule, is refused: its effective value is not known here.
 */
function themeTokens(css: string, theme: (typeof THEMES)[number]): Map<string, string> {
  const tokens = new Map<string, string>();
  const elsewhere: { name: string; path: string }[] = [];
  const open: string[] = [];
  for (const [, chunk, end] of css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .matchAll(/([^{};]*)([{};])/g)) {
    if (end === "{") {
      open.push(chunk.trim().replace(/\s+/g, " "));
      continue;
    }
    const declaration = chunk.trim().match(/^(--[\w-]+)\s*:\s*([\s\S]+)$/);
    if (declaration) {
      const [, name, value] = declaration;
      const path = open.join(" > ");
      if (path === THEME_SELECTORS[theme]) {
        if (tokens.has(name)) {
          throw new Error(`${theme} theme sets ${name} twice`);
        }
        tokens.set(name, value.trim());
      } else if (!Object.values(THEME_SELECTORS).includes(path)) {
        elsewhere.push({ name, path });
      }
    }
    if (end === "}") {
      open.pop();
    }
  }
  if (tokens.size === 0) {
    throw new Error(`no top-level ${theme} token block`);
  }
  const override = elsewhere.find(({ name }) => tokens.has(name));
  if (override) {
    throw new Error(`${theme} theme token ${override.name} is also set in ${override.path}`);
  }
  return tokens;
}

/** Reads a flat component stylesheet; anything beyond class and state selectors is refused. */
function parseRules(css: string): Rule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: Rule[] = [];
  const rest = text.replace(/([^{}]+)\{([^{}]*)\}/g, (_, selectors: string, body: string) => {
    for (const raw of selectors.split(",")) {
      const selector = raw.trim();
      // A pseudo-element is another box: it never colours the text or fill read here.
      if (/::(?:before|after)$/.test(selector)) {
        continue;
      }
      const parts = selector.match(/\.[\w-]+|:not\(:[a-z-]+\)|:[a-z-]+/g) ?? [];
      if (parts.length === 0 || parts.join("") !== selector) {
        throw new Error(`unsupported selector ${selector}`);
      }
      // Every part is one class or pseudo-class, so the count is the specificity.
      rules.push({ selector, specificity: parts.length, parts, body });
    }
    return "";
  });
  if (rest.trim() !== "") {
    throw new Error(`unsupported css ${rest.trim().slice(0, 60)}`);
  }
  return rules;
}

function matches(rule: Rule, classes: readonly string[], states: readonly string[]): boolean {
  return rule.parts.every((part) => {
    if (part.startsWith(".")) {
      return classes.includes(part.slice(1));
    }
    const negated = part.match(/^:not\(:(.+)\)$/)?.[1];
    return negated === undefined ? states.includes(part.slice(1)) : !states.includes(negated);
  });
}

/** The value the cascade gives `name` on an element with these classes and states. */
function winning(
  rules: Rule[],
  classes: readonly string[],
  states: readonly string[],
  name: string,
): string | undefined {
  let best: { specificity: number; value: string } | undefined;
  for (const rule of rules) {
    if (!matches(rule, classes, states)) {
      continue;
    }
    for (const declaration of rule.body.split(";")) {
      const colon = declaration.indexOf(":");
      const key = declaration.slice(0, colon).trim();
      const value = declaration.slice(colon + 1).trim();
      if (/!important/.test(value) || /^(?:all|filter|background-.+)$/.test(key)) {
        throw new Error(`${rule.selector}: unsupported declaration ${declaration.trim()}`);
      }
      if (key === name && rule.specificity >= (best?.specificity ?? 0)) {
        best = { specificity: rule.specificity, value };
      }
    }
  }
  return best?.value;
}

function required(value: string | undefined, where: string): string {
  if (value === undefined) {
    throw new Error(`${where}: no rule sets it`);
  }
  return value;
}

function parseColour(value: string, vars: Map<string, string>, where: string): Colour {
  const text = value.trim();
  if (text === "transparent") {
    return { rgb: [0, 0, 0], alpha: 0 };
  }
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
    if (colour.alpha !== 1) {
      throw new Error(`${where}: translucent colour ${source.value} needs a backdrop`);
    }
    return colour.rgb;
  }
  return composite(colour, { rgb: resolve({ value: source.over }, vars, where), alpha: 1 });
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

const toneClass = (tone: string) => `tone${tone.charAt(0).toUpperCase()}${tone.slice(1)}`;

/** Text and fill as painted on one surface, with the button's own opacity applied. */
function paint(
  rules: Rule[],
  classes: readonly string[],
  states: readonly string[],
  surface: string,
  vars: Map<string, string>,
  where: string,
): { text: Rgb; fill: Rgb } {
  const pick = (name: string) => winning(rules, classes, states, name);
  const fill = resolve(
    { value: required(pick("background"), `${where} background`), over: surface },
    vars,
    where,
  );
  const text = resolve({ value: required(pick("color"), `${where} color`) }, vars, where);
  const alpha = Number(pick("opacity") ?? "1");
  if (!(alpha >= 0 && alpha <= 1)) {
    throw new Error(`${where}: unsupported opacity`);
  }
  const backdrop: Colour = { rgb: resolve({ value: surface }, vars, where), alpha: 1 };
  return {
    text: composite({ rgb: text, alpha }, backdrop),
    fill: composite({ rgb: fill, alpha }, backdrop),
  };
}

const BUTTONS = VARIANTS.flatMap((variant) =>
  TONES.map((tone) => ({
    name: `${variant} ${tone}`,
    // The class list Button.tsx composes; outline adds no class of its own.
    classes: ["button", ...(variant === "outline" ? [] : [variant]), toneClass(tone)],
  })),
);

describe("button and dialog tone contrast", () => {
  const buttonRules = parseRules(BUTTON);
  const alertRules = parseRules(ALERT);

  it.each(THEMES)("every enabled button state reaches 4.5 to 1 in the %s theme", (theme) => {
    expect(contrast([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);
    const vars = themeTokens(GLOBALS, theme);
    const failures: string[] = [];
    for (const { name, classes } of BUTTONS) {
      for (const [state, pseudo] of Object.entries(STATES)) {
        for (const surface of SURFACES) {
          const where = `${name}, ${state}, on ${surface}`;
          const { text, fill } = paint(buttonRules, classes, pseudo, surface, vars, where);
          const ratio = contrast(text, fill);
          if (ratio < 4.5) {
            failures.push(`${where}: ${ratio.toFixed(2)} to 1`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  // WCAG 1.4.3 exempts inactive controls, so the dimmed ratio has no minimum here. What
  // must hold is that hovering a disabled button never changes how it is painted.
  it.each(THEMES)("a disabled button ignores hover and press in the %s theme", (theme) => {
    const vars = themeTokens(GLOBALS, theme);
    for (const { name, classes } of BUTTONS) {
      for (const surface of SURFACES) {
        const at = (...states: string[]) =>
          paint(buttonRules, classes, ["disabled", ...states], surface, vars, name);
        expect(at("hover"), `${name} on ${surface}`).toEqual(at());
        expect(at("hover", "active"), `${name} on ${surface}`).toEqual(at());
      }
    }
  });

  it.each(THEMES)("every dialog tone reaches 4.5 to 1 in the %s theme", (theme) => {
    const vars = themeTokens(GLOBALS, theme);
    for (const tone of TONES) {
      const where = `${theme} dialog ${tone}`;
      const text = required(winning(alertRules, ["dialog", toneClass(tone)], [], "color"), where);
      const ratio = contrast(
        resolve({ value: text }, vars, where),
        resolve({ value: "var(--bg-surface)" }, vars, where),
      );
      expect(ratio, `${where}: ${ratio.toFixed(2)} to 1`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

/** The only declaration of `name` under exactly this selector, at any depth; a second one is refused. */
function declared(css: string, selector: string, name: string): string {
  const values = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, found]) => found.trim() === selector)
    .flatMap(([, , body]) => body.split(";"))
    .map((line) => line.trim())
    .filter((line) => line.startsWith(`${name}:`))
    .map((line) => line.slice(name.length + 1).trim());
  if (values.length !== 1) {
    throw new Error(`${selector}: ${values.length} declarations of ${name}`);
  }
  return values[0];
}

describe("selected ring contrast", () => {
  const vars = (theme: (typeof THEMES)[number]) => themeTokens(GLOBALS, theme);

  it.each(SELECTED_RINGS)(
    "$selector reaches 3 to 1 against its fill, its halo and the page surfaces in the light theme",
    ({ css, selector, base }) => {
      const light = vars("light");
      const ring = resolve({ value: declared(css, selector, "border-color") }, light, selector);
      const halo = declared(css, selector, "box-shadow").match(/^0 0 0 3px (var\(--[\w-]+\))$/)?.[1];
      const failures: string[] = [];
      const check = (source: Source, name: string) => {
        const ratio = contrast(ring, resolve(source, light, selector));
        if (ratio < 3) {
          failures.push(`${name}: ${ratio.toFixed(2)} to 1`);
        }
      };
      check({ value: declared(css, base, "background") }, "fill");
      for (const surface of SURFACES) {
        check({ value: surface }, surface);
        check({ value: required(halo, `${selector} halo`), over: surface }, `halo on ${surface}`);
      }
      expect(failures).toEqual([]);
    },
  );

  it("the keyboard focus ring is wider than every selected ring and stands off the control", () => {
    const width = (value: string) => Number(value.match(/^(\d+)px solid /)?.[1]);
    const focus = width(declared(GLOBALS, ":focus-visible", "outline"));
    for (const { css, base } of SELECTED_RINGS) {
      expect(focus, base).toBeGreaterThan(width(declared(css, base, "border")));
    }
    expect(declared(GLOBALS, ":focus-visible", "outline-offset")).toMatch(/^[1-9]\d*px$/);
  });

  it("the keyboard focus ring and the selected ring differ in colour in the light theme", () => {
    const light = vars("light");
    const focus = declared(GLOBALS, ":focus-visible", "outline").replace(/^\d+px solid /, "");
    const focusColour = resolve({ value: focus }, light, "focus ring");
    for (const { css, selector } of SELECTED_RINGS) {
      const ring = resolve({ value: declared(css, selector, "border-color") }, light, selector);
      expect(contrast(focusColour, ring), selector).toBeGreaterThan(2);
    }
  });
});

describe("the stylesheet reader", () => {
  const none = new Map<string, string>();

  it("refuses a translucent text, fill or backdrop that has nothing under it", () => {
    const half = "rgba(0, 0, 0, 0.5)";
    expect(() => resolve({ value: half }, none, "x")).toThrow(/needs a backdrop/);
    expect(() => resolve({ value: "#ffffff", over: half }, none, "x")).toThrow(/needs a backdrop/);
    expect(resolve({ value: half, over: "#ffffff" }, none, "x")).toEqual([128, 128, 128]);
  });

  it("refuses a theme block that is nested or whose token is set again", () => {
    const block = (value: string) => `:root[data-theme="dark"] {\n  --text: ${value};\n}\n`;
    const nested = `@media print {\n${block("#000000")}}\n`;
    const read = (css: string) => () => themeTokens(css, "dark");
    expect(themeTokens(block("#ffffff"), "dark").get("--text")).toBe("#ffffff");
    expect(read(nested)).toThrow(/no top-level dark token block/);
    expect(read(block("#ffffff") + nested)).toThrow(/--text is also set in @media print/);
    expect(read(`${block("#ffffff")}html { --text: #000000; }`)).toThrow(/also set in html/);
    expect(read(block("#ffffff") + block("#000000"))).toThrow(/sets --text twice/);
  });

  it("takes a later duplicate and a more specific override, wherever they stand", () => {
    const color = (css: string, ...states: string[]) =>
      winning(parseRules(css), ["a", "b"], states, "color");
    expect(color(".a { color: red; }\n.a { color: blue; }")).toBe("blue");
    expect(color(".a.b { color: blue; }\n.a { color: red; }")).toBe("blue");
    expect(color(".a:hover { color: blue; }\n.a { color: red; }", "hover")).toBe("blue");
    expect(color(".a { color: red; }\n.c { color: blue; }")).toBe("red");
  });

  it("refuses css it cannot rank", () => {
    expect(() => parseRules("@media print { .a { color: red; } }")).toThrow(/unsupported/);
    expect(() => parseRules(".a > .b { color: red; }")).toThrow(/unsupported selector/);
    const important = parseRules(".a { color: red !important; }");
    expect(() => winning(important, ["a"], [], "color")).toThrow(/unsupported declaration/);
  });
});
