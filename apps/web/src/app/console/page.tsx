import { configuredApiOrigin } from "../../lib/api/configured-origin";
import { ConsoleClient } from "./console-client";
import { readConsoleTargets } from "./console-view";

export const dynamic = "force-dynamic";

export default async function ConsolePage({
  searchParams,
}: Readonly<{
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  const params = await searchParams;
  const targets = readConsoleTargets(params.attempt);
  const configured = configuredApiOrigin().status === "valid";
  return <ConsoleClient configured={configured} targets={targets} />;
}
