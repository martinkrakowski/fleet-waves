/**
 * Server-side loader for the Brief page's live data layer.
 *
 * TD5a: `GET /v1/work-orders` (A-WO) and W7b are not merged yet, so the page
 * shows the not-configured state and never sample rows. The envelope shape and
 * the listed/empty/error states below are tested through
 * `briefDataFromEnvelope` so W6-w only has to wire the route. This loader must
 * not import the test fixture and must not call `fetch`.
 */

import type { WorkOrderBriefEntry } from "./brief-wire";
import {
  parseWorkOrderBriefListEnvelope,
  selectWorkOrderEntry,
} from "./map-brief";

export type BriefPageData =
  | {
      readonly view: "listed";
      readonly entries: readonly WorkOrderBriefEntry[];
      readonly selectedId: string | null;
    }
  | { readonly view: "empty" }
  | { readonly view: "error"; readonly reason: string }
  | { readonly view: "not-configured"; readonly reason: string };

export async function loadBriefData(
  _selectedWorkOrderId?: string,
): Promise<BriefPageData> {
  return {
    view: "not-configured",
    reason: "GET /v1/work-orders is not served yet",
  };
}

/**
 * Map a `GET /v1/work-orders` envelope to the page data. Every refusal is a
 * typed state: an unexpected shape (including every `null` parser refusal) is
 * an `error`, and an empty list is a distinct `empty` — never `not-configured`.
 */
export function briefDataFromEnvelope(
  envelope: unknown,
  selectedWorkOrderId?: string,
): BriefPageData {
  const unexpected = { view: "error" as const, reason: "api boundary returned an unexpected work-orders shape" };
  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) {
    return unexpected;
  }
  // Read `code` only through its own data-property descriptor so an accessor
  // (own or inherited) is never invoked; an accessor or absent `code` is an
  // unexpected shape, not a value to test.
  const codeDescriptor = Object.getOwnPropertyDescriptor(envelope as Record<string, unknown>, "code");
  if (codeDescriptor === undefined || codeDescriptor.get !== undefined || codeDescriptor.set !== undefined) {
    return unexpected;
  }
  const code = codeDescriptor.value;
  if (typeof code !== "string") {
    return unexpected;
  }
  if (code !== "OK") {
    return {
      view: "error",
      reason: `api boundary answered ${code} for /v1/work-orders`,
    };
  }
  const parsed = parseWorkOrderBriefListEnvelope(envelope);
  if (parsed === null) {
    return unexpected;
  }
  if (parsed.entries.length === 0) {
    return { view: "empty" };
  }
  const selected = selectWorkOrderEntry(parsed.entries, selectedWorkOrderId);
  return {
    view: "listed",
    entries: parsed.entries,
    selectedId: selected === null ? null : selected.workOrder.id,
  };
}
