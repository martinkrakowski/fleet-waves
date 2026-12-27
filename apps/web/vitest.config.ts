import { defineConfig } from "vitest/config";

// Next.js compiles JSX itself, so `tsconfig.json` preserves it; the tests need it compiled.
export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
});
