import { describe, expect, it } from "vitest";

import pkg from "../package.json";
import nextConfig from "../next.config";

describe("next config", () => {
  it("sets the four security headers on every path", async () => {
    const rules = await nextConfig.headers?.();
    expect(rules).toEqual([
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
        ],
      },
    ]);
  });

  it("binds the dev server to loopback", () => {
    expect(pkg.scripts.dev).toBe("next dev -H 127.0.0.1");
  });
});
