// GET /setup/state: the current installation file's existence, schema
// version, hash, single/multi-host profile and loader validity. The file's
// contents are never returned: the loader's errors name places by position.
import type { H3Event } from "h3";
import { defineEventHandler, setResponseStatus } from "h3";
import {
  isFleetInstallationV2,
  parseInstallation,
  positionedErrors,
  resolveInstallationFile,
} from "@fleet/installation";
import { boundSetupLines, readInstallationFile } from "@fleet/onboarding";

export default defineEventHandler(async (event: H3Event) => {
  const file = resolveInstallationFile(undefined, process.env, process.cwd());
  const current = await readInstallationFile(file);
  if (current.status === "absent") {
    return {
      exists: false,
      schemaVersion: null,
      hash: "absent",
      profile: null,
      valid: false,
    };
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
  const parsed = parseInstallation(current.value);
  if (!parsed.ok) {
    return {
      exists: true,
      schemaVersion: null,
      hash: current.hash,
      profile: null,
      valid: false,
      errors: boundSetupLines(positionedErrors(current.value, parsed.errors)),
    };
  }
  const profile =
    isFleetInstallationV2(parsed.installation) && Object.keys(parsed.installation.hosts).length > 1
      ? "multi"
      : "single";
  return {
    exists: true,
    schemaVersion: parsed.installation.schemaVersion,
    hash: current.hash,
    profile,
    valid: true,
  };
});
