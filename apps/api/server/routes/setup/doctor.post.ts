// POST /setup/doctor: the doctor runner as an NDJSON stream. The installation
// must load before anything streams; an invalid installation is a 422 refusal,
// never a half-streamed report.
import type { H3Event } from "h3";
import { defineEventHandler, setResponseStatus } from "h3";
import { loadInstallation } from "@fleet/installation";
import { createNodeDoctorProbes, runDoctor } from "@fleet/onboarding";

import { readObjectBody } from "../../wiring/http-input";
import { MAX_SETUP_BODY_BYTES } from "../../wiring/setup-mode";

function readOptionalFlag(
  body: Record<string, unknown>,
  name: string,
  fallback: boolean,
): boolean {
  if (body[name] === undefined) {
    return fallback;
  }
  return body[name] === true;
}

export default defineEventHandler(async (event: H3Event) => {
  const body = await readObjectBody(event, { maxBytes: MAX_SETUP_BODY_BYTES });
  const probeSeatsValid =
    body.probeSeats === undefined || typeof body.probeSeats === "boolean";
  const probeServersValid =
    body.probeServers === undefined || typeof body.probeServers === "boolean";
  if (!probeSeatsValid || !probeServersValid) {
    setResponseStatus(event, 400);
    setResponseHeader(event, "content-type", "application/json");
    return { error: "probeSeats and probeServers must be booleans" };
  }
  const probeSeats = readOptionalFlag(body, "probeSeats", false);
  const probeServers = readOptionalFlag(body, "probeServers", true);

  const loadResult = loadInstallation({
    env: process.env as Record<string, string | undefined>,
  });
  if (loadResult.status === "invalid") {
    setResponseStatus(event, 422);
    return { ok: false, errors: loadResult.errors };
  }

  const res = event.node.res;
  // Only the response socket decides whether anything can still be sent:
  // the guard has fully read the request body, so `req.destroyed` carries no
  // signal here (unlike the GET-only change stream).
  if (res.destroyed) {
    if (!res.writableEnded) {
      res.end();
    }
    return;
  }
  res.writeHead(200, {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.flushHeaders();
  try {
    for await (const line of runDoctor(loadResult, createNodeDoctorProbes(), {
      probeSeats,
      probeServers,
      env: process.env as Record<string, string | undefined>,
    })) {
      if (res.destroyed) {
        break;
      }
      res.write(`${JSON.stringify(line)}\n`);
    }
  } catch {
    // An interrupted report must not look complete: drop the connection instead
    // of ending the response. The turn's wait lets the lines already written
    // leave first; destroying in the same tick would discard them.
    await new Promise<void>((resolve) => setImmediate(resolve));
    res.destroy();
    return;
  }
  if (!res.writableEnded) {
    res.end();
  }
});
