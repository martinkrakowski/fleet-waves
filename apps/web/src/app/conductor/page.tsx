import { loadConductor, loadRunDetail } from "./live";
import { ConductorClient } from "./conductor-client";
import { RunDetail } from "./components/run-detail";

export const dynamic = "force-dynamic";

export default async function ConductorPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const id = typeof params.id === "string" ? params.id.trim() : "";
  if (id !== "") {
    return <RunDetail data={await loadRunDetail(id)} />;
  }
  return <ConductorClient data={await loadConductor()} />;
}
