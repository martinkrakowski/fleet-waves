// Nitro startup plugin: configure the Fleet API runtime from the shared
// `FLEET_STATE_DIR` and `FLEET_API_TOKEN_FILE` environment variables and the
// installation file. When `FLEET_STATE_DIR` is set, a valid
// `FLEET_API_TOKEN_FILE` and a valid installation are both required; without
// either the runtime is NOT configured and every route stays 501, so an
// unconfigured deployment never exposes live dispatch or forge behaviour.
import { loadInstallation } from "@fleet/installation";

import { listenHostRefusal } from "../wiring/listen-host";
import { authenticateRunnerClient } from "../wiring/runner/runner-client-tokens";
import { configureRunnerFromEnv, RUNNER_CLIENT_DIGEST_FILE_ENV } from "../wiring/runner/runner-operator-config";
import { configureFleetApiRuntime } from "../wiring/runtime";
import { bootstrapSetupModeFromEnv } from "../wiring/setup-mode";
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
 * runtime bootstrap, then the check that needs the active token. The first refusal wins and later steps do not run.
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
  bootstrapFleetApiFromEnv(env);
  // The shared bearer is never a runner client token: listing it would hide which of the two is in use.
  if (authenticateRunnerClient(getActiveApiToken() ?? "") !== null) {
    refuse(env.FLEET_STATE_DIR?.trim());
    return { ok: false, reason: `invalid ${RUNNER_CLIENT_DIGEST_FILE_ENV}` };
  }
  return { ok: true };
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
});
