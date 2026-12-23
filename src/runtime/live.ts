import type { Runtime } from "../domain.js";
import { PiRuntime } from "./pi.js";
import { CodexRuntime } from "./codex.js";
import { budgetSettings, BudgetedRuntime } from "../routing.js";

// Keep the CLI defaults separate from the Pi TUI host.
export class LiveRuntime extends BudgetedRuntime {
  constructor(pi: Runtime = new PiRuntime(), codex: Runtime = new CodexRuntime()) {
    super(pi, codex, budgetSettings());
  }
}
