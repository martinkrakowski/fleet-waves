// POST /setup/write: one compare-and-swap write of the candidate installation
// file. The candidate is re-validated by the loader inside the engine, so a
// refused write can never repair or half-apply an invalid file.
import type { H3Event } from "h3";
import { defineEventHandler, setResponseHeader, setResponseStatus } from "h3";
import { positionedErrors, resolveInstallationFile } from "@fleet/installation";
import {
  KEEP_FIELD_ERROR,
  boundSetupLines,
  isKeepRefusal,
  readKeep,
  writeInstallation,
} from "@fleet/onboarding";
import type { HostDraftCandidate, WriteInstallationResult } from "@fleet/onboarding";

import { isPlainObject, readObjectBody } from "../../wiring/http-input";
import { MAX_SETUP_BODY_BYTES } from "../../wiring/setup-mode";

type Refused = Extract<WriteInstallationResult, { status: "refused" }>;

const CHANGED_ERROR =
  "installation: changed on disk since it was read; reload and confirm again";
const UNREADABLE_ERROR = "installation: unreadable";
const HELD_LOCK_ERROR =
  "installation: another write holds the lock; retry when it has finished. If no fleet write is running, remove the .lock file beside the installation file and retry. Nothing was read or changed.";
const STALE_LOCK_ERROR =
  "installation: the lock was left by a writer that is no longer running; if no fleet write is in progress, remove the .lock file beside the installation file and retry. Nothing was read or changed.";

/** A failed lock or write, with the system's error code and none of its message. */
function writeFailedError(refused: Refused): string {
  const [line = ""] = refused.errors;
  const rest = line.startsWith(`${refused.file}: `) ? line.slice(refused.file.length + 2) : "";
  const [, step = "written", code] =
    /^could not be (locked|written) \((?:(E[A-Z0-9]+):)?/.exec(rest) ?? [];
  return `installation: could not be ${step}${code === undefined ? "" : ` (${code})`}`;
}

/** The refusal's lines as they may be answered; the CLI keeps the engine's own. */
function answeredErrors(refused: Refused, candidate: unknown): readonly string[] {
  switch (refused.reason) {
    case "invalid":
      // A refused `keep` is a fixed text already.
      return refused.errors.every(isKeepRefusal)
        ? refused.errors
        : positionedErrors(candidate, refused.errors);
    case "changed":
      return [CHANGED_ERROR];
    case "unreadable":
      return [UNREADABLE_ERROR];
    case "locked":
      return [
        refused.errors[0]?.startsWith(`${refused.file}.lock: stale lock `)
          ? STALE_LOCK_ERROR
          : HELD_LOCK_ERROR,
      ];
    case "write-failed":
      return [writeFailedError(refused)];
  }
}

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
  const keep = readKeep(body.keep);
  if (keep === undefined) {
    setResponseStatus(event, 400);
    setResponseHeader(event, "content-type", "application/json");
    return { error: KEEP_FIELD_ERROR };
  }
  const file = resolveInstallationFile(undefined, process.env, process.cwd());
  const result = await writeInstallation({
    file,
    candidate: body.candidate as HostDraftCandidate,
    expectedHash: body.expectedHash,
    keep,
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
  return { ...result, errors: boundSetupLines(answeredErrors(result, body.candidate)) };
});
