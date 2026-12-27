/**
 * The release canary of the built command line as a process of its own, for the tests of its end by a signal. The
 * arguments are the input of the run without its `deps`, as JSON, the file that takes what the process does and, when
 * the clean-up is to be held, the file whose creation lets it go on. Between two passes the process waits until a signal
 * has come, so that a test knows in which step it is. After the signal its clock runs ahead at every wait, so that the
 * limit of the stop passes soon. As a caller has to, it writes the result and exits with the code in it.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import process from "node:process";
import { setInterval } from "node:timers";
import { setTimeout as sleep } from "node:timers/promises";

import { openCanaryApi } from "../../cli/dist/release-canary-api.js";
import { runReleaseCanary } from "../../cli/dist/release-canary.js";

const [, , inputText = "", logFile = "", releaseFile = ""] = process.argv;
const log = (line) => appendFileSync(logFile, `${line}\n`);

let isSignalled = false;
let ahead = 0;
const signalled = new Promise((resolve) => {
  const onSignal = () => {
    isSignalled = true;
    resolve();
  };
  // Once only: a second signal meets no handler but the ones of the canary.
  for (const name of ["SIGHUP", "SIGINT", "SIGTERM"]) process.once(name, onSignal);
});

/** Holds the clean-up until the release file is there. */
async function held(done) {
  const result = await done;
  log("cleaning");
  while (!existsSync(releaseFile)) await sleep(50);
  return result;
}

function start({ command, args, cwd, env, onOutput }, name) {
  const child = spawn(command, [...args], { cwd, env, stdio: ["ignore", "pipe", "ignore"], detached: name === "child" });
  const done = new Promise((resolve) => {
    child.once("error", () => resolve({ exitCode: null, signal: null }));
    child.once("close", (exitCode, signal) => {
      log(`ended ${String(child.pid)} ${String(signal)}`);
      resolve({ exitCode, signal });
    });
  });
  child.stdout.setEncoding("utf8").on("data", onOutput);
  log(`${name} ${String(child.pid)}`);
  return { child, done };
}

const deps = {
  start: (spec) => {
    const { child, done } = start(spec, "child");
    return { pid: child.pid, done: isSignalled && releaseFile !== "" ? held(done) : done };
  },
  kill: (pid) => void process.kill(-pid, "SIGKILL"),
  openApi: (input) =>
    openCanaryApi({
      ...input,
      deps: {
        fetch: (url, init) => globalThis.fetch(url, init),
        start: (spec) => {
          const { child, done } = start({ ...spec, onOutput: () => undefined }, "api");
          return { handle: child, exited: done.then(() => undefined) };
        },
      },
    }),
  clock: {
    now: () => Date.now() + ahead,
    wait: async (ms, signal) => {
      if (signal === undefined) {
        log("waiting");
        await signalled;
        ahead += 20 * ms;
      }
      await sleep(signal === undefined ? 250 : ms, undefined, { signal }).catch(() => undefined);
    },
  },
};

// Without this the process would end by itself while only the promise of the signal is open.
setInterval(() => undefined, 60_000);
const result = await runReleaseCanary({ ...JSON.parse(inputText), deps });
log(`result ${JSON.stringify(result)}`);
process.exit(result.signalExitCode ?? 0);
