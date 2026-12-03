import { loadOrchestrators } from "./live";
import { OrchestratorsClient } from "./orchestrators-client";

export const dynamic = "force-dynamic";

export default async function OrchestratorsPage() {
  return <OrchestratorsClient data={await loadOrchestrators()} />;
}
