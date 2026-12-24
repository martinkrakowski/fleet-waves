/**
 * Server-side loader of the settings summary.
 *
 * Reads `GET /v1/settings` once. There is no fixture: an unread or refused
 * answer is reported as such, never as an installation with nothing in it.
 */

import {
  createFleetWebApiClient,
  type FleetWebApiClient,
} from "../../lib/api-client";
import { NOT_IMPLEMENTED_STATUS } from "../../lib/api/transport";
import { NOT_CONFIGURED_REASON } from "../attempt/live";
import { parseSettingsEnvelope, type SettingsSummary } from "./map-settings";

export type SettingsView =
  | { readonly view: "loaded"; readonly summary: SettingsSummary }
  | { readonly view: "error"; readonly reason: string }
  | { readonly view: "not-configured" };

export type SettingsData = SettingsView & { readonly observedAtIso: string };

const UNEXPECTED_ANSWER =
  "api boundary returned an unexpected settings answer for /v1/settings";

export async function loadSettings(
  client: Pick<FleetWebApiClient, "fetchSettings"> = createFleetWebApiClient(),
  now: () => Date = () => new Date(),
): Promise<SettingsData> {
  const observedAtIso = now().toISOString();
  if (client.fetchSettings === undefined) {
    return { view: "not-configured", observedAtIso };
  }
  const endpoint = await client.fetchSettings(null);

  if (endpoint.source === "fixture-fallback") {
    if (
      endpoint.fallbackReason === NOT_CONFIGURED_REASON ||
      endpoint.status === NOT_IMPLEMENTED_STATUS
    ) {
      return { view: "not-configured", observedAtIso };
    }
    const reason = endpoint.fallbackReason ?? "the api client gave no fallback reason";
    return { view: "error", reason, observedAtIso };
  }

  const summary = parseSettingsEnvelope(endpoint.data);
  return summary === null
    ? { view: "error", reason: UNEXPECTED_ANSWER, observedAtIso }
    : { view: "loaded", summary, observedAtIso };
}
