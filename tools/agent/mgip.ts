import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Explicitly loaded in the owner's interactive session only. No model tools.
export default function mgip(pi: ExtensionAPI) {
  pi.registerCommand("mgip", {
    description: "MGIP audit | capture <metal|vulkan|d3d12> [total_s] [shutdown_s] | check <case> | plan/status/verify/report/pause <run>",
    handler: async (raw, ctx) => {
      const [op, id, ...extra] = raw.trim().split(/\s+/);
      const safe = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
      if ((op !== "capture" && extra.length) || (op === "audit" ? !!id : !id || !safe.test(id))) {
        return ctx.ui.notify("Expected /mgip audit or /mgip <command> <id>", "error");
      }
      let args: string[];
      if (op === "capture") {
        if (!["metal", "vulkan", "d3d12"].includes(id) || extra.length > 2 ||
            extra.some(s => !/^[1-9][0-9]{0,5}$/.test(s))) {
          return ctx.ui.notify("Expected /mgip capture metal|vulkan|d3d12 [total_s] [shutdown_s]", "error");
        }
        const exe = process.env.MGIP_DEMO || (id === "metal" ? "build-macos-xcode26/Release/Demo" : "");
        if (!exe) return ctx.ui.notify("Set MGIP_DEMO to the trusted Demo executable", "error");
        args = ["-B", "-m", "tools.validation.capture", "--backend", id, "--exe", exe,
                "--timeout", extra[0] ?? "180", "--shutdown-timeout", extra[1] ?? "30",
                "--output", "out/mgip-capture-" + Date.now()];
      } else if (op === "audit" || op === "check") {
        args = ["-m", "tools.validation.cli", op, "--output", "out/mgip-" + Date.now()];
        if (op === "check") args.push("--case", id);
      } else if (["plan", "status", "verify", "report", "pause"].includes(op)) {
        args = ["-m", "tools.agent.orchestrator", op, "--state", "out/" + id];
      } else {
        return ctx.ui.notify("Use the owner CLI for authorized execution", "warning");
      }
      const python = process.platform === "win32" ? "python" : "python3";
      const result = await pi.exec(python, args, { cwd: ctx.cwd });
      ctx.ui.notify((result.stdout + result.stderr).slice(-3000), result.code ? "error" : "info");
    },
  });
}
