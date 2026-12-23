// Setup-mode runtime (onboarding settings UI plan, U3, second part): the one
// process-wide configuration shared by the session and proxy route handlers.
// Next.js may load a separate module copy for instrumentation and for routes,
// so the runtime lives on `globalThis` under a well-known symbol, never in a
// module-local variable. No `console.*` and no token value in any result.
import { createSetupSessionGate } from "./session";
import type { SetupSessionGate } from "./session";

/** The process-wide setup runtime. */
export type SetupRuntime = {
  readonly socketPath: string;
  readonly webPort: number;
  readonly token: string;
  readonly gate: SetupSessionGate;
  readonly onActivity?: () => void;
};

/** What start-up supplies when the local setup server is configured. */
export type ConfigureSetupRuntimeOptions = {
  readonly token: string;
  readonly socketPath: string;
  readonly webPort: number;
  readonly randomId: () => string;
  readonly onActivity?: () => void;
};

const RUNTIME_KEY: unique symbol = Symbol.for("fleet.setup.runtime");

type RuntimeHolder = typeof globalThis & { readonly [RUNTIME_KEY]?: SetupRuntime };

function holder(): RuntimeHolder {
  return globalThis as RuntimeHolder;
}

/**
 * Install the one runtime and its one session gate. When a runtime already
 * exists it is returned unchanged whatever the new options are: a second gate
 * would allow a second session in one run. `resetSetupRuntime` is the only way
 * to configure again.
 */
export function configureSetupRuntime(options: ConfigureSetupRuntimeOptions): SetupRuntime {
  const existing = getSetupRuntime();
  if (existing !== null) {
    return existing;
  }
  const runtime: SetupRuntime = Object.freeze({
    socketPath: options.socketPath,
    webPort: options.webPort,
    token: options.token,
    gate: createSetupSessionGate({ token: options.token, randomId: options.randomId }),
    ...(options.onActivity === undefined ? {} : { onActivity: options.onActivity }),
  });
  (holder() as { [RUNTIME_KEY]?: SetupRuntime })[RUNTIME_KEY] = runtime;
  return runtime;
}

/** The configured runtime, or `null` outside setup mode. */
export function getSetupRuntime(): SetupRuntime | null {
  return holder()[RUNTIME_KEY] ?? null;
}

/** Remove the runtime. For tests only. */
export function resetSetupRuntime(): void {
  delete (holder() as { [RUNTIME_KEY]?: SetupRuntime })[RUNTIME_KEY];
}
