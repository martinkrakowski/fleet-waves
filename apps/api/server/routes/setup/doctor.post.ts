// POST /setup/doctor: the doctor runner as an NDJSON stream. The installation
// must load before anything streams; an invalid installation is a 422 refusal,
// never a half-streamed report. Its errors name places by position.
import type { H3Event } from "h3";
import { defineEventHandler, setResponseStatus } from "h3";
import { statSync } from "node:fs";
import { loadInstallation, positionedErrors, resolveInstallationFile } from "@fleet/installation";
import {
  boundSetupDoctorLine,
  boundSetupLines,
  createNodeDoctorProbes,
  readInstallationFile,
  runDoctor,
} from "@fleet/onboarding";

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

/**
 * The hash and value of the file, or nothing when the path holds something
 * other than a regular file: opening such a path could wait for ever.
 */
async function readRegularInstallationFile(file: string) {
  try {
    if (!statSync(file).isFile()) return undefined;
  } catch {
    // No file, or one that cannot be seen: the read reports which.
  }
  const read = await readInstallationFile(file);
  return read.status === "read"
    ? { key: read.hash, value: read.value }
    : { key: read.status, value: undefined };
}

/**
 * The loaded installation and, for a refused one, its errors by position. The
 * file is read before and after the load: when the bytes differ, positions
 * taken from either read could name the wrong place, so none is given.
 */
async function loadWithPositions() {
  const env = process.env as Record<string, string | undefined>;
  const file = resolveInstallationFile(undefined, env, process.cwd());
  const before = await readRegularInstallationFile(file);
  const loadResult = loadInstallation({ env });
  if (loadResult.status !== "invalid") {
    return { loadResult, errors: [] };
  }
  const after = await readRegularInstallationFile(file);
  const errors =
    before !== undefined && before.key === after?.key
      ? positionedErrors(before.value, loadResult.errors, loadResult.file)
      : loadResult.errors.map(() => "installation: not valid");
  return { loadResult, errors };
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

  const { loadResult, errors } = await loadWithPositions();
  if (loadResult.status === "invalid") {
    setResponseStatus(event, 422);
    return { ok: false, errors: boundSetupLines(errors) };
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
      res.write(`${JSON.stringify(boundSetupDoctorLine(line))}\n`);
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
