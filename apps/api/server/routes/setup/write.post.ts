// POST /setup/write: one compare-and-swap write of the candidate installation
// file. The candidate is re-validated by the loader inside the engine, so a
// refused write can never repair or half-apply an invalid file.
import type { H3Event } from "h3";
import { defineEventHandler, setResponseHeader, setResponseStatus } from "h3";
import { resolveInstallationFile } from "@fleet/installation";
import { writeInstallation } from "@fleet/onboarding";
import type { HostDraftCandidate } from "@fleet/onboarding";

import { isPlainObject, readObjectBody } from "../../wiring/http-input";
import { MAX_SETUP_BODY_BYTES } from "../../wiring/setup-mode";

export default defineEventHandler(async (event: H3Event) => {
  const body = await readObjectBody(event, { maxBytes: MAX_SETUP_BODY_BYTES });
  if (!isPlainObject(body.candidate)) {
    setResponseStatus(event, 400);
    setResponseHeader(event, "content-type", "application/json");
    return { error: "candidate must be a JSON object" };
  }
  if (typeof body.expectedHash !== "string" || body.expectedHash.length === 0) {
    setResponseStatus(event, 400);
    setResponseHeader(event, "content-type", "application/json");
    return { error: "expectedHash must be a non-empty string" };
  }
  const file = resolveInstallationFile(undefined, process.env, process.cwd());
  const result = await writeInstallation({
    file,
    candidate: body.candidate as HostDraftCandidate,
    expectedHash: body.expectedHash,
  });
  if (result.status === "written") {
    return { status: "written", file: result.file, hash: result.hash };
  }
  const status =
    result.reason === "changed" || result.reason === "locked"
      ? 409
      : result.reason === "invalid"
        ? 422
        : 500;
  setResponseStatus(event, status);
  return result;
});
