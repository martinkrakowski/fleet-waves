// POST /setup/validate: check a candidate installation with the rules of the
// write (the hash and the lock apart) and diff it against the file on disk,
// with the salt masked. `keep` puts the salt of the file into a copy of the
// candidate first. Nothing is written here.
import type { H3Event } from "h3";
import { defineEventHandler, setResponseHeader, setResponseStatus } from "h3";
import { positionedErrors, resolveInstallationFile } from "@fleet/installation";
import {
  KEEP_FIELD_ERROR,
  boundSetupDiff,
  boundSetupLines,
  checkWritableInstallation,
  diffInstallationText,
  keepWithheldSetting,
  readHashOf,
  readInstallationFile,
  readKeep,
  serialiseInstallationCandidate,
} from "@fleet/onboarding";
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
  const keep = readKeep(body.keep);
  if (keep === undefined) {
    setResponseStatus(event, 400);
    setResponseHeader(event, "content-type", "application/json");
    return { error: KEEP_FIELD_ERROR };
  }
  const file = resolveInstallationFile(undefined, process.env, process.cwd());
  const current = await readInstallationFile(file);
  if (current.status === "unreadable") {
    setResponseStatus(event, 500);
    return {
      ok: false,
      errors: boundSetupLines([`installation file unreadable: ${current.reason}`]),
      currentHash: "unknown",
    };
  }
  const kept =
    keep.length > 0
      ? keepWithheldSetting(current, body.candidate)
      : { ok: true as const, candidate: body.candidate as HostDraftCandidate };
  // A refused `keep` shows the candidate as it was received.
  const candidate = kept.ok ? kept.candidate : (body.candidate as HostDraftCandidate);
  const diff = diffInstallationText(
    current.status === "read" ? current.text : "",
    serialiseInstallationCandidate(candidate),
  );
  let errors: readonly string[] = [];
  if (kept.ok) {
    const checked = checkWritableInstallation(candidate);
    if (!checked.ok) errors = positionedErrors(candidate, checked.errors);
  } else {
    errors = [kept.error];
  }
  return {
    ok: errors.length === 0,
    errors: boundSetupLines(errors),
    diff: boundSetupDiff(diff),
    currentHash: readHashOf(current),
  };
});
