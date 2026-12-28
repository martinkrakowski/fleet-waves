// Nitro startup plugin: configure the Fleet API runtime from the shared
// `FLEET_STATE_DIR` and `FLEET_API_TOKEN_FILE` environment variables and the
// installation file. When `FLEET_STATE_DIR` is set, a valid
// `FLEET_API_TOKEN_FILE` and a valid installation are both required; without
// either the runtime is NOT configured and every route stays 501, so an
// unconfigured deployment never exposes live dispatch or forge behaviour.
import { loadInstallation } from "@fleet/installation";

import { listenHostRefusal } from "../wiring/listen-host";
import { configureRunnerFromEnv, refuseListedApiToken, runnerMemoryNotice } from "../wiring/runner/runner-operator-config";
import { configureFleetApiRuntime } from "../wiring/runtime";
import { bootstrapSetupModeFromEnv } from "../wiring/setup-mode";
import { configureServiceCredentialFromEnv } from "../wiring/service-caller";
import { configureSessionExchange } from "../wiring/session-exchange";
import { getActiveApiToken, readApiTokenFromFile, setActiveApiToken } from "../wiring/token";
import { issueWebLoginCode, removeWebLoginCodeFile, resetWebLogin } from "../wiring/web-login";

function refuse(stateDir?: string): false {
  setActiveApiToken(null);
  configureFleetApiRuntime(null);
  configureSessionExchange();
  resetWebLogin();
  if (stateDir) {
    removeWebLoginCodeFile(stateDir);
  }
  return false;
}

export function bootstrapFleetApiFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const stateDir = env.FLEET_STATE_DIR?.trim();
  if (!stateDir) {
    return refuse();
  }

  const tokenFile = env.FLEET_API_TOKEN_FILE?.trim();
  if (!tokenFile) {
    return refuse(stateDir);
  }
  const token = readApiTokenFromFile(tokenFile);
  if (!token) {
    return refuse(stateDir);
  }

  const loadResult = loadInstallation({ env: env as Record<string, string | undefined> });
  if (loadResult.status === "invalid") {
    return refuse(stateDir);
  }

  setActiveApiToken(token);
  configureFleetApiRuntime({
    stateDir,
    installation: loadResult.installation,
    loadResult,
    env: env as Record<string, string | undefined>,
  });
  // A null return means the login stays closed; the API still serves reads.
  issueWebLoginCode(stateDir);
  return true;
}

const definePlugin =
  typeof defineNitroPlugin === "function"
    ? defineNitroPlugin
    : <T>(plugin: T) => plugin;

/**
 * Normal-mode startup order: the listen-host check, then the runner operator configuration, then the
 * service credential, then the runtime bootstrap, then the check that needs the active token. The first refusal
 * wins and later steps do not run.
 */
export function startFleetApi(
  env: NodeJS.ProcessEnv = process.env,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const refusal = listenHostRefusal(env);
  if (refusal !== null) {
    return { ok: false, reason: refusal };
  }
  const runner = configureRunnerFromEnv(env as Record<string, string | undefined>);
  if (!runner.ok) {
    return { ok: false, reason: runner.reason };
  }
  const service = configureServiceCredentialFromEnv(env);
  if (!service.ok) {
    return service;
  }
  bootstrapFleetApiFromEnv(env);
  // The API's own token is neither a runner credential nor a runner client token.
  const apiToken = getActiveApiToken();
  const listed = apiToken === null ? runner : refuseListedApiToken(env as Record<string, string | undefined>, apiToken);
  if (!listed.ok) {
    refuse(env.FLEET_STATE_DIR?.trim());
  }
  return listed;
}

export default definePlugin(() => {
  if (process.env.FLEET_SETUP_MODE?.trim() === "1") {
    // Setup mode never configures the normal runtime: only the `/setup`
    // routes are served, on a Unix socket, with the setup bearer token.
    const setup = bootstrapSetupModeFromEnv(process.env);
    if (!setup.ok) {
      process.stderr.write(`fleet-api: refusing to start: ${setup.reason}\n`);
      process.exit(1);
    }
    return;
  }
  const started = startFleetApi(process.env);
  if (!started.ok) {
    process.stderr.write(`fleet-api: refusing to start: ${started.reason}\n`);
    process.exit(1);
  }
  const notice = runnerMemoryNotice();
  if (notice !== null) {
    process.stderr.write(`fleet-api: ${notice}\n`);
  }
});
