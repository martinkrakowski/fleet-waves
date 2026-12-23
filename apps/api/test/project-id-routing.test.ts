// Every project id the web write proxy accepts must reach its own route on the
// real h3 router, unchanged and under the route's scope.
import { createServer, type Server } from "node:http";
import { createApp, createRouter, defineEventHandler, toNodeListener } from "h3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WRITE_OPERATIONS } from "../../web/src/lib/write-operations";
import { routeParam } from "../server/wiring/http-input";
import { requiredScope } from "../server/wiring/route-scopes";

const SEQUENCES = ["%", "%%", "%20", "%23", "%25", "%252F", "%2E%2E", "%2F", "%3F", "%5C", "%00"];
const PRINTABLE = Array.from({ length: 0x7f - 0x20 }, (_, i) => String.fromCharCode(0x20 + i));
const IDS = [...PRINTABLE, ...SEQUENCES, "é", "😀"].map((part) => `a${part}b`);

describe("project ids on the real router", () => {
  let server: Server;
  let base = "";

  beforeAll(async () => {
    const router = createRouter();
    for (const action of ["probe", "retire"]) {
      router.post(
        `/v1/projects/:id/${action}`,
        defineEventHandler((event) => ({
          action,
          id: routeParam(event, "id"),
          scope: requiredScope("POST", event.path),
        })),
      );
    }
    server = createServer(toNodeListener(createApp().use(router)));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(() => {
    server.close();
  });

  it.each(["probe", "retire"])("routes every accepted id to %s", async (action) => {
    const operation = WRITE_OPERATIONS[`${action}Project`]!;
    let sent = 0;
    for (const id of IDS) {
      const path = operation.buildPath({ projectId: id });
      if (path === null) {
        continue;
      }
      const response = await fetch(`${base}${path}`, { method: "POST" });
      expect(await response.json(), id).toEqual({ action, id, scope: "operate" });
      sent += 1;
    }
    // Only the ids holding "/", "\" or "?" are refused.
    expect(sent).toBe(IDS.length - 3);
  });
});
