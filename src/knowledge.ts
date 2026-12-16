import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Structured experience: decisions and engineering failures are persisted as
// Markdown records with explicit applicability conditions.
export interface Lesson {
  id: string;
  kind: "failure" | "decision";
  task: string;
  phase: string;
  appliesTo: { files: string[]; scope: string[] };
  title: string;
  body: string;
  markdown: string;
  proof: string;
}
const list = (items: string[]) =>
  items.length
    ? items.map((x) => "`" + x + "`").join(", ")
    : "（本阶段全部业务代码）";
export function renderLessonMarkdown(input: Omit<Lesson, "markdown">): string {
  return [
    "---",
    "id: " + input.id,
    "kind: " + input.kind,
    "task: " + input.task,
    "phase: " + input.phase,
    "appliesTo:",
    "  files: [" + input.appliesTo.files.join(", ") + "]",
    "  scope: [" + input.appliesTo.scope.join(", ") + "]",
    "proof: " + input.proof,
    "---",
    "",
    "# " + input.title,
    "",
    "## 适用条件",
    "",
    "- 阶段: `" + input.phase + "`",
    "- 任务或模块: " + list(input.appliesTo.files),
    "- 模块目录: " + list(input.appliesTo.scope),
    "- 仅在涉及以上文件/目录且处于相同阶段约束时复用本条记录。",
    "",
    "## 记录",
    "",
    input.body,
    "",
    "## 证据",
    "",
    "- object: `" + input.proof + "`",
    "",
  ].join("\n");
}
export interface DecisionNote {
  id: string;
  task: string;
  phase: string;
  appliesTo: { files: string[]; scope: string[] };
  choice: string;
  design: string;
  reason: string;
  rejected: { id: string; reason: string }[];
  risks: string[];
  revisit: string[];
  proof: string;
}
export function renderDecisionMarkdown(n: DecisionNote): string {
  return [
    "---",
    "id: " + n.id,
    "kind: decision",
    "task: " + n.task,
    "phase: " + n.phase,
    "choice: " + n.choice,
    "proof: " + n.proof,
    "appliesTo:",
    "  files: [" + n.appliesTo.files.join(", ") + "]",
    "  scope: [" + n.appliesTo.scope.join(", ") + "]",
    "---",
    "",
    "# 决策 " + n.id + ": " + n.design,
    "",
    "## 适用条件",
    "",
    "- 阶段: `" + n.phase + "`",
    "- 涉及文件: " + list(n.appliesTo.files),
    "- 模块目录: " + list(n.appliesTo.scope),
    "- 重新出现相同设计分歧且未越过模块边界时参考本决定。",
    "",
    "## 选择与理由",
    "",
    n.reason,
    "",
    "## 落选方案",
    "",
    n.rejected.length
      ? n.rejected.map((r) => "- `" + r.id + "`: " + r.reason).join("\n")
      : "- （无）",
    "",
    "## 风险",
    "",
    n.risks.length ? n.risks.map((r) => "- " + r).join("\n") : "- （无）",
    "",
    "## 复查条件",
    "",
    n.revisit.length ? n.revisit.map((r) => "- " + r).join("\n") : "- （无）",
    "",
    "## 证据",
    "",
    "- object: `" + n.proof + "`",
    "",
  ].join("\n");
}
export function writeKnowledge(
  dir: string,
  kind: "lessons" | "decisions",
  name: string,
  markdown: string,
) {
  const folder = join(dir, "knowledge", kind);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, name + ".md");
  writeFileSync(file, markdown);
  return file;
}
function overlap(a: string, b: string) {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}
export function applicableLessons(
  lessons: Lesson[],
  phase: string,
  taskId: string,
  files: string[],
  scope: string[],
) {
  return lessons
    .filter(
      (l) =>
        l.task === taskId ||
        l.phase === phase ||
        l.appliesTo.files.some(
          (f) =>
            files.some((x) => overlap(f, x)) ||
            scope.some((x) => overlap(f, x)),
        ) ||
        l.appliesTo.scope.some(
          (d) =>
            scope.some((x) => overlap(d, x)) ||
            files.some((x) => overlap(d, x)),
        ),
    )
    .slice(-5)
    .map((l) => ({
      id: l.id,
      kind: l.kind,
      task: l.task,
      phase: l.phase,
      appliesTo: l.appliesTo,
      title: l.title,
      body: l.body.slice(0, 1200),
    }));
}
