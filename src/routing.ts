import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  isOperational,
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
}

export type Route = { model: string; via: "codex" | "pi" };
export type SpendProbe = (s: BudgetSettings) => Promise<number>;

const today = () => new Date().toISOString().slice(0, 10);
// The gateway treats end_date as exclusive: a one-day window needs the next day.
const nextDay = (date: string) => {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

// The gateway key lives in Pi's auth store; OPTICKS_GATEWAY_KEY overrides it.
export function gatewayKey(agentDir: string = getAgentDir()): string {
  const fromEnv = process.env.OPTICKS_GATEWAY_KEY;
  if (fromEnv) return fromEnv;
  try {
    const auth = JSON.parse(
      readFileSync(join(agentDir, "auth.json"), "utf8"),
    ) as Record<string, { type?: string; key?: string }>;
    for (const entry of Object.values(auth))
      if (entry?.type === "api_key" && entry.key) return entry.key;
  } catch {
    /* no auth store: budget queries are skipped */
  }
  return "";
}

export function budgetSettings(env = process.env): BudgetSettings {
  const since = env.OPTICKS_BUDGET_SINCE ?? today();
  return {
    gateway: (env.OPTICKS_GATEWAY_URL ?? "https://tokenapi.happyelements.net").replace(/\/$/, ""),
    key: gatewayKey(),
    since,
    until: env.OPTICKS_BUDGET_UNTIL ?? nextDay(since),
    capUsd: Number(env.OPTICKS_PAID_BUDGET_USD ?? 30),
    paidModel: env.OPTICKS_PAID_MODEL ?? "gemini/gemini-4-neon",
    freeModel: env.OPTICKS_FREE_MODEL ?? "deepseek/deepseek-v4-flash",
    codexModel: "gpt-6.3-astra",
    paidPattern: env.OPTICKS_PAID_MODEL_PATTERN ?? "gemini-4-neon",
    cooldownMs: Number(env.OPTICKS_CODEX_COOLDOWN_MS ?? 30 * 60_000),
  };
}

// Sum the metered Pi model's spend for the window from the gateway report
// (LiteLLM-style /spend/logs returns one row per day with per-model spend).
export const probeSpend: SpendProbe = async (s) => {
  if (!s.key) return 0;
  const url =
    `${s.gateway}/spend/logs?start_date=${encodeURIComponent(s.since)}` +
    `&end_date=${encodeURIComponent(s.until)}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${s.key}` } });
  if (!res.ok) throw Error("gateway spend query " + res.status);
  const rows = (await res.json()) as { models?: Record<string, number> }[];
  let total = 0;
  for (const row of rows)
    for (const [name, usd] of Object.entries(row.models ?? {}))
      if (name.includes(s.paidPattern)) total += Number(usd) || 0;
  return total;
};

export function chainFor(requested: string, s: BudgetSettings): Route[] {
  if (requested === s.codexModel)
    return [
      { model: requested, via: "codex" },
      { model: s.paidModel, via: "pi" },
      { model: s.freeModel, via: "pi" },
    ];
  if (/^(google|gemini)\//.test(requested) && requested !== s.freeModel)
    return [
      { model: requested, via: "pi" },
      { model: s.freeModel, via: "pi" },
    ];
  return [{ model: requested, via: "pi" }];
}

const QUOTA = /usage limit|quota|resets? (?:at|in)|try again at/i;

// "try again at 9:37 PM" from the Codex quota error, as an absolute time.
// The wording carries no date, so a time already in the past means tomorrow.
export function quotaResetAt(text: string, now = Date.now()): number | undefined {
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

  async ask(r: Request): Promise<Reply> {
    const notes: string[] = [];
    for (const route of chainFor(r.model, this.settings)) {
      if (route.via === "codex" && this.now() < this.codexDownUntil) {
        notes.push(`skipped ${route.model}: quota cooldown`);
        continue;
      }
      if (
        route.via === "pi" &&
        route.model === this.settings.paidModel &&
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
