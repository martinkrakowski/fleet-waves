/**
 * The release canary of the built command line as a process of its own, for the tests of its end by a signal. The
 * arguments are the input of the run without its `deps`, as JSON, and the file that takes what the process does.
 * Between two passes it waits until a signal has come, so that a test knows in which step it is.
 */
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import process from "node:process";
import { clearInterval, setInterval } from "node:timers";
import { setTimeout as sleep } from "node:timers/promises";

import { openCanaryApi } from "../../cli/dist/release-canary-api.js";
import { runReleaseCanary } from "../../cli/dist/release-canary.js";

const [, , inputText = "", logFile = ""] = process.argv;
const log = (line) => appendFileSync(logFile, `${line}\n`);

const signalled = new Promise((resolve) => {
  for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => resolve());
});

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
    return { pid: child.pid, done };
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
    now: () => Date.now(),
    wait: async (ms, signal) => {
      if (signal === undefined) {
        log("waiting");
        await signalled;
      }
      await sleep(signal === undefined ? 250 : ms, undefined, { signal }).catch(() => undefined);
    },
  },
};

// Without this the process would end by itself while only the promise of the signal is open.
const open = setInterval(() => undefined, 60_000);
const result = await runReleaseCanary({ ...JSON.parse(inputText), deps });
clearInterval(open);
log(`result ${result.result}`);
