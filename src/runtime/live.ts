import type { Request, Runtime } from "../domain.js";
import { PiRuntime } from "./pi.js";
import { CodexRuntime } from "./codex.js";
import { budgetSettings, BudgetedRuntime } from "../routing.js";

// Pi carries every channel. A plan that names the Codex model for strategic
// decisions tries Codex first, falls back to the metered Pi model while the
// gateway spend is under the cap, and degrades to the free Pi model after it.
export class LiveRuntime extends BudgetedRuntime {
  constructor(pi: Runtime = new PiRuntime(), codex: Runtime = new CodexRuntime()) {
    super(pi, codex, budgetSettings());
  }
  override ask(r: Request) {
    return super.ask(r);
  }
}
