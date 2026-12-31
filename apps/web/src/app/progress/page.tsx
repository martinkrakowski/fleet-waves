import { loadProgressData } from "./live";
import { ProgressView } from "./progress-view";

export const dynamic = "force-dynamic";

export default async function ProgressPage() {
  return <ProgressView data={await loadProgressData()} />;
}
