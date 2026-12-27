import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git } from "../dist/workspace.js";
import { parsePlan, digest } from "../dist/domain.js";
import { create } from "../dist/controller.js";
import { realpathSync, mkdirSync } from "node:fs";

export const approved = {
  approve: true,
  conforms: true,
  reason:
    "The diff implements the selected behavior and the assertions passed.",
};
const option = (id, design, scores) => ({
  id,
  name: id,
  design,
  scores,
  violations: [],
  tradeoff: id === "A" ? "Small grammar only" : "Adds deployment dependency",
  revert: "Restore previous implementation and rerun acceptance tests",
});
export const fork = {
  kind: "decision",
  question: "How should strict integer input be validated?",
  options: [
    option(
      "A",
      "Validate decimal syntax before converting to a safe integer",
      [5, 5, 4, 4, 5, 5],
    ),
    option("B", "Use a schema library with a custom decimal transform", [
      4,
      3,
      5,
      null,
      3,
      2,
    ]),
  ],
};
export const advice = {
  action: "choose",
  choice: "A",
  reason: "No new dependency and the grammar is small.",
  risks: ["Whitespace policy"],
  revisit: ["Support for decimal fractions"],
  sources: [],
  rejections: [{ id: "B", reason: "Extra dependency for a fixed grammar" }],
};
export function respond({ role, input }) {
  if (role === "judge")
    return input.prior
      ? advice
      : {
          ...advice,
          action: "evidence",
          choice: null,
          sources: ["policy.md"],
          rejections: [],
          reason: "Need the decimal grammar.",
        };
  if (role !== "engineer") return approved;
  if (input.decisionRequired && !input.adopted) return fork;
  const content = {
    parse:
      "export function parse(s) { if (!/^[0-9]+$/.test(s) || !Number.isSafeInteger(Number(s))) throw Error('invalid'); return Number(s) }\n",
    label: "export const label = 'count'\n",
    format:
      "import {parse} from './parse.mjs'\nimport {label} from './label.mjs'\nexport const format = s => label + '=' + parse(s)\n",
  }[input.task.id];
  return {
    kind: "edit",
    choice: input.adopted?.advice.choice ?? null,
    summary: "Implement " + input.task.id,
    changes: [{ path: input.task.files[0], content }],
  };
}
export class Offline {
  calls = [];
  constructor(fn = respond) {
    this.fn = fn;
  }
  async ask(r) {
    this.calls.push(r);
    const out = await this.fn(r);
    // Native engineer sessions edit the isolated worktree directly. The offline
    // double bypasses the Pi extension guard on purpose so tests can exercise
    // the host-side Git diff gate as well.
    if (r.role === "engineer" && r.workspace && out?.kind === "edit") {
      for (const change of out.changes) {
        const target = join(r.workspace, change.path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, change.content);
      }
      return {
        data: {
          kind: "done",
          choice: out.choice ?? null,
          summary: out.summary,
        },
        usage: { simulated: true },
      };
    }
    return { data: out, usage: { simulated: true } };
  }
}
export function fixture(change = () => {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "opticks-demo-"))),
    repo = join(root, "source"),
    dir = join(root, "run");
  mkdirSync(repo);
  git(repo, "init", "-q");
  const write = (name, text) => writeFileSync(join(repo, name), text);
  write(
    "policy.md",
    "ASCII decimal digits only. Disallow partial input and overflow.\n",
  );
  write(
    "parse.test.mjs",
    `import assert from 'node:assert/strict'
import {parse} from './parse.mjs'
assert.equal(parse('42'),42)
for(const bad of ['', '1x','-2',' 1','9007199254740992']) assert.throws(()=>parse(bad))
`,
  );
  write(
    "label.test.mjs",
    `import assert from 'node:assert/strict'
import {label} from './label.mjs'
assert.equal(label,'count')
`,
  );
  write(
    "format.test.mjs",
    `import assert from 'node:assert/strict'
import {format} from './format.mjs'
assert.equal(format('0042'),'count=42')
assert.throws(()=>format('2x'))
`,
  );
  git(repo, "add", ".");
  git(
    repo,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=demo@localhost",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "Baseline",
  );
  const task = (id) => ({
    id,
    title: "Implement " + id,
    files: [id + ".mjs"],
    context: [id + ".test.mjs"],
    checks: [["node", id + ".test.mjs"]],
    commit: "feat: implement " + id + "\n\nAdds the " + id + " module and keeps the tests green.",
  });
  const p = {
    version: 1,
    base: git(repo, "rev-parse", "HEAD"),
    intent: "Format decimal user input",
    design: "Pure ESM functions",
    constraints: ["Do not edit tests"],
    future: ["Allow more field names"],
    limits: { calls: 24, seconds: 900, attempts: 2 },
    models: {
      routine: "deepseek/deepseek-v4-flash",
      engineering: "gemini/gemini-4-neon",
      strategic: "gpt-6.3-astra",
    },
    phases: [
      {
        id: "P1",
        goal: "Validate input and define the label",
        authorized: true,
        tasks: [
          {
            ...task("parse"),
            decision: "required",
            additionalSources: ["policy.md"],
          },
          task("label"),
        ],
        checks: [["node", "--test", "parse.test.mjs", "label.test.mjs"]],
      },
      {
        id: "P2",
        goal: "Compose the public formatter",
        authorized: true,
        tasks: [
          {
            ...task("format"),
            dependsOn: ["parse", "label"],
            context: ["format.test.mjs", "parse.mjs", "label.mjs"],
          },
        ],
        checks: [["node", "--test"]],
      },
    ],
  };
  change(p, root);
  const plan = parsePlan(p);
  writeFileSync(join(root, "plan.json"), JSON.stringify(plan, null, 2));
  return {
    dir,
    repo,
    root,
    plan,
    init: () => create(plan, repo, dir, "offline", digest({ repo, plan })),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
