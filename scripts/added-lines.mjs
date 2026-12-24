// Shared by the lane-gate scripts that judge only a change's added lines: the 1-based added
// line numbers of every file between a merge base and the working tree, from one `git diff -U0`
// with rename detection (a renamed file contributes only the lines it changed, never the whole
// file). `git` is a function taking an argument list and returning trimmed stdout.
export function addedLinesByFile(git, mergeBase) {
  const out = git([
    "-c",
    "core.quotepath=off",
    "diff",
    "-M",
    "-U0",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    mergeBase,
  ]);
  const byFile = new Map();
  let current = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("+++ ")) {
      const name = line.slice(4).split("\t")[0];
      current = name === "/dev/null" ? null : name.replace(/^b\//, "");
      if (current !== null && !byFile.has(current)) byFile.set(current, new Set());
    } else if (current !== null && line.startsWith("@@")) {
      const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
      if (!m) continue;
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      const set = byFile.get(current);
      for (let n = start; n < start + count; n += 1) set.add(n);
    }
  }
  return byFile;
}
