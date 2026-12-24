import { ROUTES, SCOPES } from "@fleet-waves/contracts/api";
import { describe, expect, it } from "vitest";

import { FROZEN_SCOPES, requiredScope } from "../server/wiring/route-scopes.js";

describe("the contracts package and the route scopes", () => {
  it("names the scopes that the API enforces", () => {
    expect([...SCOPES]).toEqual([...FROZEN_SCOPES]);
  });

  it.each(ROUTES.map((route) => [route.method, route.path, route.scope] as const))(
    "%s %s exists in the API with the scope %s",
    (method, path, scope) => {
      expect(requiredScope(method, path.replace(":id", "question-1"))).toBe(scope);
    },
  );
});
