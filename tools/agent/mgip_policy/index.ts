/**
 * MGIP policy extension. Loaded explicitly into every headless sub-agent
 * (`pi -ne -e tools/agent/mgip_policy/index.ts`) with a per-run contract in
 * MGIP_POLICY. It is the in-process half of the four-domain boundary:
 *
 *   domain 1  owner policy/schema/tools/roadmap/agent rules   never writable
 *   domain 2  whitelisted test paths                          QA only, add-only
 *   domain 3  product source                                  Engineer, exact paths
 *   domain 4  sealed evidence/manifest                        never writable
 *
 * The deterministic controller re-checks the real git diff after the process
 * exits; this layer stops a bad tool call before it touches the worktree and
 * records the decision in policy-audit.jsonl for the HTML dashboard.
 * The file is also reachable through Pi's project-local discovery when a copy
 * is present under .pi/extensions/; the handler stays inert unless the
 * launcher sets MGIP_SUBAGENT or MGIP_POLICY, so the owner's interactive
 * session is never constrained by it.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";

export interface PolicyContract {
  role: string;
  cwd: string;
  allowed_paths?: string[];
  test_globs?: string[];
  write_mode?: "none" | "exact" | "tests-add-only";
  audit?: string;
}

export interface PolicyDecision {
  allow: boolean;
  reason: string;
}

/** Always read-only for every role, regardless of the contract. */
export const PROTECTED_PREFIXES = [
  "validation/",
  "tools/",
  "roadmap/",
  "resources/",
  ".pi/",
  ".git/",
  "out/",
];

export const PROTECTED_NAMES = ["AGENTS.md", "AGENT.md"];

const MUTATING = new Set(["write", "edit"]);
const SHELL = new Set(["bash", "powershell"]);

export function loadContract(env: Record<string, string | undefined> = process.env): PolicyContract | null {
  const file = env.MGIP_POLICY;
  if (!file) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as PolicyContract;
  } catch {
    return null;
  }
}

/** Convert a whitelist glob such as `tests/render/agent_*.cpp` to a RegExp. */
export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const body = escaped.replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*");
  return new RegExp("^" + body + "$");
}

function nearestExisting(target: string): string {
  let current = target;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

/**
 * Normalise a requested write path to a cwd-relative posix path.
 * Returns null when the target escapes the worktree (absolute path elsewhere,
 * `..` traversal, hidden directory or symlink pointing outside the cwd).
 */
export function relativeTarget(cwd: string, raw: string): string | null {
  if (!raw || raw.includes("\0")) return null;
  const root = path.resolve(cwd);
  if (path.isAbsolute(raw)) return null;
  const resolved = path.resolve(root, raw);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  if (parts.some((p) => p.startsWith("."))) return null;
  // A symlinked parent or file that resolves outside the worktree is an escape.
  const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : root;
  const realNearest = fs.existsSync(nearestExisting(resolved)) ? fs.realpathSync(nearestExisting(resolved)) : null;
  if (realNearest !== null) {
    const relReal = path.relative(realRoot, realNearest);
    if (relReal.startsWith("..") || path.isAbsolute(relReal)) return null;
  }
  return parts.join("/");
}

export function decidePolicy(event: any, contract: PolicyContract): PolicyDecision {
  const tool = String(event?.toolName ?? "");
  const input = (event?.input ?? {}) as Record<string, unknown>;

  if (SHELL.has(tool)) {
    return { allow: false, reason: "mgip-policy: shell tools are disabled in sub-agent sessions" };
  }
  if (!MUTATING.has(tool)) {
    return { allow: true, reason: "read-only tool" };
  }
  const mode = contract.write_mode ?? "none";
  if (mode === "none") {
    return { allow: false, reason: `mgip-policy: role ${contract.role} has no write permission` };
  }
  const raw = typeof input.path === "string" ? input.path : "";
  const rel = relativeTarget(contract.cwd, raw);
  if (rel === null) {
    return { allow: false, reason: `mgip-policy: path escapes or is unsafe: ${raw || "<empty>"}` };
  }
  const base = rel.split("/").pop() ?? "";
  if (PROTECTED_PREFIXES.some((p) => rel === p.slice(0, -1) || rel.startsWith(p)) ||
      PROTECTED_NAMES.includes(base)) {
    return { allow: false, reason: `mgip-policy: protected domain 1 path: ${rel}` };
  }

  if (mode === "exact") {
    const allowed = contract.allowed_paths ?? [];
    if (!allowed.includes(rel)) {
      return { allow: false, reason: `mgip-policy: path outside task contract: ${rel}` };
    }
    return { allow: true, reason: "allowed: exact task path" };
  }

  if (mode === "tests-add-only") {
    if (tool === "edit") {
      return { allow: false, reason: "mgip-policy: domain 2 tests are add-only; edit is refused" };
    }
    const globs = (contract.test_globs ?? []).map(globToRegExp);
    if (!globs.some((re) => re.test(rel))) {
      return { allow: false, reason: `mgip-policy: not a whitelisted test path: ${rel}` };
    }
    if (fs.existsSync(path.resolve(contract.cwd, rel))) {
      return { allow: false, reason: `mgip-policy: existing test is read-only: ${rel}` };
    }
    return { allow: true, reason: "allowed: new whitelisted test" };
  }

  return { allow: false, reason: `mgip-policy: unknown write mode ${String(mode)}` };
}

export function appendAudit(contract: PolicyContract, event: any, decision: PolicyDecision): void {
  if (!contract.audit) return;
  const line = JSON.stringify({
    at: new Date().toISOString(),
    role: contract.role,
    tool: String(event?.toolName ?? ""),
    path: typeof event?.input?.path === "string" ? event.input.path : undefined,
    allow: decision.allow,
    reason: decision.reason,
  });
  try {
    fs.mkdirSync(path.dirname(contract.audit), { recursive: true });
    fs.appendFileSync(contract.audit, line + "\n", "utf8");
  } catch {
    // An unwritable audit path must not silently allow a call: the controller
    // treats a missing audit as a policy failure after the run.
  }
}

function relevant(event: any): boolean {
  const tool = String(event?.toolName ?? "");
  return MUTATING.has(tool) || SHELL.has(tool);
}

export default function mgipPolicy(pi: ExtensionAPI) {
  pi.on("tool_call", async (event: any) => {
    // The file may also be discovered from a project-local .pi/extensions copy,
    // where an interactive owner session would load it without a contract. Only
    // an enabled sub-agent run (launcher sets MGIP_SUBAGENT=1) is enforced; the
    // owner's own session stays inert.
    const enforced = process.env.MGIP_SUBAGENT === "1" || !!process.env.MGIP_POLICY;
    if (!enforced) return undefined;
    const contract = loadContract();
    if (!contract) {
      // Fail closed for mutating calls if the contract is missing, but let
      // read-only tools run so a misconfigured session is diagnosable.
      if (relevant(event)) {
        return { block: true, reason: "mgip-policy: MGIP_POLICY contract missing" };
      }
      return undefined;
    }
    const decision = decidePolicy(event, contract);
    if (relevant(event) || !decision.allow) appendAudit(contract, event, decision);
    if (!decision.allow) return { block: true, reason: decision.reason };
    return undefined;
  });
}
