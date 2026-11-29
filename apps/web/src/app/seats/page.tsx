import { loadSeats, type SeatsQuery } from "./live";
import { SeatsClient } from "./seats-client";

export const dynamic = "force-dynamic";

function pick(
  params: Record<string, string | string[] | undefined>,
  key: string,
): string | undefined {
  const value = params[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export default async function SeatsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const query: SeatsQuery = {
    projectId: pick(params, "project"),
    role: pick(params, "role"),
    kind: pick(params, "kind"),
    workOrderId: pick(params, "workOrderId"),
  };
  return <SeatsClient data={await loadSeats(query)} />;
}
