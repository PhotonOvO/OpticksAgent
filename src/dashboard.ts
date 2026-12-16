import { DatabaseSync } from "node:sqlite";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Read-only LAN progress panel for an OpticksAgent run.
//
// 变体：标准浅色（yellow / neutral / standard / grid / standard / calm）
// 主视觉：真实运行数字板（任务完成度、调用预算、24 格进度条）
// 页面类型：控制台（ef-cmdbar + ef-panel + ef-table）
// 资产：assets/dashboard/endfield.css、Saira.ttf（SIL OFL 1.1，见 Saira-OFL.txt）

const REFRESH_DEFAULT = 2;
const MAX_OBJECT_BYTES = 2 * 1024 * 1024;
const EVENT_LIMIT = 400;
const CHECK_LIMIT = 100;
const OBJECT_CACHE_LIMIT = 256;
const OBJECT_CACHE_MAX_CHARS = 2_000_000;

const dashboardDir = fileURLToPath(
  new URL("../assets/dashboard/", import.meta.url),
);
const EF_CSS_PATH = join(dashboardDir, "endfield.css");
const SAIRA_PATH = join(dashboardDir, "Saira.ttf");

const escMap: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#x27;",
};
const esc = (value: unknown): string =>
  String(value ?? "").replace(/[&<>"']/g, (c) => escMap[c]!);

const dict = (v: unknown): any =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as any) : {};
const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const number = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

function short(value: unknown, limit = 200): string {
  let text = String(value ?? "");
  if (text.length > limit * 4) text = text.slice(0, limit * 4);
  text = text
    .replace(/\r/g, " ")
    .replace(/\n/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");
  return text.length <= limit ? text : text.slice(0, limit - 1) + "…";
}

function trim(value: unknown, limit = 2000): string {
  const text = String(value ?? "");
  return text.length <= limit
    ? text
    : text.slice(0, limit - 80) + "\n… [输出已截断] …\n" + text.slice(-60);
}

const STATUS_LABELS: Record<string, string> = {
  RUNNING: "运行中",
  DONE: "已完成",
  READY: "已就绪",
  PARTIAL_DEFERRED: "部分完成 / 待续",
  WAIT_AUTHORIZATION: "等待授权",
  GATE_FAILED: "阶段门禁失败",
  WAIT_EXTERNAL: "等待外部条件",
  WAIT_DECISION: "等待裁决",
  EXHAUSTED: "尝试次数已用尽",
  FAILED: "工程失败",
  COMPLETE: "全部通过",
  OPEN: "待裁决",
  ADOPTED: "已采纳",
  REVOKED: "已撤销",
  SUPERSEDED: "被取代",
  PASS: "通过",
  FAIL: "未通过",
  AUTHORIZED: "已授权",
  START: "启动",
  CALL: "模型调用",
  REPLY: "模型回复",
  OPTIONS: "候选方案",
  ADOPT: "裁决采纳",
  CHECK: "自动检查",
  FAULT: "运行故障",
  CALL_ERROR: "调用失败",
  LESSON: "经验",
  REPAIR: "返修",
  PREPARED: "已准备",
  INTEGRATED: "已集成",
  GATE: "阶段门禁",
  PHASE_ACCEPTED: "阶段通过",
  REPLAN: "重规划",
  REGRESSION: "回归失败",
  REVOKE: "撤销",
  MANUAL_RETRY: "手动重试",
  EXTEND: "扩展授权",
  UNKNOWN: "状态未知",
  STALE: "决策过期",
  REVERIFIED: "重新验证",
  ALREADY_SATISFIED: "已满足",
  CANDIDATE: "候选提交",
  EVIDENCE: "补充证据",
};

const ROLE_LABELS: Record<string, string> = {
  engineer: "开发",
  reviewer: "审查",
  judge: "裁决",
  phase: "阶段审查",
  planner: "规划",
  qa: "测试",
};

const STATE_VARIANT: Record<string, string> = {
  EXHAUSTED: "is-alert",
  FAILED: "is-alert",
  FAIL: "is-alert",
  GATE_FAILED: "is-alert",
  CALL_ERROR: "is-alert",
  REGRESSION: "is-alert",
  WAIT_DECISION: "is-alert",
  WAIT_AUTHORIZATION: "is-alert",
  PARTIAL_DEFERRED: "is-alert",
  FAULT: "is-alert",
  OPEN: "is-alert",
  REVOKED: "is-alert",
  READY: "is-hidden",
  WAIT_EXTERNAL: "is-hidden",
  PENDING: "is-hidden",
};

function parseAt(value: unknown): Date | undefined {
  if (!value) return undefined;
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function localTime(value: unknown): string {
  const d = parseAt(value);
  if (!d) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function nowString(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function age(seconds: unknown): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds))
    return "更新时间未知";
  const s = Math.max(0, Math.trunc(seconds));
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分钟前`;
}

function hm(seconds: number): string {
  const s = Math.max(0, Math.trunc(seconds));
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
}

function label(
  value: unknown,
  labels: Record<string, string> = STATUS_LABELS,
): string {
  const raw = String(value ?? "");
  return esc(labels[raw] ?? (raw || "暂无记录"));
}

function badge(
  value: unknown,
  labels: Record<string, string> = STATUS_LABELS,
): string {
  const raw = String(value || "UNKNOWN");
  const extra = STATE_VARIANT[raw];
  const cls = "ef-state" + (extra ? " " + extra : "");
  return `<span class='${cls}' title='${esc(raw)}'>${label(raw, labels)}</span>`;
}

function progress(tag: string, ratio: number, readout: string): string {
  const r = Math.max(0, Math.min(1, Number(ratio) || 0));
  return (
    `<div class='ef-progress' role='progressbar' aria-label='${esc(tag)}' ` +
    `aria-valuemin='0' aria-valuemax='100' aria-valuenow='${Math.round(r * 100)}' ` +
    `style='--p:${r.toFixed(4)}'>` +
    `<span class='ef-eyebrow'>${esc(tag)}</span>` +
    `<span class='ef-field'>${esc(readout)}</span><i></i></div>`
  );
}

function cmdText(value: unknown): string {
  if (Array.isArray(value)) {
    return value
      .slice(0, 20)
      .map((part) => short(part, 180))
      .join(" ");
  }
  return short(value, 800);
}

function summarizeObject(kind: string, data: unknown): any {
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  const d = data as any;
  const out: any = {};

  if (kind === "CALL") {
    for (const key of ["role", "model"] as const) {
      if (d[key]) out[key] = short(d[key], 160);
    }
    if (d.n !== undefined && d.n !== null) out.n = d.n;
    const phase = dict(dict(d.input).phase);
    if (phase.id) out.phase = short(phase.id, 80);
  } else if (kind === "REPLY") {
    if (d.role) out.role = short(d.role, 100);
    const inner = dict(d.data);
    for (const key of ["kind", "action", "choice"] as const) {
      if (inner[key]) out[key] = short(inner[key], 120);
    }
    if (Array.isArray(inner.edits)) out.edits = inner.edits.length;
    if (inner.ok !== undefined && inner.ok !== null) out.ok = Boolean(inner.ok);
    if (inner.approve !== undefined && inner.approve !== null)
      out.approve = Boolean(inner.approve);
    for (const key of ["summary", "reason"] as const) {
      if (inner[key]) out[key] = trim(inner[key], 700);
    }
    if (inner.question) out.question = trim(inner.question, 500);
    const usage = dict(d.usage);
    for (const key of ["servedModel", "requestedModel"] as const) {
      if (usage[key]) out[key] = short(usage[key], 120);
    }
    if (usage.routing) {
      out.routing = list(usage.routing)
        .slice(0, 4)
        .map((x: unknown) => short(x, 160));
    }
    const tokens = dict(usage.tokens);
    if (tokens.total !== undefined && tokens.total !== null)
      out.tokens = tokens.total;
    if (Object.keys(tokens).length) {
      out.tok = {
        input: Number(tokens.input || 0),
        output: Number(tokens.output || 0),
        cacheRead: Number(tokens.cacheRead || 0),
        cacheWrite: Number(tokens.cacheWrite || 0),
      };
    } else if (
      usage.input_tokens !== undefined &&
      usage.input_tokens !== null
    ) {
      out.tok = {
        input: Number(usage.input_tokens || 0),
        output: Number(usage.output_tokens || 0),
        cacheRead: Number(usage.cached_input_tokens || 0),
        cacheWrite: Number(usage.cache_write_input_tokens || 0),
        inclusive: true,
      };
    }
    if (d.ref) out.ref = short(d.ref, 128);
    const ctx = dict(usage.contextUsage);
    if (ctx.percent !== undefined && ctx.percent !== null) {
      out.ctxPct = Math.round(Number(ctx.percent) * 10) / 10;
    }
  } else if (kind === "CHECK") {
    if (d.cmd !== undefined && d.cmd !== null) out.cmd = cmdText(d.cmd);
    if (d.ok !== undefined && d.ok !== null) out.ok = Boolean(d.ok);
    if (d.output !== undefined && d.output !== null)
      out.output = trim(d.output, 3000);
    for (const key of ["code", "timedOut", "sha"] as const) {
      if (d[key] !== undefined && d[key] !== null)
        out[key] = short(d[key], 100);
    }
  } else if (kind === "OPTIONS") {
    if (d.id) out.id = short(d.id, 100);
    const ranking = list(d.ranking);
    if (ranking.length) {
      out.ranking = ranking
        .slice(0, 6)
        .map((x: any) => short(dict(x).id ?? x, 80));
    }
  } else if (kind === "ADOPT") {
    if (d.id) out.id = short(d.id, 100);
    const advice = dict(d.advice);
    for (const key of ["choice", "action"] as const) {
      if (advice[key]) out[key] = short(advice[key], 100);
    }
    if (advice.reason) out.reason = short(advice.reason, 500);
  } else if (kind === "FAULT") {
    for (const key of ["fault", "faults"] as const) {
      if (d[key] !== undefined && d[key] !== null)
        out[key] = short(d[key], 160);
    }
    if (d.reason) out.reason = trim(d.reason, 1400);
  } else if (kind === "GATE_FAILED") {
    if (d.reason) out.reason = trim(d.reason, 1400);
  } else if (key_is_failure(kind)) {
    if (d.fault !== undefined && d.fault !== null)
      out.fault = short(d.fault, 120);
    if (d.tries !== undefined && d.tries !== null) out.tries = d.tries;
    if (d.reason) out.reason = trim(d.reason, 1400);
  } else {
    const blocked = new Set([
      "input",
      "output",
      "env",
      "workspace",
      "prompt",
      "response",
      "messages",
      "content",
      "diff",
      "patch",
      "data",
    ]);
    for (const [key, value] of Object.entries(d)) {
      if (blocked.has(key)) continue;
      if (["string", "number", "boolean"].includes(typeof value)) {
        out[key] = typeof value === "string" ? short(value, 240) : value;
      } else if (key === "cmd") {
        out[key] = cmdText(value);
      }
      if (Object.keys(out).length >= 6) break;
    }
  }
  return out;
}

const key_is_failure = (kind: string) =>
  kind === "CALL_ERROR" || kind === "FAILED" || kind === "REGRESSION";

function describe(kind: string, data: any, model?: string | null): string {
  if (!data || typeof data !== "object" || !Object.keys(data).length) return "";
  const parts: string[] = [];
  if (kind === "CALL") {
    for (const key of ["role", "model"] as const) {
      if (data[key]) parts.push(String(data[key]));
    }
    if (data.n !== undefined && data.n !== null) parts.push(`call#${data.n}`);
  } else if (kind === "REPLY") {
    if (data.role) parts.push(String(data.role));
    if (model) parts.push(String(model));
    for (const key of ["kind", "action", "choice"] as const) {
      if (data[key]) parts.push(String(data[key]));
    }
    if (data.edits !== undefined && data.edits !== null)
      parts.push(`${data.edits} edits`);
    if (data.ok !== undefined && data.ok !== null) parts.push(`ok=${data.ok}`);
    if (data.approve !== undefined && data.approve !== null)
      parts.push(`approve=${data.approve}`);
    if (data.summary) parts.push(short(data.summary, 160));
    else if (data.reason) parts.push(short(data.reason, 160));
    if (data.servedModel) parts.push("served=" + String(data.servedModel));
    if (data.requestedModel && data.requestedModel !== data.servedModel)
      parts.push("requested=" + String(data.requestedModel));
    for (const note of list(data.routing))
      parts.push("routing: " + String(note));
  } else if (kind === "CHECK") {
    if (data.cmd) parts.push(String(data.cmd));
    if (data.ok !== undefined && data.ok !== null)
      parts.push(data.ok ? "检查通过" : "检查未通过");
  } else if (kind === "OPTIONS") {
    if (data.id) parts.push(String(data.id));
    if (data.ranking)
      parts.push("ranking=" + list(data.ranking).slice(0, 4).join(","));
  } else if (kind === "ADOPT") {
    if (data.id) parts.push(String(data.id));
    if (data.choice) parts.push("choice=" + String(data.choice));
    if (data.reason) parts.push(short(data.reason, 160));
  } else if (kind === "FAULT") {
    if (data.fault) parts.push("fault=" + String(data.fault));
    if (data.faults !== undefined && data.faults !== null)
      parts.push(`faults=${data.faults}`);
    if (data.reason) parts.push(short(data.reason, 220));
  } else if (kind === "GATE_FAILED") {
    if (data.reason) parts.push(short(data.reason, 240));
  } else if (key_is_failure(kind)) {
    if (data.tries !== undefined && data.tries !== null)
      parts.push(`tries=${data.tries}`);
    if (data.reason) parts.push(short(data.reason, 240));
    if (data.fault) parts.push("fault=" + String(data.fault));
  } else {
    for (const [key, value] of Object.entries(data).slice(0, 4)) {
      parts.push(`${key}=${short(value, 100)}`);
    }
  }
  return parts.join(" │ ");
}

function cleanDecision(value: unknown): any {
  const decision = dict(value);
  const fork = dict(decision.fork);
  const options = list(fork.options)
    .slice(0, 10)
    .map((raw: unknown) => {
      const option = dict(raw);
      const scores = list(option.scores)
        .slice(0, 12)
        .filter((s: unknown) => number(s) !== undefined);
      return {
        id: short(option.id, 120),
        name: trim(option.name, 500),
        design: trim(option.design, 2200),
        tradeoff: trim(option.tradeoff, 1400),
        revert: trim(option.revert, 1000),
        violations: list(option.violations)
          .slice(0, 8)
          .map((x: unknown) => trim(x, 500)),
        scores,
      };
    });
  const advice = dict(decision.advice);
  return {
    id: short(decision.id, 100),
    task: short(decision.task, 100),
    status: short(decision.status, 60),
    question: trim(fork.question, 1800),
    options,
    advice: {
      choice: short(advice.choice || advice.action, 160),
      reason: trim(advice.reason, 1200),
    },
  };
}

const GPT_ASTRA_TIERS: Record<string, [number, number, number, number]> = {
  // standard mode, (input, output, cacheRead, cacheWrite) USD per 1M tokens
  small: [5.2, 26.0, 0.26, 6.5],
  large: [10.4, 39.0, 0.52, 13.0],
};
const NEON_PRICES: [number, number, number, number] = [3.0, 15.0, 0.15, 0.0];
const GPT_SMALL_LIMIT = 272_000;

function modelFamily(model: unknown): "gpt" | "neon" | "free" | "unknown" {
  const name = String(model ?? "").toLowerCase();
  if (name.includes("gpt-6.3-astra")) return "gpt";
  if (name.includes("gemini-4-neon")) return "neon";
  if (name.includes("deepseek")) return "free";
  return "unknown";
}

function replyCost(model: unknown, tok: any): number | null {
  const fam = modelFamily(model);
  if (fam === "free") return 0;
  if (!tok) return null;
  if (fam === "neon") {
    const [inp, out, cr, cw] = NEON_PRICES;
    return (
      (tok.input * inp +
        tok.output * out +
        tok.cacheRead * cr +
        tok.cacheWrite * cw) /
      1_000_000
    );
  }
  if (fam === "gpt") {
    const tier =
      GPT_ASTRA_TIERS[tok.input > GPT_SMALL_LIMIT ? "large" : "small"]!;
    const [inp, out, cr, cw] = tier;
    const fresh = tok.inclusive
      ? Math.max(0, tok.input - tok.cacheRead - tok.cacheWrite)
      : tok.input;
    return (
      (fresh * inp +
        tok.output * out +
        tok.cacheRead * cr +
        tok.cacheWrite * cw) /
      1_000_000
    );
  }
  return null;
}

type ModelUsage = {
  model: string;
  calls: number;
  replies: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  priced: boolean;
  free: boolean;
};

function aggregateUsage(
  state: string,
  rows: any[],
  configured: string[] = [],
): { models: ModelUsage[]; total_cost: number; all_priced: boolean } {
  const byModel = new Map<string, ModelUsage>();
  const bucket = (model: unknown): ModelUsage => {
    const key = String(model || "unknown");
    let slot = byModel.get(key);
    if (!slot) {
      slot = {
        model: key,
        calls: 0,
        replies: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        priced: false,
        free: modelFamily(key) === "free",
      };
      byModel.set(key, slot);
    }
    return slot;
  };

  for (const name of [...configured.filter(Boolean), "unknown"]) bucket(name);

  const callModel = new Map<string, string>();
  for (const row of rows) {
    const obj = row.object;
    const kind = row.kind;
    if (!obj) continue;
    const summary = cachedEventSummary(state, obj, kind);
    if (kind === "CALL") {
      const model = summary.model;
      if (model) {
        callModel.set(String(obj), String(model));
        bucket(model).calls += 1;
      }
      continue;
    }
    if (kind !== "REPLY") continue;
    const tok = dict(summary.tok);
    const model =
      callModel.get(String(summary.ref)) || summary.servedModel || "unknown";
    const slot = bucket(model);
    slot.replies += 1;
    if (!Object.keys(tok).length) continue;
    slot.input += Number(tok.input || 0);
    slot.output += Number(tok.output || 0);
    slot.cacheRead += Number(tok.cacheRead || 0);
    slot.cacheWrite += Number(tok.cacheWrite || 0);
    const cost = replyCost(model, tok);
    if (cost !== null) {
      slot.cost += cost;
      slot.priced = true;
    }
  }

  const unknown = byModel.get("unknown");
  if (
    unknown &&
    !unknown.calls &&
    !unknown.replies &&
    !unknown.input &&
    !unknown.output
  ) {
    byModel.delete("unknown");
  }

  const models = [...byModel.values()].sort((a, b) => {
    const aUsed = a.calls || a.replies || a.input || a.output ? 1 : 0;
    const bUsed = b.calls || b.replies || b.input || b.output ? 1 : 0;
    return (
      bUsed - aUsed ||
      b.cost - a.cost ||
      b.calls - a.calls ||
      b.input + b.output - (a.input + a.output)
    );
  });
  const priced = models.filter((m) => m.priced);
  return {
    models,
    total_cost: priced.reduce((sum, m) => sum + m.cost, 0),
    all_priced: models.every((m) => m.priced || m.free),
  };
}

type Summary = Record<string, any>;
const summaryCache = new Map<string, Summary>();
let summaryCacheChars = 0;

function objectSummary(state: string, sha: unknown): any {
  if (!sha) return {};
  const id = String(sha);
  if (
    id.length > 128 ||
    id.includes("/") ||
    id.includes("\\") ||
    id === "." ||
    id === ".."
  ) {
    return {};
  }
  try {
    const path = join(state, "objects", id);
    if (!statSync(path).isFile() || statSync(path).size > MAX_OBJECT_BYTES)
      return {};
    const document = JSON.parse(readFileSync(path, "utf8"));
    const payload = dict(document).data;
    return payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload
      : {};
  } catch {
    return {};
  }
}

function cachedEventSummary(
  state: string,
  sha: unknown,
  kind: string,
): Summary {
  if (!sha) return {};
  const key = `${String(sha)}:${kind}`;
  const cached = summaryCache.get(key);
  if (cached !== undefined) {
    summaryCache.delete(key);
    summaryCache.set(key, cached);
    return cached;
  }
  const raw = objectSummary(state, sha);
  const summary = summarizeObject(kind, raw);
  const size = JSON.stringify(summary).length;
  summaryCache.set(key, summary);
  summaryCacheChars += size;
  while (
    summaryCache.size > 0 &&
    (summaryCache.size > OBJECT_CACHE_LIMIT ||
      summaryCacheChars > OBJECT_CACHE_MAX_CHARS)
  ) {
    const first = summaryCache.keys().next().value as string;
    const removed = summaryCache.get(first);
    summaryCache.delete(first);
    summaryCacheChars -= JSON.stringify(removed).length;
  }
  return summary;
}

export interface DashboardData {
  dir: string;
  status: string;
  mode: string | null;
  head: string | null;
  base: string | null;
  repo: string | null;
  calls: number;
  deadline: number | null;
  limits: Record<string, any>;
  models: Record<string, string>;
  intent: string;
  constraints: string[];
  phases: any[];
  decisions: any[];
  lessons: any[];
  events: any[];
  checks: any[];
  total_events: number;
  event_counts: Record<string, number>;
  elapsed_seconds: number | null;
  usage: { models: ModelUsage[]; total_cost: number; all_priced: boolean };
  generated_at: string;
  last_age: number | null;
  now: number;
}

export function collect(state: string): DashboardData {
  const dbfile = join(state, "run.sqlite");
  const db = new DatabaseSync(dbfile, { readOnly: true });
  let snap: any = {};
  let evRows: any[] = [];
  let aggregate: any = {};
  let eventCounts: Record<string, number> = {};
  let usageRows: any[] = [];
  try {
    db.exec("PRAGMA query_only = ON");
    const row = db
      .prepare("SELECT value FROM snapshot WHERE id=1")
      .get() as any;
    snap = row ? JSON.parse(String(row.value)) : {};
    if (!snap || typeof snap !== "object" || Array.isArray(snap)) snap = {};
    evRows = db
      .prepare(
        "SELECT seq, at, kind, task, object FROM event ORDER BY seq DESC LIMIT ?",
      )
      .all(EVENT_LIMIT) as any[];
    aggregate = db
      .prepare(
        "SELECT COUNT(*) AS total, MIN(at) AS first_at, MAX(at) AS last_at FROM event",
      )
      .get() as any;
    eventCounts = Object.fromEntries(
      (
        db
          .prepare("SELECT kind, COUNT(*) AS count FROM event GROUP BY kind")
          .all() as any[]
      ).map((r) => [String(r.kind), Number(r.count)]),
    );
    usageRows = db
      .prepare(
        "SELECT seq, kind, object FROM event WHERE kind IN ('CALL','REPLY') ORDER BY seq",
      )
      .all() as any[];
  } finally {
    db.close();
  }

  const events: any[] = [];
  const checks: any[] = [];
  const lessonByProof: Record<string, string> = {};
  for (const raw of list(snap.lessons)) {
    const lesson = dict(raw);
    const proof = lesson.proof;
    if (proof) {
      lessonByProof[String(proof)] =
        `${short(lesson.id, 40)} / ${short(lesson.title, 160)}`;
    }
  }
  for (const row of evRows) {
    const kind = String(row.kind || "UNKNOWN");
    const summary = cachedEventSummary(state, row.object, kind);
    let replyModel: string | null = null;
    if (kind === "REPLY") {
      const ref = summary.ref;
      if (ref)
        replyModel = cachedEventSummary(state, ref, "CALL").model ?? null;
      replyModel = replyModel || summary.servedModel || null;
    }
    let desc = describe(kind, summary, replyModel);
    if (kind === "LESSON" && lessonByProof[String(summary.proof)]) {
      desc = "写入经验 " + lessonByProof[String(summary.proof)];
    }
    const entry: any = {
      seq: row.seq,
      at: row.at,
      kind,
      task: row.task,
      summary: short(desc, 800),
    };
    if (events.length < 20) {
      const detail: any = { ...(summary || {}) };
      if (detail.output) detail.output = short(detail.output, 300);
      if (replyModel && !detail.model) detail.model = replyModel;
      entry.detail = detail;
    }
    events.push(entry);
    if (kind === "CHECK" && checks.length < CHECK_LIMIT) {
      checks.push({
        at: row.at,
        task: row.task,
        cmd: summary.cmd ?? "",
        ok: summary.ok,
        output: summary.output ?? "",
        sha: summary.sha ?? "",
      });
    }
  }

  const plan = dict(snap.plan);
  const progressMap = dict(snap.tasks);
  const phases = list(plan.phases).map((rawPhase: unknown) => {
    const phase = dict(rawPhase);
    const tasks = list(phase.tasks).map((rawTask: unknown) => {
      const task = dict(rawTask);
      const current = dict(progressMap[task.id as string]);
      return {
        id: task.id,
        title: trim(task.title, 800),
        status: current.status ?? "READY",
        tries: current.tries ?? 0,
        decision: current.decision,
        reason: trim(current.reason, 1600),
        commit: current.commit,
        dependsOn: list(task.dependsOn).map((item: unknown) => short(item, 80)),
        required: task.decision,
        checks: list(task.checks).map((item: unknown) =>
          trim(cmdText(item), 500),
        ),
      };
    });
    return {
      id: phase.id,
      goal: trim(phase.goal, 1000),
      authorized: phase.authorized,
      scope: list(phase.scope).map((item: unknown) => short(item, 100)),
      tasks,
    };
  });

  const decisions = list(snap.decisions).slice(0, 100).map(cleanDecision);
  const lessons = list(snap.lessons)
    .slice(0, 200)
    .map((raw: unknown) => {
      const lesson = dict(raw);
      return {
        id: short(lesson.id, 100),
        task: short(lesson.task, 100),
        kind: short(lesson.kind, 100),
        title: trim(lesson.title, 500),
        body: trim(lesson.body, 1200),
      };
    });

  const now = Date.now() / 1000;
  const status = String(snap.status || "UNKNOWN");
  const firstAt = parseAt(aggregate?.first_at);
  const lastT = parseAt(aggregate?.last_at);
  let elapsed: number | null = null;
  if (status === "RUNNING" && firstAt) {
    elapsed = now - firstAt.getTime() / 1000;
  } else if (firstAt && lastT) {
    elapsed = (lastT.getTime() - firstAt.getTime()) / 1000;
  }

  const usage = aggregateUsage(
    state,
    usageRows,
    Object.values(dict(plan.models)).map((v: unknown) => String(v)),
  );

  return {
    dir: String(state),
    status,
    mode: snap.mode ?? null,
    head: snap.head ?? null,
    base: plan.base ?? null,
    repo: snap.repo ?? null,
    calls: Number(snap.calls || 0),
    deadline: snap.deadline ?? null,
    limits: dict(plan.limits),
    models: Object.fromEntries(
      Object.entries(dict(plan.models)).map(([k, v]) => [k, short(v, 160)]),
    ),
    intent: trim(plan.intent, 3000),
    constraints: list(plan.constraints)
      .slice(0, 30)
      .map((x: unknown) => trim(x, 1200)),
    phases,
    decisions,
    lessons,
    events,
    checks,
    total_events: Number(aggregate?.total || 0),
    event_counts: eventCounts,
    elapsed_seconds: elapsed,
    usage,
    generated_at: nowString(),
    last_age: lastT ? now - lastT.getTime() / 1000 : null,
    now,
  };
}

function efCss(): string {
  try {
    return readFileSync(EF_CSS_PATH, "utf8");
  } catch {
    return "";
  }
}

function fontFace(live: boolean): string {
  if (live) {
    return (
      "@font-face{font-family:'Saira';src:url('/assets/saira.ttf') format('truetype');" +
      "font-weight:100 900;font-stretch:50% 125%;font-display:swap}\n"
    );
  }
  let payload = "";
  try {
    payload = readFileSync(SAIRA_PATH).toString("base64");
  } catch {
    return "";
  }
  return (
    "@font-face{font-family:'Saira';src:url(data:font/ttf;base64," +
    payload +
    ") format('truetype');" +
    "font-weight:100 900;font-stretch:50% 125%;font-display:swap}\n"
  );
}

const PAGE_CSS = `
.ef{overflow-wrap:anywhere}
.ef-notice>span{min-width:0}
main{max-width:88rem;margin-inline:auto;padding:clamp(1.25rem,3vw,2.25rem) var(--ef-pad) 4rem}
.ef-cmdbar{position:sticky;top:0;z-index:30;padding-inline:max(var(--ef-pad),calc((100vw - 88rem)/2))}
.ef-head{margin-bottom:1.25rem}
.board{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1.25rem;align-items:start}
.cols{display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);gap:1.25rem;align-items:start}
main>[data-live]+[data-live]{margin-top:1.5rem}
.stack{display:grid;gap:1.25rem}
.cols+.ef-panel{margin-top:1.25rem}
.panel-meta{display:flex;flex-wrap:wrap;gap:0 .9rem;margin:.5rem 0;color:var(--ef-ink-2);font-size:.78rem}
.ef-progress{margin-top:1rem}
.ef-figs{margin-bottom:.2rem}
details>summary{cursor:pointer;color:var(--ef-ink-2);font-size:.8rem;line-height:1.6}
details>summary:hover,details[open]>summary{color:var(--ef-ink)}
.fold{margin-top:.45rem}
.ef-panel>details>summary{width:fit-content}
details p{margin:.4rem 0 0;color:var(--ef-ink-2);font-size:.85rem;line-height:1.7}
code{font-family:var(--ef-font-mono);font-size:.85em}
.ef-table th{white-space:nowrap}
.ef-table td{vertical-align:top}
.ef-table td code.nw,.ef-table td.nw{white-space:nowrap}
.ef-table .out-sum{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;color:var(--ef-ink-2)}
.ef-table tr.phase-row td{background:var(--ef-paper);border-block:1px solid var(--ef-ink);padding-block:.5rem}
.ef-table tbody tr.active{box-shadow:inset 4px 0 0 var(--ef-trace)}
.checks .check{display:block;font-family:var(--ef-font-mono);font-size:.72rem;line-height:1.55;color:var(--ef-ink-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:28rem}
.ef-panel pre{margin:.5rem 0 0;padding:.6rem .75rem;max-height:18rem;overflow:auto;background:var(--ef-paper);border:1px solid var(--ef-rule);font:12px/1.55 var(--ef-font-mono);white-space:pre-wrap;overflow-wrap:anywhere}
.ef-records .name{font-size:var(--ef-t-ui)}
.usage-list{list-style:none;margin:.2rem 0 0;padding:0;border-top:1px solid var(--ef-rule)}
.usage-list>li{padding:.45rem 0;border-bottom:1px solid var(--ef-rule)}
.usage-list>li:last-child{border-bottom:0}
.usage-head{display:flex;justify-content:space-between;align-items:baseline;gap:.5rem;flex-wrap:wrap}
.usage-head code{font-size:.78rem;white-space:normal;overflow-wrap:anywhere}
.usage-head b{font-weight:700;color:var(--ef-ink)}
.usage-tok{margin-top:.15rem;line-height:1.55}
.now-feed{list-style:none;margin:.2rem 0 0;padding:0;border-top:1px solid var(--ef-rule)}
.now-feed>li{border-bottom:1px solid var(--ef-rule);padding:.35rem 0}
.now-feed>li:last-child{border-bottom:0}
.now-row{display:grid;grid-template-columns:4.5rem auto minmax(0,1fr);gap:.1rem .6rem;align-items:baseline;font-size:.78rem}
.now-row>span:nth-child(2){display:flex;align-items:center;gap:.35rem;flex-wrap:wrap}
.now-text{grid-column:1/-1;grid-row:2}
@media (max-width:719px){.now-row{grid-template-columns:4rem minmax(0,1fr)}.now-text{grid-row:2}}
footer{padding:2.5rem var(--ef-pad) 2rem;text-align:center}
@media (max-width:1000px){.board{grid-template-columns:1fr}}
@media (max-width:900px){.cols{grid-template-columns:1fr}}
@media (max-width:900px){
.ef-table-wrap{overflow:visible}
.ef-table,.ef-table tbody,.ef-table tr,.ef-table td{display:block;width:100%}
.ef-table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.ef-table tr{border-bottom:1px solid var(--ef-rule);padding:.6rem 0}
.ef-table tr:last-child{border-bottom:0}
.ef-table td{border:0;padding:.15rem 0}
.ef-table td:empty{display:none}
.ef-table td[data-label]::before{content:attr(data-label) " / ";color:var(--ef-ink-2);font-size:.7rem;font-stretch:var(--ef-wider);letter-spacing:.1em;text-transform:uppercase}
.ef-table tr.phase-row td{border:0;background:transparent;padding:.2rem 0}
.ef-table tbody tr:hover{background:transparent;box-shadow:none}
.ef-table tbody tr.active{box-shadow:inset 3px 0 0 var(--ef-trace);padding-left:.6rem}
.checks .check{max-width:none;white-space:normal}
.ef-table td code{white-space:normal}
.ef-table td.num{text-align:left}
}
@media (max-width:719px){.ef-table td,.ef-table th{padding:.5rem 0}}
`;

const THEME_SCRIPT = `
<script>
(() => {
  const html = document.documentElement;
  const buttons = [...document.querySelectorAll('[data-theme-toggle]')];
  const isDark = () => html.dataset.theme === 'dark';
  const sync = () => buttons.forEach(b => {
    b.setAttribute('aria-pressed', String(isDark()));
    b.title = isDark() ? '切换到浅色' : '切换到深色';
  });
  const flip = () => {
    html.dataset.theme = isDark() ? 'light' : 'dark';
    try { localStorage.setItem('theme', html.dataset.theme); } catch (e) {}
    sync();
  };
  buttons.forEach(b => b.addEventListener('click', flip));
  sync();
})();
</script>
`;

const LIVE_SCRIPT = `
<script>
(() => {
  const links = [...document.querySelectorAll('nav a')];
  const poll = document.querySelector('#poll');
  const stamp = document.querySelector('#stamp');
  if (!poll || !stamp) return;

  function markSection() {
    const current = links.filter(a => {
      const target = document.querySelector(a.hash);
      return target && target.getBoundingClientRect().top <= 105;
    }).pop() || links[0];
    links.forEach(a => {
      if (a === current) a.setAttribute('aria-current', 'location');
      else a.removeAttribute('aria-current');
    });
  }
  window.addEventListener('scroll', markSection, {passive:true});
  markSection();

  const delay = Math.max(500, Number(poll.dataset.delay) * 1000);
  let paused = false;
  let running = false;
  let timer = null;
  poll.hidden = false;

  function showStamp(connected) {
    stamp.classList.toggle('warn', !connected);
    const time = stamp.dataset.time || '';
    if (!connected) {
      stamp.textContent = (paused ? '已暂停 / 连接中断' : '连接中断，正在重试') + ' / 上次更新 ' + time;
    } else if (paused) {
      stamp.textContent = '已暂停刷新 / ' + time;
    } else {
      stamp.textContent = '每 ' + Number(poll.dataset.delay) + ' 秒更新 / ' + time;
    }
  }

  poll.onclick = () => {
    paused = !paused;
    document.body.classList.toggle('paused', paused);
    poll.textContent = paused ? '继续刷新' : '暂停刷新';
    poll.setAttribute('aria-pressed', String(paused));
    showStamp(!stamp.classList.contains('warn'));
    if (!paused && !document.hidden) update();
  };

  function preserveDetails(oldBlock, newBlock) {
    const oldDetails = [...oldBlock.querySelectorAll('details')];
    const newDetails = [...newBlock.querySelectorAll('details')];
    oldDetails.forEach((item, i) => {
      if (newDetails[i]) newDetails[i].open = item.open;
    });
  }

  function swapBlock(oldBlock, newBlock) {
    if (oldBlock.outerHTML === newBlock.outerHTML) return;
    const left = oldBlock.scrollLeft;
    const top = oldBlock.scrollTop;
    preserveDetails(oldBlock, newBlock);
    oldBlock.replaceWith(newBlock);
    newBlock.scrollLeft = left;
    newBlock.scrollTop = top;
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(update, delay);
  }

  async function update() {
    clearTimeout(timer);
    if (running) return;
    const selection = window.getSelection();
    if (paused || document.hidden || (selection && !selection.isCollapsed)) {
      schedule();
      return;
    }
    running = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.max(10000, delay * 3));
    try {
      const response = await fetch(location.href, {
        cache:'no-store',
        signal:controller.signal,
        headers:{'X-Opticks-Panel':'live'}
      });
      if (!response.ok) throw Error('HTTP ' + response.status);
      const text = await response.text();
      const next = new DOMParser().parseFromString(text, 'text/html');
      const currentSelection = window.getSelection();
      if (paused || document.hidden || (currentSelection && !currentSelection.isCollapsed)) return;

      const oldBlocks = [...document.querySelectorAll('[data-live]')];
      const newBlocks = [...next.querySelectorAll('[data-live]')];
      if (oldBlocks.length !== newBlocks.length) throw Error('panel layout changed');
      oldBlocks.forEach((block, i) => {
        if (paused || document.hidden) return;
        swapBlock(block, newBlocks[i]);
      });
      const nextStamp = next.querySelector('#stamp');
      if (nextStamp) stamp.dataset.time = nextStamp.dataset.time;
      document.title = next.title;
      showStamp(true);
      markSection();
    } catch (error) {
      showStamp(false);
    } finally {
      clearTimeout(timeout);
      running = false;
      schedule();
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !paused) update();
  });
  schedule();
})();
</script>
`;

function latestTaskEvent(
  events: any[],
  taskId: string,
  kinds?: string[],
): any | undefined {
  for (const event of events) {
    if (event.task !== taskId) continue;
    if (kinds && !kinds.includes(event.kind)) continue;
    return event;
  }
  return undefined;
}

function taskFault(task: any, events: any[]): any | undefined {
  const event = latestTaskEvent(events, task.id, [
    "FAULT",
    "FAILED",
    "CALL_ERROR",
    "REGRESSION",
  ]);
  const reason = String(task.reason || "");
  if (event && event.kind === "FAULT") return event;
  if (reason.startsWith("运行故障")) {
    return event || { kind: "FAULT", summary: short(reason, 240) };
  }
  return undefined;
}

function num(value: unknown): string {
  const n = Number(value);
  if (value === null || value === undefined || !Number.isFinite(n)) return "—";
  return Math.trunc(n).toLocaleString("en-US");
}

function usd(value: unknown): string {
  if (value === null || value === undefined) return "—";
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  if (n <= 0) return "$0";
  if (n < 0.01) return "$" + n.toFixed(4);
  return "$" + n.toFixed(2);
}

function roleText(role: unknown): string {
  if (!role) return "";
  const raw = String(role);
  const lbl = ROLE_LABELS[raw];
  return lbl && lbl !== raw ? `${lbl} (${raw})` : raw;
}

function detailRows(
  ev: any,
  titles: Record<string, string>,
  callLimit: unknown,
): [string, string][] {
  const kind = ev.kind;
  const d = ev.detail || {};
  const rows: [string, string][] = [];
  const taskId = ev.task;
  if (taskId) {
    const title = titles[taskId];
    if (title) {
      const shortTitle = short(title, 160);
      if (shortTitle.startsWith(String(taskId)))
        rows.push(["任务", shortTitle]);
      else rows.push(["任务", `${taskId} ${shortTitle}`]);
    } else {
      rows.push(["任务", String(taskId)]);
    }
  }
  if (kind === "CALL") {
    if (d.role) rows.push(["角色", roleText(d.role)]);
    if (d.model) rows.push(["模型", String(d.model)]);
    if (d.n !== undefined && d.n !== null) {
      rows.push([
        "调用序号",
        `#${d.n} / ${callLimit !== undefined && callLimit !== null ? callLimit : "—"}`,
      ]);
    }
    if (d.phase) rows.push(["阶段", String(d.phase)]);
  } else if (kind === "REPLY") {
    if (d.role) rows.push(["角色", roleText(d.role)]);
    if (d.model) rows.push(["模型", String(d.model)]);
    const action = d.kind || d.action;
    if (action) rows.push(["结果", String(action)]);
    if (d.choice) rows.push(["选择", String(d.choice)]);
    if (d.approve !== undefined && d.approve !== null) {
      rows.push(["是否通过", d.approve ? "通过" : "未通过"]);
    }
    if (d.question) rows.push(["提问", short(d.question, 200)]);
    if (d.tokens !== undefined && d.tokens !== null) {
      rows.push(["用量", `${Number(d.tokens).toLocaleString("en-US")} tokens`]);
    }
    if (d.ctxPct !== undefined && d.ctxPct !== null) {
      rows.push(["上下文占用", `${Number(d.ctxPct).toFixed(1)}%`]);
    }
  } else if (kind === "CHECK") {
    if (d.cmd) rows.push(["命令", String(d.cmd)]);
    if (d.ok !== undefined && d.ok !== null) {
      rows.push(["结果", d.ok ? "通过" : "未通过"]);
    }
  } else if (
    kind === "FAULT" ||
    kind === "CALL_ERROR" ||
    kind === "FAILED" ||
    kind === "REGRESSION"
  ) {
    if (d.fault) rows.push(["故障类型", String(d.fault)]);
    if (d.tries !== undefined && d.tries !== null) {
      rows.push(["尝试次数", String(d.tries)]);
    }
  } else if (kind === "OPTIONS") {
    if (d.id) rows.push(["决策", String(d.id)]);
    if (d.ranking) {
      rows.push(["排序", list(d.ranking).slice(0, 4).join(", ")]);
    }
  } else if (kind === "ADOPT") {
    if (d.id) rows.push(["决策", String(d.id)]);
    if (d.choice) rows.push(["采纳", String(d.choice)]);
  }
  return rows;
}

function detailText(ev: any): string {
  const d = ev.detail || {};
  const kind = ev.kind;
  if (kind === "REPLY") {
    for (const key of ["summary", "reason", "question"]) {
      if (d[key]) return short(d[key], 520);
    }
  }
  if (
    (kind === "FAULT" ||
      kind === "CALL_ERROR" ||
      kind === "FAILED" ||
      kind === "REGRESSION") &&
    d.reason
  ) {
    return short(d.reason, 400);
  }
  if (kind === "ADOPT" && d.reason) return short(d.reason, 300);
  if (kind === "CHECK" && d.output) return short(d.output, 220);
  return "";
}

function nextStep(data: DashboardData, tasks: any[]): string {
  const status = data.status;
  const events = data.events;
  const byId: Record<string, any> = {};
  for (const task of tasks) byId[task.id] = task;
  const exhausted = tasks.filter((task) => task.status === "EXHAUSTED");
  const decisions = tasks.filter((task) => task.status === "WAIT_DECISION");
  const running = tasks.filter((task) => task.status === "RUNNING");

  if (status === "COMPLETE") {
    return "全部任务与阶段门禁均已通过，可以审阅最终提交并收尾。";
  }
  if (status === "GATE_FAILED") {
    const stop = events.find(
      (item) => item.kind === "GATE_FAILED" || item.kind === "REGRESSION",
    );
    if (stop) {
      const detail = dict(stop.detail);
      if (stop.kind === "GATE_FAILED" && detail.reason) {
        return `阶段门禁停止：${short(detail.reason, 220)}；处理后重新运行检查。`;
      }
      const failures = list(detail.failures);
      if (stop.kind === "REGRESSION" && failures.length) {
        return `先处理最近失败的阶段门禁：${short(dict(failures[0]).cmd ?? "", 180)}；修复后重新运行检查。`;
      }
    }
    const failed = data.checks.find((item) => item.ok === false);
    if (failed) {
      return `先处理最近失败的阶段门禁：${short(failed.cmd, 180)}；修复后重新运行检查。`;
    }
    return "先查看阶段门禁失败原因，修复后重新运行检查。";
  }
  if (status === "WAIT_AUTHORIZATION") {
    const phase = data.phases.find((p) => !p.authorized);
    return `授权阶段 ${phase ? phase.id : "下一阶段"} 后继续执行。`;
  }
  for (const task of exhausted) {
    const fault = taskFault(task, events);
    if (fault) {
      return `先处理 ${task.id} 的运行故障，再手动重试；该故障可自动重试，不写入经验库。`;
    }
    return `${task.id} 已用尽工程尝试，需要人工查看原因并决定是否扩展或重试。`;
  }
  if (decisions.length) {
    const task = decisions[0];
    return `裁决 ${task.id} 的设计分歧${
      task.decision ? `（${task.decision}）` : ""
    }。`;
  }
  if (running.length) {
    return `等待 ${running[0].id} 完成当前调用、检查与审查，无需人工干预。`;
  }
  for (const task of tasks) {
    if (task.status !== "READY") continue;
    const dependencies = task.dependsOn || [];
    if (dependencies.every((dep: string) => byId[dep]?.status === "DONE")) {
      return `下一项可执行任务：${task.id}。`;
    }
  }
  if (status === "PARTIAL_DEFERRED") {
    return "当前无立即可执行任务；检查依赖、外部条件或最近停止原因后续跑。";
  }
  return "查看最近动态与任务状态，确认控制器是否仍在运行。";
}

export function render(
  data: DashboardData,
  live = false,
  interval = REFRESH_DEFAULT,
): string {
  const tasks = data.phases.flatMap((phase) => phase.tasks);
  const total = tasks.length;
  const done = tasks.filter((task) => task.status === "DONE").length;
  const exhausted = tasks.filter((task) => task.status === "EXHAUSTED").length;
  const todo = total - done;
  const percent = total ? Math.round((100 * done) / total) : 0;
  const counts: Record<string, number> = {};
  for (const task of tasks) {
    counts[task.status] = (counts[task.status] || 0) + 1;
  }
  const countLine = Object.keys(counts)
    .sort()
    .map((key) => `${label(key)} ×${counts[key]}`)
    .join(" │ ");

  const limits = data.limits;
  const calls = typeof data.calls === "number" ? data.calls : 0;
  const callLimit = limits?.calls;
  const callPercent =
    typeof callLimit === "number" && callLimit > 0
      ? Math.round((100 * calls) / callLimit)
      : 0;
  const elapsed = data.elapsed_seconds;
  const deadline = data.deadline;
  let remaining: number | null = null;
  if (typeof deadline === "number") {
    const deadlineSeconds =
      deadline < 100000000000 ? deadline : deadline / 1000;
    remaining = Math.max(0, deadlineSeconds - data.now);
  }

  const runStatus = data.status || "UNKNOWN";
  const events = data.events;
  const latest = events.length ? events[0] : null;
  const runningTasks = tasks.filter((task) => task.status === "RUNNING");
  let activeTask: string | null = runningTasks.length
    ? runningTasks[0].id
    : null;
  if (
    !activeTask &&
    runStatus === "RUNNING" &&
    latest?.task &&
    data.last_age !== null &&
    data.last_age !== undefined &&
    data.last_age < 600
  ) {
    activeTask = latest.task;
  }

  const eventCounts = data.event_counts || {};
  const faultCount = Number(eventCounts.FAULT || 0);
  const engineeringFailures = ["FAILED", "CALL_ERROR", "REGRESSION"].reduce(
    (sum, kind) => sum + Number(eventCounts[kind] || 0),
    0,
  );
  const latestFault = events.find((e) => e.kind === "FAULT");
  const latestFailure = events.find((e) =>
    ["FAILED", "CALL_ERROR", "REGRESSION"].includes(e.kind),
  );
  void latestFault;
  void latestFailure;

  let focus: string;
  if (runningTasks.length) {
    focus = runningTasks
      .map((task) => `${task.id}：${short(task.title, 110)}`)
      .join(" / ");
  } else if (activeTask) {
    focus = `最近活动集中在 ${activeTask}。`;
  } else if (latest) {
    focus = `最近事件：${label(latest.kind)}。`;
  } else {
    focus = "尚无运行事件。";
  }

  const next = nextStep(data, tasks);
  const refresh = live
    ? `<noscript><meta http-equiv="refresh" content="${interval}"></noscript>`
    : "";
  const mode = live ? `每 ${formatG(interval)} 秒更新` : "离线快照";
  const stampText = `${mode} / ${data.generated_at}`;
  const control = live
    ? `<button id='poll' class='ef-btn small' data-delay='${Number(interval)}' hidden aria-pressed='false'>暂停刷新</button>`
    : "";
  const head = String(data.head || "");
  const base = String(data.base || "");
  const limitParts: string[] = [];
  const limitNames: [string, string][] = [
    ["calls", "调用"],
    ["seconds", "时间"],
    ["attempts", "尝试"],
    ["repairs", "返修"],
    ["runtimeRetries", "运行重试"],
    ["replans", "重规划"],
    ["sessionTurns", "会话轮数"],
    ["callSeconds", "单调用秒"],
  ];
  for (const [key, name] of limitNames) {
    if (limits?.[key] !== undefined && limits[key] !== null) {
      limitParts.push(`${name} ${limits[key]}`);
    }
  }
  const models = Object.entries(data.models || {})
    .map(([key, value]) => `${key}=${value}`)
    .join(" │ ");
  const activityAge = age(data.last_age);

  const parts: string[] = [];
  parts.push(
    "<!DOCTYPE html><html lang='zh-CN' data-theme='light' data-ef-accent='yellow' " +
      "data-ef-paper='neutral' data-ef-cut='standard' data-ef-ground='grid' " +
      "data-ef-motion='calm'><head><meta charset='utf-8'>",
  );
  parts.push(refresh);
  parts.push(
    "<meta name='viewport' content='width=device-width,initial-scale=1'>" +
      `<title>OpticksAgent V3 / ${esc(runStatus)}</title>` +
      "<script>try{var t=localStorage.getItem('theme');" +
      "if(t==='light'||t==='dark')document.documentElement.dataset.theme=t}catch(e){}</script>" +
      "<meta name='theme-color' content='#F4F4F2' media='(prefers-color-scheme: light)'>" +
      "<meta name='theme-color' content='#191919' media='(prefers-color-scheme: dark)'>" +
      "<style>" +
      fontFace(live) +
      efCss() +
      PAGE_CSS +
      "</style></head><body class='ef ef-contours'>" +
      "<div class='ef-tri' aria-hidden='true'><i></i><i></i><i></i></div>" +
      "<header class='ef-cmdbar'><a class='brand' href='#metrics'>" +
      "<span class='seal' aria-hidden='true'>O</span>OPTICKS AGENT</a>" +
      "<nav aria-label='分区'>" +
      "<a href='#now' aria-current='page'>现在<small>Now</small></a>" +
      "<a href='#goals'>任务<small>Tasks</small></a>" +
      "<a href='#decisions'>决策<small>Decisions</small></a>" +
      "<a href='#gates'>检查<small>Checks</small></a>" +
      "<a href='#events'>时间线<small>Timeline</small></a>" +
      "<a href='#lessons'>经验<small>Lessons</small></a></nav>" +
      `<div class='util'><span id='stamp' data-time='${esc(data.generated_at)}'>${esc(stampText)}</span>${control}` +
      "<button id='theme-toggle' class='ef-btn small' type='button' data-theme-toggle " +
      "aria-pressed='false'>深浅</button></div></header>",
  );
  parts.push("<main>");

  // ---- metrics -------------------------------------------------------
  parts.push("<div id='metrics' data-live='metrics'>");
  parts.push(
    "<header class='ef-head'><h1>任务执行 <small>OpticksAgent V3</small></h1>" +
      `<p>状态 ${badge(runStatus)} <span class='ef-field'>head ${esc(head.slice(0, 12) || "—")} │ base ${esc(base.slice(0, 12) || "—")} │ ${esc(mode)}</span></p></header>`,
  );
  parts.push("<div class='board'>");
  parts.push(
    "<section class='ef-panel'><h2><span class='ef-pair'>" +
      "<span class='ef-eyebrow'>Tasks</span><span>任务</span></span>" +
      `<small>${done} / ${total} 完成</small></h2>` +
      "<div class='ef-figs'>" +
      `<div><b>${done}</b><span>已完成</span></div>` +
      `<div><b>${todo}</b><span>待做</span></div>` +
      `<div${exhausted ? " class='is-alert'" : ""}><b>${exhausted}</b><span>尝试用尽</span></div></div>` +
      progress("Done", total ? done / total : 0, `${pad3(percent)}%`) +
      `<p class='panel-note'>${esc(countLine)}</p></section>`,
  );

  const callProgress =
    typeof callLimit === "number" && callLimit > 0
      ? progress("Calls", calls / callLimit, `${pad3(callPercent)}%`)
      : "";
  const usage = data.usage || ({} as any);
  const usageModels: any[] = usage.models || [];
  let usageHtml = "";
  if (usageModels.length) {
    const rows: string[] = [];
    for (const row of usageModels) {
      const rowCalls = row.calls || 0;
      const hasTok = Boolean(
        row.input || row.output || row.cacheRead || row.cacheWrite,
      );
      let costText: string;
      if (!rowCalls && !hasTok) costText = "未调用";
      else if (row.free) costText = "免费";
      else if (row.priced) costText = usd(row.cost);
      else costText = "—";
      rows.push(
        `<li><div class='usage-head'><code>${esc(row.model || "unknown")}</code>` +
          `<b class='ef-field'>${esc(costText)}</b></div>` +
          `<div class='ef-field usage-tok'>${esc(num(rowCalls))} 次 │ 输入 ${esc(num(row.input))} │ 输出 ${esc(num(row.output))} │ ` +
          `缓存读 ${esc(num(row.cacheRead))} │ 缓存写 ${esc(num(row.cacheWrite))}</div></li>`,
      );
    }
    let note = "";
    if (usageModels.some((row) => modelFamily(row.model) === "gpt")) {
      note =
        "<p class='panel-note'>gpt-6.3-astra 为订阅模型，费用按 API 标准价估算</p>";
    }
    usageHtml =
      "<p class='panel-meta'>模型用量与费用</p>" +
      `<ul class='usage-list'>${rows.join("")}</ul>${note}`;
  }
  const totalCostText = usageModels.length ? usd(usage.total_cost) : "—";
  parts.push(
    "<section class='ef-panel'><h2><span class='ef-pair'>" +
      "<span class='ef-eyebrow'>Budget</span><span>调用与时间</span></span></h2>" +
      "<ul class='ef-ledger'>" +
      `<li><span>模型调用</span><span class='ef-field'>${esc(String(calls))} / ${esc(callLimit !== undefined && callLimit !== null ? String(callLimit) : "—")}</span></li>` +
      `<li><span>已用时间</span><span class='ef-field'>${esc(elapsed !== null && elapsed !== undefined ? hm(elapsed) : "—")}</span></li>` +
      `<li><span>剩余时间</span><span class='ef-field'>${esc(remaining !== null ? hm(remaining) : "—")}</span></li>` +
      `<li><span>估算费用</span><span class='ef-field'>${esc(totalCostText)}</span></li>` +
      `</ul>${callProgress}${usageHtml}</section>`,
  );
  parts.push(
    "<section class='ef-panel'><h2><span class='ef-pair'>" +
      "<span class='ef-eyebrow'>Signals</span><span>信号</span></span></h2>" +
      "<ul class='ef-ledger'>" +
      `<li><span>运行故障 FAULT</span><span class='ef-field${faultCount ? " warn" : ""}'>${faultCount}</span></li>` +
      `<li><span>工程失败</span><span class='ef-field${engineeringFailures ? " warn" : ""}'>${engineeringFailures}</span></li>` +
      `<li><span>设计决策</span><span class='ef-field'>${data.decisions.length} 项</span></li>` +
      `<li><span>经验</span><span class='ef-field'>${data.lessons.length} 条</span></li>` +
      "</ul></section>",
  );
  parts.push("</div>");
  parts.push(
    "<div class='ef-panel'><details class='fold'><summary>运行配置与版本</summary>" +
      "<ul class='ef-ledger'>" +
      `<li><span>当前版本 head</span><span class='ef-field'>${esc(head.slice(0, 12) || "—")}</span></li>` +
      `<li><span>起始版本 base</span><span class='ef-field'>${esc(base.slice(0, 12) || "—")}</span></li>` +
      `<li><span>仓库</span><span class='ef-field'>${esc(data.repo || "")}</span></li>` +
      `<li><span>状态目录</span><span class='ef-field'>${esc(data.dir || "")}</span></li>` +
      `<li><span>计划上限</span><span class='ef-field'>${esc(limitParts.join(" │ "))}</span></li>` +
      `<li><span>模型</span><span class='ef-field'>${esc(models)}</span></li>` +
      "</ul></details></div></div>",
  );

  // ---- now -----------------------------------------------------------
  const titles: Record<string, string> = {};
  for (const task of tasks) titles[task.id] = task.title;
  parts.push("<section id='now' data-live='now'><div class='cols'>");
  parts.push(
    "<section class='ef-panel'><h2><span class='ef-pair'>" +
      "<span class='ef-eyebrow'>Now</span><span>最近动态</span></span>" +
      `<small>${esc(activityAge)}</small></h2>`,
  );
  if (latest) {
    const latestTime = localTime(latest.at);
    const taskText = latest.task ? `<code>${esc(latest.task)}</code>` : "";
    parts.push(
      `<p class='panel-meta'><span>${esc(activityAge)}</span><span>${esc(latestTime)}</span><span>seq ${esc(String(latest.seq))}</span></p>` +
        `<p>${badge(latest.kind)} ${taskText}</p>`,
    );
    const rows = detailRows(latest, titles, callLimit);
    if (rows.length) {
      parts.push(
        `<ul class='ef-ledger'>${rows
          .map(
            ([name, value]) =>
              `<li><span>${esc(name)}</span><span class='ef-field'>${esc(value)}</span></li>`,
          )
          .join("")}</ul>`,
      );
    }
    const longText = detailText(latest);
    if (longText) parts.push(`<p class='ef-read'>${esc(longText)}</p>`);
    parts.push(`<p class='panel-meta'>当前焦点：${esc(focus)}</p>`);

    const feed = events.slice(1, 7);
    if (feed.length) {
      const items = feed.map((ev: any) => {
        const evTime = localTime(ev.at);
        const evTask = ev.task ? `<code>${esc(ev.task)}</code>` : "";
        return (
          "<li><div class='now-row'>" +
          `<span class='ef-field'>${esc(evTime ? evTime.slice(11) : "")}</span>` +
          `<span>${badge(ev.kind)} ${evTask}</span>` +
          `<span class='ef-field now-text'>${esc(short(ev.summary, 200))}</span>` +
          "</div></li>"
        );
      });
      parts.push(
        `<p class='panel-meta'>此前 ${feed.length} 条</p>` +
          `<ol class='now-feed'>${items.join("")}</ol>`,
      );
    }
  } else {
    parts.push(
      "<p class='ef-empty'>还没有运行记录。控制器写入第一条事件后，最近动态、" +
        "当前焦点和下一步会出现在这里。</p>",
    );
  }
  parts.push("</section>");
  parts.push(
    "<section class='ef-panel'><h2><span class='ef-pair'>" +
      "<span class='ef-eyebrow'>Next</span><span>下一步怎么办</span></span></h2>" +
      `<p class='ef-notice' data-flag='下一步'>${esc(next)}</p>` +
      "<ul class='ef-ledger'>" +
      `<li><span>运行状态</span><span>${badge(runStatus)}</span></li>` +
      `<li><span>最后更新</span><span class='ef-field'>${esc(activityAge)}</span></li>` +
      `<li><span>模型调用</span><span class='ef-field'>${esc(String(calls))} / ${esc(callLimit !== undefined && callLimit !== null ? String(callLimit) : "—")}</span></li>` +
      "</ul></section></div>",
  );
  if (data.intent) {
    let constraints = "";
    if (data.constraints.length) {
      constraints =
        `<details class='fold'><summary>硬性约束 ${data.constraints.length} 条</summary><ul>` +
        data.constraints.map((item) => `<li>${esc(item)}</li>`).join("") +
        "</ul></details>";
    }
    parts.push(
      "<section class='ef-panel'><h2><span class='ef-pair'>" +
        "<span class='ef-eyebrow'>Plan</span><span>计划意图</span></span></h2>" +
        `<p class='ef-read'>${esc(data.intent)}</p>${constraints}</section>`,
    );
  }
  parts.push("</section>");

  // ---- goals ---------------------------------------------------------
  parts.push(
    "<section id='goals' data-live='goals'><div class='ef-panel'>" +
      "<h2><span class='ef-pair'><span class='ef-eyebrow'>Tasks</span>" +
      `<span>任务进度</span></span><small>${done} / ${total} 完成</small></h2>` +
      "<div class='ef-table-wrap'><table class='ef-table'><thead><tr>" +
      "<th>编号</th><th>状态</th><th>任务内容</th><th>任务级检查</th>" +
      "<th>依赖与决策</th><th>停止原因 / 说明</th></tr></thead><tbody>",
  );
  const taskRows: string[] = [];
  for (const phase of data.phases) {
    const phaseDone = phase.tasks.filter(
      (task: any) => task.status === "DONE",
    ).length;
    taskRows.push(
      "<tr class='phase-row'><td colspan='6'>" +
        `<code>${esc(phase.id)}</code> ` +
        `<span class='ef-field'>${phaseDone} / ${phase.tasks.length} 完成</span> ` +
        `<span class='ef-field'>授权 ${phase.authorized ? "是" : "否"}</span><br>` +
        `<span class='ef-field'>${esc(phase.goal)}</span></td></tr>`,
    );
    for (const task of phase.tasks) {
      const checks =
        task.checks
          .map((item: any) => `<code class='check'>${esc(item)}</code>`)
          .join("") || "<span class='ef-field'>—</span>";
      const meta: string[] = [];
      if (task.tries) meta.push(`尝试 ${task.tries}`);
      if (task.decision) meta.push(`决策 ${task.decision}`);
      meta.push(`依赖 ${task.dependsOn.join(", ") || "无"}`);
      const fault = taskFault(task, events);
      let statusHtml = badge(task.status);
      if (fault && task.status === "EXHAUSTED") {
        statusHtml += " " + badge("FAULT");
      }
      const recent = task.id === activeTask ? "active" : "";
      const requirement = task.required === "required" ? "required" : "auto";
      const commit = task.commit
        ? ` │ 提交 <code>${esc(String(task.commit).slice(0, 10))}</code>`
        : "";
      const metas =
        `<span class='ef-field'>${esc(meta.join(" │ "))}</span><br>` +
        `<span class='ef-field'>决策要求 ${esc(requirement)}${commit}</span>`;
      taskRows.push(
        `<tr class='${recent}'><td data-label='编号'><code class='nw'>${esc(task.id)}</code></td>` +
          `<td data-label='状态'>${statusHtml}</td>` +
          `<td data-label='任务内容' title='${esc(task.title)}'>${esc(short(task.title, 320))}</td>` +
          `<td data-label='任务级检查' class='checks'>${checks}</td>` +
          `<td data-label='依赖与决策'>${metas}</td>` +
          `<td data-label='停止原因 / 说明'>${esc(short(task.reason, 500))}</td></tr>`,
      );
    }
  }
  if (!taskRows.length) {
    taskRows.push("<tr><td colspan='6' class='ef-empty'>暂无任务。</td></tr>");
  }
  parts.push(taskRows.join("") + "</tbody></table></div></div></section>");

  // ---- decisions -----------------------------------------------------
  parts.push("<section id='decisions' data-live='decisions' class='stack'>");
  if (!data.decisions.length) {
    parts.push(
      "<div class='ef-panel'><h2><span class='ef-pair'>" +
        "<span class='ef-eyebrow'>Decisions</span><span>设计决策</span></span></h2>" +
        "<p class='ef-empty'>还没有设计决策。Engineer 提出设计分叉时，" +
        "候选方案、评分和裁决会记录在这里。</p></div>",
    );
  }
  for (const decision of data.decisions) {
    const optionRows: string[] = [];
    for (const option of decision.options) {
      const violations = option.violations.length
        ? `<p class='ef-notice' data-flag='冲突'>${esc(option.violations.join("；"))}</p>`
        : "";
      const designParts: string[] = [];
      const designKeys: [string, string][] = [
        ["设计", "design"],
        ["权衡", "tradeoff"],
        ["回退", "revert"],
      ];
      for (const [title, key] of designKeys) {
        if (option[key]) {
          designParts.push(`<p><b>${title}</b> ${esc(option[key])}</p>`);
        }
      }
      const detail = designParts.length
        ? `<details class='fold'><summary>设计与权衡</summary>${designParts.join("")}</details>`
        : "";
      const scores: number[] = option.scores;
      let scoreAvg = "—";
      let scoreTotal = "—";
      if (scores.length) {
        const totalScore = scores.reduce((a, b) => a + b, 0);
        scoreAvg = `${(totalScore / scores.length).toFixed(1)} / 5`;
        scoreTotal = `${totalScore} / ${scores.length * 5}`;
      }
      optionRows.push(
        `<tr><td data-label='候选'><code class='nw'>${esc(option.id)}</code></td>` +
          `<td data-label='名称与权衡'>${esc(option.name)}${violations}${detail}</td>` +
          `<td data-label='均分' class='num'>${esc(scoreAvg)}</td>` +
          `<td data-label='总分' class='num'>${esc(scoreTotal)}</td></tr>`,
      );
    }
    const advice = decision.advice;
    let adviceHtml = "";
    if (advice.choice || advice.reason) {
      adviceHtml = `<p class='ef-notice' data-flag='裁决'><span><b>${esc(advice.choice || "已记录")}</b> ${esc(advice.reason)}</span></p>`;
    }
    const question = decision.question || "";
    const questionHtml =
      question.length > 260
        ? `<details class='fold'><summary>${esc(short(question, 200))}</summary>` +
          `<p class='ef-read'>${esc(question)}</p></details>`
        : `<p class='ef-read'>${esc(question)}</p>`;
    parts.push(
      "<article class='ef-panel'><h2><span class='ef-pair'>" +
        `<span class='ef-eyebrow'>Decision ${esc(decision.id)}</span><span>${esc(decision.task)}</span></span>` +
        ` <small>${badge(decision.status)}</small></h2>${questionHtml}` +
        "<div class='ef-table-wrap'><table class='ef-table'><thead><tr>" +
        "<th>候选</th><th>名称与权衡</th><th class='num'>均分</th>" +
        `<th class='num'>总分</th></tr></thead><tbody>${
          optionRows.join("") ||
          "<tr><td colspan='4' class='ef-empty'>暂无候选方案。</td></tr>"
        }</tbody></table></div>${adviceHtml}</article>`,
    );
  }
  parts.push("</section>");

  // ---- gates ---------------------------------------------------------
  const passedChecks = data.checks.filter((check) => check.ok === true).length;
  const failedChecks = data.checks.filter((check) => check.ok === false).length;
  parts.push(
    "<section id='gates' data-live='gates'><div class='ef-panel'>" +
      "<h2><span class='ef-pair'><span class='ef-eyebrow'>Checks</span>" +
      "<span>自动检查</span></span>" +
      `<small>最近 ${data.checks.length} 次 │ 通过 ${passedChecks} │ 未通过 ${failedChecks}</small></h2>` +
      "<div class='ef-table-wrap'><table class='ef-table'><thead><tr>" +
      "<th>检查</th><th>状态</th><th>输出摘要</th><th>任务</th><th>时间</th>" +
      "</tr></thead><tbody>",
  );
  const checkRows: string[] = [];
  for (const check of data.checks) {
    const ok = check.ok;
    const stateBadge = badge(ok ? "PASS" : ok === false ? "FAIL" : "UNKNOWN");
    const output = check.output;
    let outputHtml = "";
    if (output) {
      outputHtml =
        `<span class='out-sum' title='${esc(short(output, 400))}'>${esc(short(output, 180))}</span>` +
        `<details class='fold'><summary>${ok ? "展开完整输出" : "展开失败输出"}</summary>` +
        `<pre>${esc(trim(output, 2800))}</pre></details>`;
    }
    checkRows.push(
      `<tr><td data-label='检查'><code>${esc(short(check.cmd, 300))}</code></td>` +
        `<td data-label='状态'>${stateBadge}</td>` +
        `<td data-label='输出摘要'>${outputHtml}</td>` +
        `<td data-label='任务'><code class='nw'>${esc(check.task || "")}</code></td>` +
        `<td data-label='时间' class='ef-field nw'>${esc(localTime(check.at))}</td></tr>`,
    );
  }
  if (!checkRows.length) {
    checkRows.push(
      "<tr><td colspan='5' class='ef-empty'>还没有自动检查结果。</td></tr>",
    );
  }
  parts.push(checkRows.join("") + "</tbody></table></div></div></section>");

  // ---- events --------------------------------------------------------
  const shownEvents = events.slice(0, 60);
  parts.push(
    "<section id='events' data-live='events'><div class='ef-panel'>" +
      "<h2><span class='ef-pair'><span class='ef-eyebrow'>Timeline</span>" +
      "<span>事件时间线</span></span>" +
      `<small>最近 ${shownEvents.length} 条 │ 共 ${data.total_events} 条</small></h2><ol class='ef-records'>`,
  );
  if (!shownEvents.length) {
    parts.push("<li class='ef-empty'>还没有阶段变更。</li>");
  }
  for (const event of shownEvents) {
    const taskText = event.task
      ? `<span class='ef-field'>${esc(event.task)}</span>`
      : "<span class='ef-field'>—</span>";
    parts.push(
      "<li><div class='ef-record'>" +
        `<span class='ef-field'>${esc(String(event.seq))}</span>` +
        `<time class='ef-field'>${esc(localTime(event.at))}</time>` +
        `<span class='name ef-read'>${badge(event.kind)} ${esc(short(event.summary, 320))}</span>` +
        `${taskText}</div></li>`,
    );
  }
  parts.push("</ol></div></section>");

  // ---- lessons -------------------------------------------------------
  parts.push(
    "<section id='lessons' data-live='lessons'><div class='ef-panel'>" +
      "<h2><span class='ef-pair'><span class='ef-eyebrow'>Lessons</span>" +
      `<span>经验</span></span><small>${data.lessons.length} 条</small></h2>` +
      "<div class='ef-table-wrap'><table class='ef-table'><thead><tr>" +
      "<th>编号</th><th>任务</th><th>类型</th><th>标题</th><th>摘要</th>" +
      "</tr></thead><tbody>",
  );
  const lessonRows: string[] = [];
  for (const lesson of data.lessons) {
    lessonRows.push(
      `<tr><td data-label='编号'><code class='nw'>${esc(lesson.id)}</code></td>` +
        `<td data-label='任务'><code class='nw'>${esc(lesson.task)}</code></td>` +
        `<td data-label='类型' class='ef-field'>${esc(lesson.kind)}</td>` +
        `<td data-label='标题'>${esc(lesson.title)}</td>` +
        `<td data-label='摘要'>${esc(short(lesson.body, 360))}</td></tr>`,
    );
  }
  if (!lessonRows.length) {
    lessonRows.push(
      "<tr><td colspan='5' class='ef-empty'>还没有经验条目。</td></tr>",
    );
  }
  parts.push(lessonRows.join("") + "</tbody></table></div></div></section>");
  parts.push("</main>");
  parts.push(
    "<footer class='ef-field'>只读看板 / 不写入 state 目录 / 页面数据按需要裁剪</footer>",
  );
  parts.push(THEME_SCRIPT);
  parts.push(live ? LIVE_SCRIPT : "");
  parts.push("</body></html>");
  return parts.join("");
}

function pad3(n: number): string {
  return String(n).padStart(3, "0");
}

function formatG(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  if (Number.isInteger(n)) return String(n);
  return String(Number(n.toPrecision(6)));
}

function tokenOk(
  url: URL,
  headers: IncomingMessage["headers"],
  token?: string | null,
): boolean {
  if (!token) return true;
  if (url.searchParams.get("t") === token) return true;
  const cookie = headers.cookie || "";
  return cookie.includes(`ot=${token}`);
}

function send(
  res: ServerResponse,
  code: number,
  body: string | Buffer,
  contentType: string,
  extraHeaders: Record<string, string> = {},
): void {
  const raw = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  res.writeHead(code, {
    "Content-Type": contentType,
    "Content-Length": String(raw.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  try {
    res.end(raw);
  } catch {
    // client went away
  }
}

export interface DashboardOptions {
  port?: number;
  host?: string;
  interval?: number;
  token?: string | null;
  once?: string;
}

export async function runDashboard(
  stateDir: string,
  options: DashboardOptions = {},
): Promise<void> {
  const state = resolve(stateDir);
  if (
    !statSync(join(state, "run.sqlite"), { throwIfNoEntry: false })?.isFile()
  ) {
    throw new Error("no run.sqlite under " + state);
  }
  const interval = options.interval ?? REFRESH_DEFAULT;
  if (options.once) {
    writeFileSync(
      options.once,
      render(collect(state), false, interval),
      "utf8",
    );
    console.log(options.once);
    return;
  }
  const port = options.port ?? 8768;
  const host = options.host ?? "0.0.0.0";
  const token = options.token || undefined;

  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    if (!tokenOk(url, req.headers, token)) {
      send(
        res,
        403,
        "<!doctype html><meta charset=utf-8>需要 ?t=&lt;token&gt; 访问",
        "text/html; charset=utf-8",
      );
      return;
    }
    const path = url.pathname;
    if (path === "/assets/saira.ttf") {
      let raw: Buffer;
      try {
        raw = readFileSync(SAIRA_PATH);
      } catch {
        raw = Buffer.alloc(0);
      }
      if (!raw.length) {
        send(res, 404, "missing font", "text/plain; charset=utf-8");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "font/ttf",
        "Content-Length": String(raw.length),
        "Cache-Control": "public, max-age=86400",
      });
      try {
        res.end(raw);
      } catch {
        // client went away
      }
      return;
    }
    try {
      const data = collect(state);
      const extra: Record<string, string> =
        token && path === "/" && url.search.includes("t=")
          ? { "Set-Cookie": `ot=${token}; Path=/; SameSite=Lax; HttpOnly` }
          : {};
      if (path === "/api/state") {
        send(
          res,
          200,
          JSON.stringify(data),
          "application/json; charset=utf-8",
          extra,
        );
      } else {
        send(
          res,
          200,
          render(data, true, interval),
          "text/html; charset=utf-8",
          extra,
        );
      }
    } catch (error) {
      const detail =
        error instanceof Error ? error.stack || error.message : String(error);
      send(res, 500, `<pre>${esc(detail)}</pre>`, "text/html; charset=utf-8");
    }
  });

  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolveListen());
  });
  console.log(
    `http://${host}:${port}/ (state ${state}, token=${token ? "on" : "off"})`,
  );
}
