import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createGhRunner } from "../gh-runner";

// The real function still runs; the wrapper only records the options it is given.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const MEBIBYTE = 1024 * 1024;

let directory = "";

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "fleet-gh-runner-"));
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

/** A small executable shell script that stands in for the command line tool. */
async function script(name: string, body: string): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("createGhRunner", () => {
  it("resolves with the exit code and the output of a finished command", async () => {
    const tool = await script("finished", 'echo "out $1 $2"\necho "note" >&2');
    const run = createGhRunner({ candidates: [tool] });

    await expect(run(["pr", "view"])).resolves.toEqual({
      exitCode: 0,
      stdout: "out pr view\n",
      stderr: "note\n",
    });
  });

  it("resolves with a non-zero exit code instead of rejecting", async () => {
    const tool = await script("pending", 'echo "waiting"\nexit 8');
    const run = createGhRunner({ candidates: [tool] });

    await expect(run(["pr", "checks"])).resolves.toEqual({
      exitCode: 8,
      stdout: "waiting\n",
      stderr: "",
    });
  });

  it("applies a 30 second limit and a 32 MiB output limit when no option is given", async () => {
    const tool = await script("defaults", "exit 0");
    vi.mocked(execFile).mockClear();

    await createGhRunner({ candidates: [tool] })(["pr", "view"]);

    expect(execFile).toHaveBeenCalledExactlyOnceWith(
      tool,
      ["pr", "view"],
      { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 32 * MEBIBYTE },
      expect.any(Function),
    );
  });

  it("rejects and ends the child when the command outlives its time limit", async () => {
    const pidFile = join(directory, "slow.pid");
    // The trap shows that the child is ended by a signal it cannot ignore.
    const tool = await script("slow", `trap '' TERM\necho $$ > '${pidFile}'\nexec sleep 30`);
    const run = createGhRunner({ candidates: [tool], timeoutMs: 1_000 });

    await expect(run(["pr", "view"])).rejects.toMatchObject({ killed: true, signal: "SIGKILL" });

    const pid = Number((await readFile(pidFile, "utf8")).trim());
    expect(pid).toBeGreaterThan(0);
    await expect.poll(() => isAlive(pid)).toBe(false);
  }, 10_000);

  it("rejects when the output passes the size limit", async () => {
    const tool = await script("large", `head -c ${2 * MEBIBYTE} /dev/zero | tr '\\0' a`);

    await expect(
      createGhRunner({ candidates: [tool], maxOutputBytes: 1024 })(["pr", "list"]),
    ).rejects.toMatchObject({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });

    // Above the default buffer of the runtime, so only the given limit lets it through.
    const result = await createGhRunner({ candidates: [tool], maxOutputBytes: 4 * MEBIBYTE })([
      "pr",
      "list",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toHaveLength(2 * MEBIBYTE);
  });

  it("rejects when no candidate is an executable file", async () => {
    const plain = join(directory, "plain");
    await writeFile(plain, "#!/bin/sh\n", { mode: 0o644 });
    const run = createGhRunner({ candidates: [join(directory, "absent"), plain, directory] });

    await expect(run(["pr", "view"])).rejects.toThrow("gh not found in fixed locations");
  });
});
