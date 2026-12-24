// Next.js start-up hook (onboarding settings UI plan, U3, third part). It also
// compiles for the edge runtime, so there is no top-level `node:` import: the
// file and descriptor code is loaded inside the `nodejs` branch only. The
// runtime check reads `process.env.NEXT_RUNTIME` literally, so that the bundler
// drops the branch from the edge build.
import type { SetupStartupDeps } from "./lib/setup/startup";

/** The injectable parts of `register`. */
export type RegisterDeps = SetupStartupDeps;

export async function register(deps: RegisterDeps = {}): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { runSetupStartup } = await import("./lib/setup/startup");
    runSetupStartup(deps);
  }
}
