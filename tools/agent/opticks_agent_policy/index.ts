/**
 * OpticksAgent policy extension. Loaded explicitly into every headless sub-agent
 * (`pi -ne -e tools/agent/opticks_agent_policy/index.ts`) with a per-run contract in
 * OPTICKS_AGENT_POLICY. It is the in-process half of the four-domain boundary:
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
 * launcher sets OPTICKS_AGENT_SUBAGENT or OPTICKS_AGENT_POLICY, so the owner's interactive
 * session is never constrained by it.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export interface PolicyContract {
  role: string;
  cwd: string;
  allowed_paths?: string[];
  test_globs?: string[];
  write_mode?: "none" | "exact" | "tests-add-only";
  audit?: string;
  tier0?: string;
  graphics?: { capture: string; sha256: string };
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
  const file = env.OPTICKS_AGENT_POLICY;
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
    return { allow: false, reason: "opticks-agent-policy: shell tools are disabled in sub-agent sessions" };
  }
  if (tool === "rdc_inspect") {
    const allow = contract.role === "investigator" && contract.write_mode === "none"
      && !!contract.graphics && !contract.tier0;
    return { allow, reason: allow ? "read-only replay" : "opticks-agent-policy: no graphics contract" };
  }
  if (!MUTATING.has(tool)) {
    return { allow: true, reason: "read-only tool" };
  }
  const mode = contract.write_mode ?? "none";
  if (mode === "none") {
    return { allow: false, reason: `opticks-agent-policy: role ${contract.role} has no write permission` };
  }
  const raw = typeof input.path === "string" ? input.path : "";
  const rel = relativeTarget(contract.cwd, raw);
  if (rel === null) {
    return { allow: false, reason: `opticks-agent-policy: path escapes or is unsafe: ${raw || "<empty>"}` };
  }
  const base = rel.split("/").pop() ?? "";
  if (PROTECTED_PREFIXES.some((p) => rel === p.slice(0, -1) || rel.startsWith(p)) ||
      PROTECTED_NAMES.includes(base)) {
    return { allow: false, reason: `opticks-agent-policy: protected domain 1 path: ${rel}` };
  }

  if (mode === "exact") {
    const allowed = contract.allowed_paths ?? [];
    if (!allowed.includes(rel)) {
      return { allow: false, reason: `opticks-agent-policy: path outside task contract: ${rel}` };
    }
    return { allow: true, reason: "allowed: exact task path" };
  }

  if (mode === "tests-add-only") {
    if (tool === "edit") {
      return { allow: false, reason: "opticks-agent-policy: domain 2 tests are add-only; edit is refused" };
    }
    const globs = (contract.test_globs ?? []).map(globToRegExp);
    if (!globs.some((re) => re.test(rel))) {
      return { allow: false, reason: `opticks-agent-policy: not a whitelisted test path: ${rel}` };
    }
    if (fs.existsSync(path.resolve(contract.cwd, rel))) {
      return { allow: false, reason: `opticks-agent-policy: existing test is read-only: ${rel}` };
    }
    return { allow: true, reason: "allowed: new whitelisted test" };
  }

  return { allow: false, reason: `opticks-agent-policy: unknown write mode ${String(mode)}` };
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
  return MUTATING.has(tool) || SHELL.has(tool) || tool === "rdc_inspect";
}

/**
 * Tier 0 is the controller-owned fast loop inside a sub-agent session. The
 * model may name a check but never supplies argv: the controller writes the
 * whitelisted commands into the tier0 file before launch. Shell tools stay
 * disabled, so this is the only way a sub-agent can compile or run a local
 * test, and it still cannot edit anything outside its contract.
 */
export interface Tier0StepResult {
  exit_code: number | null;
  text: string;
}

export function runTier0Step(contract: PolicyContract, name: string,
                              spawn: typeof childProcess.spawnSync = childProcess.spawnSync): Tier0StepResult {
  const file = contract.tier0;
  if (!file) return { exit_code: null, text: "opticks-agent-policy: no tier0 check file in contract" };
  let checks: Record<string, string[][]>;
  try {
    checks = JSON.parse(fs.readFileSync(file, "utf8")).checks ?? {};
  } catch {
    return { exit_code: null, text: "opticks-agent-policy: unreadable tier0 check file" };
  }
  const steps = Object.prototype.hasOwnProperty.call(checks, name) ? checks[name] : null;
  if (!Array.isArray(steps) || steps.length === 0 ||
      steps.some((step) => !Array.isArray(step) || step.length === 0 ||
        step.some((arg) => typeof arg !== "string"))) {
    return { exit_code: null, text: `opticks-agent-policy: unknown tier0 check ${name}` };
  }
  let output = "";
  let code: number | null = 0;
  for (const step of steps) {
    const result = spawn(step[0], step.slice(1), {
      cwd: contract.cwd, encoding: "utf8", timeout: 1800000, maxBuffer: 8 * 1024 * 1024,
      shell: false,
    });
    output += (result.stdout ?? "") + (result.stderr ?? "");
    if (output.length > 12000) output = output.slice(-12000);
    code = result.status;
    if (code !== 0) break;
  }
  return { exit_code: code, text: output };
}

export default function opticksAgentPolicy(pi: ExtensionAPI) {
  pi.on("tool_call", async (event: any) => {
    // The file may also be discovered from a project-local .pi/extensions copy,
    // where an interactive owner session would load it without a contract. Only
    // an enabled sub-agent run (launcher sets OPTICKS_AGENT_SUBAGENT=1) is enforced; the
    // owner's own session stays inert.
    const enforced = process.env.OPTICKS_AGENT_SUBAGENT === "1" || !!process.env.OPTICKS_AGENT_POLICY;
    if (!enforced) return undefined;
    const contract = loadContract();
    if (!contract) {
      // Fail closed for mutating calls if the contract is missing, but let
      // read-only tools run so a misconfigured session is diagnosable.
      if (relevant(event)) {
        return { block: true, reason: "opticks-agent-policy: OPTICKS_AGENT_POLICY contract missing" };
      }
      return undefined;
    }
    const decision = decidePolicy(event, contract);
    if (relevant(event) || !decision.allow) appendAudit(contract, event, decision);
    if (!decision.allow) return { block: true, reason: decision.reason };
    return undefined;
  });

  // Controlled Tier 0 check. Registered as a plain JSON-schema tool so the
  // extension has no dependency beyond Pi itself.
  pi.registerTool({
    name: "run_tier0_check",
    label: "Run Tier 0 check",
    description: "Run one whitelisted Tier 0 build or test check in this worktree. "
      + "The check names come from the controller; arbitrary commands are refused.",
    promptSnippet: "run_tier0_check(name): run a whitelisted fast build/test check",
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "check name from the Tier 0 list" } },
      required: ["name"],
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: any) {
      const contract = loadContract();
      if (!contract) {
        return { content: [{ type: "text", text: "opticks-agent-policy: OPTICKS_AGENT_POLICY contract missing" }],
                 details: { exit_code: null } };
      }
      const name = typeof params?.name === "string" ? params.name : "";
      const result = runTier0Step(contract, name);
      appendAudit(contract, { toolName: "run_tier0_check", input: { name } },
                  { allow: result.exit_code === 0, reason: `tier0 ${name} exit=${result.exit_code}` });
      return { content: [{ type: "text", text: `exit=${result.exit_code}\n${result.text}` }],
               details: { exit_code: result.exit_code, name } };
    },
  } as any);
}
