import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isAbsolute } from "node:path";
import { realpath } from "node:fs/promises";
const exec = promisify(execFile);
async function git(root, ...args) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(PATH|SystemRoot|windir|TEMP|TMP)$/i.test(k),
    ),
  );
  const { stdout } = await exec("git", ["--no-pager", "-C", root, ...args], {
    env: {
      ...env,
      GIT_NO_LAZY_FETCH: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "",
      GIT_NO_REPLACE_OBJECTS: "1",
    },
    windowsHide: true,
    timeout: 10000,
    maxBuffer: 512 * 1024,
  });
  return stdout.trimEnd();
}
export async function pin(source, revision) {
  if (
    typeof source !== "string" ||
    !isAbsolute(source) ||
    /^[\\/]{2}|[\x00-\x1f]/.test(source)
  )
    throw Error("BAD_CONTEXT");
  const ref = { source, revision: revision ?? null };
  try {
    const root = await realpath(source);
    if (
      /^[\\/]{2}/.test(root) ||
      (await realpath(await git(root, "rev-parse", "--show-toplevel"))) !== root
    )
      throw Error();
    const head = await git(root, "rev-parse", "--verify", "HEAD^{commit}");
    if (!/^[0-9a-f]{40,64}$/.test(head)) throw Error();
    return {
      ...ref,
      root,
      head,
      status: revision
        ? head.startsWith(revision.toLowerCase())
          ? "declared-match"
          : "revision-mismatch"
        : "unverified",
    };
  } catch {
    return { ...ref, status: "unavailable" };
  }
}
export async function correlate(ref, frame, locations = []) {
  const local = [],
    summary = { status: ref.status, matches: [] };
  if (!ref.head || ref.status === "revision-mismatch")
    return { summary, local };
  const samples = frame.signals?.samples ?? [];
  const names = [
    ...new Set([
      ...samples.map((s) => s.entry),
      ...frame.passes.map((p) => p.name),
      ...samples.flatMap((s) => s.bindings),
    ]),
  ]
    .filter((n) => /^[a-zA-Z_]\w{5,95}$/.test(n))
    .slice(0, 32);
  if (!names.length) return { summary, local };
  try {
    if ((await realpath(ref.source)) !== ref.root) throw Error();
    const rows = await git(
      ref.root,
      "grep",
      "--no-textconv",
      "--no-color",
      "-n",
      "-o",
      "-I",
      "-w",
      "-F",
      ...names.flatMap((n) => ["-e", n]),
      ref.head,
      "--",
      ...[
        "slang",
        "hlsl",
        "hlsli",
        "glsl",
        "frag",
        "vert",
        "comp",
        "shader",
        "cginc",
        "ush",
        "usf",
        "metal",
        "cpp",
        "h",
        "cs",
      ].map((e) => "*." + e),
    );
    const counts = new Map();
    for (const row of rows.split(/\r?\n/)) {
      const m = /^[a-f0-9]+:(.+):(\d+):(\w+)$/.exec(row);
      if (!m || !names.includes(m[3])) continue;
      const n = m[3],
        count = (counts.get(n) ?? 0) + 1;
      counts.set(n, count);
      if (count <= 3) {
        local.push(n + " → " + m[1] + ":" + m[2]);
        locations.push({ symbol: n, path: m[1], line: Number(m[2]) });
      }
    }
    summary.matches = Array.from(counts, ([symbol, count]) => ({
      symbol,
      count,
    }));
  } catch (e) {
    if (e.code !== 1) summary.status = "scan-failed";
  }
  return { summary, local };
}
