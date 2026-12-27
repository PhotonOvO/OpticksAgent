import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  isOperational,
  PI_FREE as FREE,
  PI_PAID as PAID,
  message,
  OperationalError,
  operational,
  type Reply,
  type Request,
  type Runtime,
} from "./domain.js";

// Budget-aware channel selection. The strategic model may be the Codex CLI
// model (free inside a ChatGPT quota window) or a metered Pi model; a metered
// Pi model degrades to the free Pi model once the gateway reports more spend
// than the configured cap in the budget window.
export interface BudgetSettings {
  gateway: string;
  key: string;
  since: string;
  until: string;
  capUsd: number;
  paidModel: string;
  freeModel: string;
  codexModel: string;
  paidPattern: string;
  cooldownMs: number;
  strict?: boolean;
  rollingDay?: boolean;
}

export type Route = { model: string; via: "codex" | "pi" };
export type SpendProbe = (
  s: BudgetSettings,
  timeoutMs?: number,
) => Promise<number>;

const today = () => new Date().toISOString().slice(0, 10);
// The gateway treats end_date as exclusive: a one-day window needs the next day.
const nextDay = (date: string) => {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

// The gateway key lives in Pi's auth store; OPTICKS_GATEWAY_KEY overrides it.
export function gatewayKey(
  agentDir: string = getAgentDir(),
  strict = false,
): string {
  const fromEnv = process.env.OPTICKS_GATEWAY_KEY;
  if (fromEnv) return fromEnv;
  try {
    const auth = JSON.parse(
      readFileSync(join(agentDir, "auth.json"), "utf8"),
    ) as Record<string, { type?: string; key?: string }>;
    const entries = strict ? [auth.gemini, auth.deepseek] : Object.values(auth);
    for (const entry of entries)
      if (
        entry?.type === "api_key" &&
        typeof entry.key === "string" &&
        entry.key
      )
        return entry.key;
  } catch {
    /* no auth store: budget queries are skipped */
  }
  return "";
}

export function budgetSettings(env = process.env): BudgetSettings {
  const since = env.OPTICKS_BUDGET_SINCE ?? today();
  const strict = env.OPTICKS_STRICT_BUDGET === "1";
  return {
    gateway: (
      env.OPTICKS_GATEWAY_URL ?? "https://tokenapi.happyelements.net"
    ).replace(/\/$/, ""),
    key: strict
      ? (env.OPTICKS_GATEWAY_KEY ?? gatewayKey(undefined, true))
      : gatewayKey(),
    strict,
    rollingDay: !env.OPTICKS_BUDGET_SINCE && !env.OPTICKS_BUDGET_UNTIL,
    since,
    until:
      env.OPTICKS_BUDGET_UNTIL ??
      (strict && !validDay(since) ? "" : nextDay(since)),
    capUsd: Number(env.OPTICKS_PAID_BUDGET_USD ?? 30),
    paidModel: PAID,
    freeModel: FREE,
    codexModel: "gpt-6.3-astra",
    paidPattern: env.OPTICKS_PAID_MODEL_PATTERN ?? "gemini-4-neon",
    cooldownMs: Number(env.OPTICKS_CODEX_COOLDOWN_MS ?? 30 * 60_000),
  };
}

// Sum the metered Pi model's spend for the window from the gateway report
// (LiteLLM-style /spend/logs returns one row per day with per-model spend).
export const probeSpend: SpendProbe = async (s, timeoutMs = 5000) => {
  if (s.strict && !s.key.trim()) throw Error("missing gateway key");
  if (!s.key) return 0;
  const url =
    `${s.gateway}/spend/logs?start_date=${encodeURIComponent(s.since)}` +
    `&end_date=${encodeURIComponent(s.until)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${s.key}` },
    ...(s.strict && {
      redirect: "error" as const,
      signal: AbortSignal.timeout(Math.min(5000, timeoutMs)),
    }),
  });
  if (!res.ok) throw Error("gateway spend query " + res.status);
  const rows = (await res.json()) as { models?: Record<string, number> }[];
  let total = 0;
  if (s.strict && (!Array.isArray(rows) || !rows.length))
    throw Error("invalid spend response");
  for (const row of rows) {
    if (
      s.strict &&
      (!row?.models ||
        typeof row.models !== "object" ||
        Array.isArray(row.models) ||
        !Object.keys(row.models).length)
    )
      throw Error("invalid spend row");
    for (const [name, usd] of Object.entries(row.models ?? {})) {
      if (s.strict && (!Number.isFinite(usd) || usd < 0))
        throw Error("invalid spend amount");
      if (
        name.includes(s.paidPattern) ||
        (s.strict && name.toLowerCase().includes("gemini-4-neon"))
      )
        total += Number(usd) || 0;
    }
  }
  return total;
};

export function chainFor(requested: string, s: BudgetSettings): Route[] {
  const free: Route = { model: FREE, via: "pi" };
  const paid: Route = { model: PAID, via: "pi" };
  if (requested === s.codexModel)
    return [{ model: requested, via: "codex" }, paid, free];
  if (requested === PAID || requested === "google/gemini-4-neon")
    return [paid, free];
  if (requested === FREE) return [free];
  throw operational("transport", "Unapproved model for budget route");
}

