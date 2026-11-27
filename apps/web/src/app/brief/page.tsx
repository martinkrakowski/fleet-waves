import { loadBriefData } from "./live";
import { BriefView } from "./brief-view";

export const dynamic = "force-dynamic";

export default async function BriefPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const workOrderId = typeof params.workOrderId === "string" ? params.workOrderId : undefined;
  const data = await loadBriefData(workOrderId);
  return <BriefView data={data} />;
}
