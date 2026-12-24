import { createProvider } from "@earendil-works/pi-ai/models";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { targets } from "./profiles.mjs";

const gateway = "https://tokenapi.happyelements.net";
export function registerGateway(models) {
  for (const { provider, modelId } of [targets.flash, targets.neon]) {
    const baseUrl = gateway + "/v1";
    models.setProvider(
      createProvider({
        id: provider,
        name: provider,
        baseUrl,
        auth: deepseekProvider().auth,
        api: openAICompletionsApi(),
        models: [
          {
            provider,
            id: modelId,
            name: modelId,
            baseUrl,
            api: "openai-completions",
            reasoning: false,
            input: ["text"],
            // Pi requires numeric rates. Only the gateway spend API is authoritative.
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 32768,
            maxTokens: 4096,
            compat: { supportsStore: false, supportsDeveloperRole: false },
          },
        ],
      }),
    );
  }
}
export async function route(requested, env = process.env, request = fetch) {
  if (requested === "astra")
    return { selected: requested, reason: "subscription" };
  const key = env.OPTICKS_PI_GATEWAY_KEY;
  if (!key) throw Error("GATEWAY_DISABLED");
  if (requested === "flash") return { selected: requested, reason: "gateway" };
  if (requested !== "neon" || env.OPTICKS_PI_ALLOW_NEON !== "1")
    throw Error("PAID_DISABLED");
  const cap = Number(env.OPTICKS_PAID_BUDGET_USD ?? 30);
  if (!Number.isFinite(cap) || cap <= 0)
    return { selected: "flash", reason: "budget" };
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  const now = Date.now();
  const params = new URLSearchParams({
    start_date: env.OPTICKS_BUDGET_SINCE ?? day(now),
    end_date: env.OPTICKS_BUDGET_UNTIL ?? day(now + 86400000),
  });
  try {
    const res = await request(gateway + "/spend/logs?" + params, {
      headers: { Authorization: "Bearer " + key },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw Error();
    const rows = await res.json();
    let spend = 0;
    if (!Array.isArray(rows)) throw Error();
    for (const row of rows) {
      if (
        !row.models ||
        typeof row.models !== "object" ||
        Array.isArray(row.models)
      )
        throw Error();
      for (const [name, cost] of Object.entries(row.models)) {
        if (!name.includes("gemini-4-neon")) continue;
        if (!Number.isFinite(cost) || cost < 0) throw Error();
        spend += cost;
      }
    }
    return spend >= cap
      ? { selected: "flash", reason: "budget" }
      : { selected: "neon", reason: "approved" };
  } catch {
    return { selected: "flash", reason: "budget-unavailable" };
  }
}
export async function gatewayCredential(id) {
  const alias =
    id === "gemini" ? "neon" : id === "deepseek" ? "flash" : undefined;
  if (!alias) return;
  if ((await route(alias)).selected !== alias) throw Error("BUDGET_CHANGED");
  return { type: "api_key", key: process.env.OPTICKS_PI_GATEWAY_KEY };
}
