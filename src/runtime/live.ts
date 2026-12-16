import type { Request, Runtime } from "../domain.js";
import { PiRuntime } from "./pi.js";
import { CodexRuntime } from "./codex.js";
export class LiveRuntime implements Runtime {
  private pi = new PiRuntime();
  private codex = new CodexRuntime();
  ask(r: Request) {
    return (
      r.role === "judge" || r.role === "phase" ? this.codex : this.pi
    ).ask(r);
  }
}
