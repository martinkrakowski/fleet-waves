// POST /setup/validate: parse a candidate installation against the real
// loader and diff it against the file on disk. Nothing is written here.
import type { H3Event } from "h3";
import { defineEventHandler, setResponseHeader, setResponseStatus } from "h3";
import { parseInstallation, resolveInstallationFile } from "@fleet/installation";
import {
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
  const parsed = parseInstallation(body.candidate);
  const diff = diffInstallationText(
    current.status === "read" ? current.text : "",
    serialiseInstallationCandidate(body.candidate as HostDraftCandidate),
  );
  return {
    ok: parsed.ok,
    errors: parsed.ok ? [] : parsed.errors,
    diff,
    currentHash: readHashOf(current),
  };
});
