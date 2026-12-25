// GET /setup/draft: the editable draft of the current installation file and
// the file's hash, both taken from one read. A file the loader refuses is
// answered with the hash and its errors, which name places by position and
// quote nothing from the file. The telemetry salt is never sent: it is left out
// of the draft and named in `withheld`.
import type { H3Event } from "h3";
import { defineEventHandler, setResponseHeader, setResponseStatus } from "h3";
import { positionedErrors, resolveInstallationFile } from "@fleet/installation";
import {
  TELEMETRY_SALT_SETTING,
  boundSetupLines,
  draftFromCurrent,
  readInstallationFile,
} from "@fleet/onboarding";
import type { HostDraftCandidate } from "@fleet/onboarding";

import { isPlainObject } from "../../wiring/http-input";

/** The candidate without the telemetry salt, as a copy, and what was left out. */
function withholdSalt(candidate: HostDraftCandidate): {
  candidate: HostDraftCandidate;
  withheld: string[];
} {
  const policy = candidate.policy;
  const telemetry = isPlainObject(policy) ? policy.telemetry : undefined;
  if (!isPlainObject(policy) || !isPlainObject(telemetry) || !Object.hasOwn(telemetry, "salt")) {
    return { candidate, withheld: [] };
  }
  const kept = Object.fromEntries(Object.entries(telemetry).filter(([key]) => key !== "salt"));
  return {
    candidate: { ...candidate, policy: { ...policy, telemetry: kept } },
    withheld: [TELEMETRY_SALT_SETTING],
  };
}

export default defineEventHandler(async (event: H3Event) => {
  setResponseHeader(event, "cache-control", "no-store");
  const file = resolveInstallationFile(undefined, process.env, process.cwd());
  const current = await readInstallationFile(file);
  if (current.status === "absent") {
    setResponseStatus(event, 404);
    return { error: "no installation file" };
  }
  if (current.status === "unreadable") {
    setResponseStatus(event, 500);
    return {
      exists: true,
      readable: false,
      schemaVersion: null,
      hash: "unknown",
      profile: null,
      valid: false,
      errors: boundSetupLines([`installation file unreadable: ${current.reason}`]),
    };
  }
  const draft = draftFromCurrent(current.value);
  if (draft.kind === "refused") {
    setResponseStatus(event, 422);
    const errors = boundSetupLines(positionedErrors(current.value, draft.errors));
    return { hash: current.hash, kind: draft.kind, errors };
  }
  return { hash: current.hash, ...draft, ...withholdSalt(draft.candidate) };
});
