// Settings composition: holds the installation load result the start-up produced,
// for the read-only settings route. It reads nothing itself.
import type { LoadResult } from "@fleet/installation";

let configured: LoadResult | null = null;

export function configureSettingsComposition(loadResult: LoadResult | null): void {
  configured = loadResult;
}

export function getSettingsLoadResult(): LoadResult | null {
  return configured;
}
