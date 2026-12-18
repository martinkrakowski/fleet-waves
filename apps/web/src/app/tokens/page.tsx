import { loadTokens, queryRefusedData } from "./live";
import { TokensClient } from "./tokens-client";
import { refuseTokenQuery } from "./tokens-view";

export const dynamic = "force-dynamic";

export default async function TokensPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const data = refuseTokenQuery(params) ? queryRefusedData() : await loadTokens();
  return <TokensClient data={data} />;
}
