import { execFileSync, spawn } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  lstatSync,
  realpathSync,
} from "node:fs";
import { join, relative, resolve, sep, isAbsolute } from "node:path";
import {
  ensure,
  hash,
  writeDenial,
  type Edit,
  type Task,
  type Plan,
  type WriteGrant,
} from "./domain.js";
const gitEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
};
for (const name of [
  "GIT_WORK_TREE",
  "GIT_DIR",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
])
  delete (gitEnv as NodeJS.ProcessEnv)[name];
export function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
      ...args,
    ],
    {
      cwd,
      env: gitEnv,
      encoding: "utf8",
      maxBuffer: 8e6,
      timeout: 120000,
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trimEnd();
}
function below(root: string, file: string) {
  const rel = relative(root, file);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}
export function separate(repo: string, state: string) {
  const root = realpathSync(repo);
  ensure(
    realpathSync(git(root, "rev-parse", "--show-toplevel")) === root,
    "Expected the project Git root",
  );
  let parent = resolve(state);
  while (!existsSync(parent)) parent = resolve(parent, "..");
  const dest = resolve(realpathSync(parent), relative(parent, resolve(state)));
  ensure(
    !below(root, dest) && !below(dest, root),
    "Use a separate state directory outside the project",
  );
  return root;
}
export function checkedPath(root: string, file: string) {
  const target = resolve(root, file);
  ensure(
    target !== resolve(root) && below(resolve(root), target),
    "Outside workspace",
  );
  let p = root;
  for (const part of file.split("/")) {
    ensure(
      part &&
        part !== "." &&
        part !== ".." &&
        part.toLowerCase() !== ".git" &&
        !part.includes("\\"),
      "Invalid path",
    );
    p = join(p, part);
    try {
      ensure(!lstatSync(p).isSymbolicLink(), "Symlink not allowed: " + file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  return target;
}
export function sources(root: string, files: string[], cap: number) {
  const rows = [];
  let total = 0;
  for (const path of new Set(files)) {
    const f = checkedPath(root, path);
    if (!existsSync(f)) {
      rows.push({ path, missing: true });
      continue;
    }
    const stat = lstatSync(f);
    total += stat.size;
    ensure(
      stat.isFile() && total <= cap,
      "Source too large or not regular: " + path,
    );
    const buf = readFileSync(f);
    ensure(!buf.includes(0), "Binary source " + path);
    rows.push({ path, sha256: hash(buf), text: buf.toString("utf8") });
  }
  return rows;
}
const envGroupMap: Record<string, string[]> = {
  base: ["HOME", "USERPROFILE", "SystemRoot"],
  path: ["PATH", "PATHEXT", "COMSPEC"],
  locale: ["LANG"],
  temp: ["TEMP", "TMP", "TMPDIR"],
};
// Build the child environment from plan-declared groups and explicit names.
// Nothing else from the host environment is inherited.
export function buildEnv(config?: Plan["environment"]): Record<string, string> {
  const groups = config?.groups ?? ["base", "path", "locale", "temp"];
  const allow = config?.allow ?? [];
  const env: Record<string, string> = {};
  const names = new Set<string>();
  for (const g of groups) for (const n of envGroupMap[g] ?? []) names.add(n);
  for (const n of allow) names.add(n);
  for (const n of names) {
    const value = process.env[n];
    if (value !== undefined) env[n] = value;
  }
  return env;
}
export class Workspace {
  readonly repo: string;
  readonly worktree: string;
  readonly ref = "refs/opticks/integration";
  constructor(readonly dir: string) {
    this.repo = join(dir, "repository");
    this.worktree = join(dir, "worktree");
  }
  init(
    source: string,
    base: string,
    strategy: "isolated" | "shared" = "isolated",
  ) {
    ensure(!existsSync(this.repo), "State directory already has a repository");
    ensure(
      git(source, "rev-parse", "--verify", base + "^{commit}") === base,
      "Unknown source commit",
    );
    git(
      this.dir,
      "clone",
      "-q",
      // Shared clones reuse the source object database via alternates, which
      // avoids copying large local repositories.
      ...(strategy === "shared" ? ["--shared"] : ["--no-local"]),
      "--no-checkout",
      "--",
      source,
      this.repo,
    );
    git(this.repo, "remote", "remove", "origin");
    git(this.repo, "config", "gc.auto", "0");
    git(this.repo, "update-ref", this.ref, base, "0".repeat(40));
  }
  head() {
    return git(this.repo, "rev-parse", "--verify", this.ref);
  }
  advance(base: string, next: string) {
    if (this.head() === next) return;
    ensure(
      this.head() === base && git(this.repo, "rev-parse", next + "^") === base,
      "Integration conflict",
    );
    git(this.repo, "update-ref", this.ref, next, base);
  }
  // A single reusable worktree slot keeps repeated attempts cheap on large
  // repositories. Attempts are serialized by the journal writer lock.
  reset(root: string, sha: string) {
    ensure(git(root, "rev-parse", "HEAD") === sha, "Unexpected worktree HEAD");
    git(root, "checkout", "--quiet", "--force", "--detach", sha);
    git(root, "clean", "-qfdx");
  }
  async checkout<T>(sha: string, fn: (dir: string) => Promise<T>) {
    const root = this.worktree;
    if (!existsSync(root))
      git(this.repo, "worktree", "add", "--quiet", "--detach", root, sha);
    else {
      git(root, "checkout", "--quiet", "--force", "--detach", sha);
      git(root, "clean", "-qfdx");
    }
    try {
      return await fn(root);
    } finally {
      try {
        git(root, "checkout", "--quiet", "--force", "--detach", sha);
        git(root, "clean", "-qfdx");
      } catch {
        rmSync(root, { recursive: true, force: true });
        git(this.repo, "worktree", "prune");
      }
    }
  }
}
export function clean(root: string, sha: string) {
  ensure(
    git(root, "rev-parse", "HEAD") === sha &&
      !git(root, "status", "--porcelain", "--untracked-files=all"),
    "Checks changed workspace or HEAD",
  );
}
// Commit messages follow the host repository's convention: a conventional
// commit subject plus an optional body. Task, decision and phase identifiers
// stay in the controller state and never reach the hosted history.
export function commitMessage(t: Task) {
  if (t.commit) {
    const lines = t.commit.split(/\r?\n/);
    return {
      subject: lines[0]!.trim().slice(0, 120),
      body: lines.slice(1).join("\n").trim(),
    };
  }
  const cleaned = t.title
    .replace(/^\s*[A-Za-z]{1,4}-?\d+\s*[:：]?\s*/, "")
    .replace(/\s*\[[A-Za-z]{0,3}\d*\]\s*$/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 96);
  return { subject: "feat: " + cleaned, body: "" };
}
// Host-side final gate: every modified, created or deleted path must pass the
// same write boundary enforced by the Pi extension.
export function commitWorkspace(
  root: string,
  base: string,
  t: Task,
  grant: WriteGrant,
  _decision?: string,
  edit?: Edit,
) {
  ensure(git(root, "rev-parse", "HEAD") === base, "Worktree moved");
  if (edit) {
    const seen = new Set<string>();
    for (const { path, content } of edit.changes) {
      ensure(!seen.has(path), "Duplicate write " + path);
      seen.add(path);
      const denial = writeDenial(grant, path);
      ensure(!denial, denial ?? "Unauthorized write");
      const target = checkedPath(root, path);
      mkdirSync(resolve(target, ".."), { recursive: true });
      writeFileSync(target, content);
    }
  }
  git(root, "add", "--all", "--", ".");
  const names = git(
    root,
    "diff",
    "--cached",
    "--name-only",
    "-z",
    "--no-renames",
    base,
  )
    .split("\0")
    .filter(Boolean);
  ensure(names.length > 0, "No change");
  for (const name of names) {
    const denial = writeDenial(grant, name);
    ensure(!denial, denial ?? "Unauthorized diff");
    checkedPath(root, name);
  }
  git(root, "diff", "--cached", "--check");
  const message = commitMessage(t);
  git(
    root,
    "-c",
    "user.name=" + (process.env.OPTICKS_GIT_NAME ?? "PhotonOvO"),
    "-c",
    "user.email=" + (process.env.OPTICKS_GIT_EMAIL ?? "photonovo@users.noreply.github.com"),
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    message.subject,
    ...(message.body ? ["-m", message.body] : []),
  );
  const sha = git(root, "rev-parse", "HEAD");
  ensure(git(root, "rev-parse", sha + "^") === base, "Bad candidate parent");
  clean(root, sha);
  return {
    sha,
    names,
    diff: git(root, "diff", "--no-ext-diff", base, sha, "--"),
  };
}
export type Check = {
  cmd: string[];
  ok: boolean;
  output: string;
  code: number | null;
  timedOut: boolean;
};
// Scope synchronous exit cleanup to supervised work. The checks are detached
// process groups on POSIX, so stopping the worker's group alone misses them.
const supervisedChecks = new AsyncLocalStorage<boolean>();
export function withCheckCleanup<T>(fn: () => Promise<T>): Promise<T> {
  return supervisedChecks.run(true, fn);
}
export function check(
  root: string,
  cmd: string[],
  timeout: number,
  env: Record<string, string> = buildEnv(),
): Promise<Check> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd[0]!, cmd.slice(1), {
      cwd: root,
      shell: false,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let output = "",
      timedOut = false;
    const append = (b: Buffer) => {
      output = (output + b.toString()).slice(-12000);
    };
    p.stdout.on("data", append);
    p.stderr.on("data", append);
    const terminate = () => {
      if (p.pid)
        try {
          if (process.platform === "win32")
            execFileSync("taskkill", ["/PID", String(p.pid), "/T", "/F"], {
              stdio: "ignore",
            });
          else process.kill(-p.pid, "SIGKILL");
        } catch {
          p.kill("SIGKILL");
        }
    };
    if (supervisedChecks.getStore()) process.once("exit", terminate);
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeout);
    p.on("error", (e) => {
      process.off("exit", terminate);
      clearTimeout(timer);
      reject(e);
    });
    p.on("close", (code) => {
      process.off("exit", terminate);
      clearTimeout(timer);
      resolve({ cmd, ok: code === 0 && !timedOut, output, code, timedOut });
    });
  });
}
