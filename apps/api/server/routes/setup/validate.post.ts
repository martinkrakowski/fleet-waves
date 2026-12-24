// POST /setup/validate: check a candidate installation with the rules of the
// write (the hash and the lock apart) and diff it against the file on disk,
// with the salt masked. Nothing is written here.
import type { H3Event } from "h3";
import { defineEventHandler, setResponseHeader, setResponseStatus } from "h3";
import { positionedErrors, resolveInstallationFile } from "@fleet/installation";
import {
  checkWritableInstallation,
  diffInstallationText,
  readHashOf,
  readInstallationFile,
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
  const file = resolveInstallationFile(undefined, process.env, process.cwd());
  const current = await readInstallationFile(file);
  if (current.status === "unreadable") {
    setResponseStatus(event, 500);
    return {
      ok: false,
      errors: [`installation file unreadable: ${current.reason}`],
      currentHash: "unknown",
    };
  }
  const checked = checkWritableInstallation(body.candidate);
  const diff = diffInstallationText(
    current.status === "read" ? current.text : "",
    serialiseInstallationCandidate(body.candidate as HostDraftCandidate),
  );
  return {
    ok: checked.ok,
    errors: checked.ok ? [] : positionedErrors(body.candidate, checked.errors),
    diff,
    currentHash: readHashOf(current),
  };
});
