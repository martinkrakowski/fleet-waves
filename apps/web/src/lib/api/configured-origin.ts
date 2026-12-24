/**
 * The API address the server routes are configured with, checked by the rule of
 * the reads: only a bare HTTP(S) origin is accepted.
 */

import { parseApiBaseUrl, type ApiBaseUrlCheck } from "./transport";

export function configuredApiOrigin(): ApiBaseUrlCheck {
  // Both names are written out: the public one is replaced at build time.
  return parseApiBaseUrl(process.env.FLEET_API_URL ?? process.env.NEXT_PUBLIC_FLEET_API_URL ?? "");
}