const QUOTA = /usage limit|quota|resets? (?:at|in)|try again at/i;

function validDay(value: string) {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}

// "try again at 9:37 PM" from the Codex quota error, as an absolute time.
// The wording carries no date, so a time already in the past means tomorrow.
export function quotaResetAt(
  text: string,
  now = Date.now(),
): number | undefined {
  const m = /try again (?:at|in) (\d{1,2}):(\d{2})\s*(am|pm)?/i.exec(text);
  if (!m) return undefined;
  const at = new Date(now);
  let hour = Number(m[1]);
  const minute = Number(m[2]);
  const meridiem = m[3]?.toLowerCase();
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  at.setHours(hour, minute, 0, 0);
  if (at.getTime() <= now) at.setDate(at.getDate() + 1);
  // Never trust a reset further away than a day.
  return Math.min(at.getTime(), now + 24 * 3600_000);
}

export class BudgetedRuntime implements Runtime {
  private codexDownUntil = 0;
  private spend?: { at: number; usd: number };

  constructor(
    private pi: Runtime,
    private codex: Runtime,
    private settings: BudgetSettings = budgetSettings(),
    private spendProbe: SpendProbe = probeSpend,
    private now: () => number = Date.now,
  ) {}

  private async paidUsable() {
    const now = this.now();
    if (!this.spend || now - this.spend.at > 60_000) {
      try {
        this.spend = { at: now, usd: await this.spendProbe(this.settings) };
      } catch {
        // Unknown spend must not block work; keep the metered model available.
        return true;
      }
    }
    return this.spend.usd < this.settings.capUsd;
  }

  // A strict run never authorizes a new call from an earlier successful probe.
  private async strictSkipReason(
    timeoutMs: number,
  ): Promise<string | undefined> {
    const s = this.settings;
    if (!s.key.trim()) return "missing gateway key";
    if (!Number.isFinite(s.capUsd) || s.capUsd <= 0) return "invalid spend cap";
    const since = new Date(this.now()).toISOString().slice(0, 10);
    const snapshot = s.rollingDay ? { ...s, since, until: nextDay(since) } : s;
    if (
      !validDay(snapshot.since) ||
      !validDay(snapshot.until) ||
      snapshot.since > since ||
      snapshot.until <= since
    )
      return "invalid spend window";
    try {
      const usd = await this.spendProbe(snapshot, timeoutMs);
      if (!Number.isFinite(usd) || usd < 0) return "invalid spend amount";
      if (usd >= s.capUsd) return "spend cap reached";
    } catch {
      return "spend unavailable";
    }
  }

  async ask(r: Request): Promise<Reply> {
    const notes: string[] = [];
    const until = this.settings.strict ? this.now() + r.timeoutMs : undefined;
    const remaining = () => {
      if (until === undefined) return r.timeoutMs;
      const left = Math.min(r.timeoutMs, until - this.now());
      if (left <= 0)
        throw operational("timeout", "Model routing deadline reached");
      return left;
    };
    for (const route of chainFor(r.model, this.settings)) {
      if (route.via === "codex" && this.now() < this.codexDownUntil) {
        notes.push(`skipped ${route.model}: quota cooldown`);
        continue;
      }
      if (this.settings.strict && route.via === "pi" && route.model === PAID) {
        const reason = await this.strictSkipReason(remaining());
        if (reason) {
          notes.push("skipped " + PAID + ": " + reason);
          continue;
        }
      } else if (
        !this.settings.strict &&
        route.via === "pi" &&
        route.model === PAID &&
        !(await this.paidUsable())
      ) {
        notes.push(
          `skipped ${route.model}: spend cap ${this.settings.capUsd} USD reached`,
        );
        continue;
      }
      try {
        const reply = await (route.via === "codex" ? this.codex : this.pi).ask({
          ...r,
          model: route.model,
          timeoutMs: remaining(),
        });
        const usage =
          reply.usage && typeof reply.usage === "object"
            ? (reply.usage as Record<string, unknown>)
            : {};
        return {
          ...reply,
          usage: {
            ...usage,
            servedModel: route.model,
            requestedModel: r.model,
            ...(notes.length ? { routing: notes } : {}),
          },
        };
      } catch (e) {
        const text = message(e);
        if (route.via === "codex" && QUOTA.test(text)) {
          const until = quotaResetAt(text, this.now());
          this.codexDownUntil = Math.max(
            until ?? 0,
            this.now() + this.settings.cooldownMs,
          );
          notes.push(`codex unavailable: ${text.slice(0, 200)}`);
          continue;
        }
        // Keep the routing decision on the failure so a fault never looks like
        // it came from the originally requested model.
        const suffix =
          ` [routing: requested ${r.model} via ${route.via}` +
          `${notes.length ? "; " + notes.join("; ") : ""}]`;
        if (isOperational(e))
          throw new OperationalError(e.fault, e.message + suffix);
        throw Error(text + suffix);
      }
    }
    throw operational(
      "transport",
      `No model available for ${r.model}: ${notes.join("; ")}`,
    );
  }
}
