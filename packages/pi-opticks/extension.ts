import { options as gpuOptions } from "./graphics/context.mjs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { project, request } from "./ipc.mjs";

type Row = {
  gpu?: boolean;
  investigating?: boolean;
  probes?: number;
  id: string;
  status: string;
  title: string;
  at: number;
  created: number;
  started?: number;
  model?: string;
  profile?: {
    name: string;
    selected: string;
    requested: string;
    reason: string;
  };
  result?: string;
  error?: string;
};
const clean = (s: string) =>
  s.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
const line = (s: string) => clean(s).replace(/\s+/g, " ").slice(0, 75);
const active = (r: Row) => !["done", "failed"].includes(r.status);
function describe(r: Row) {
  const seconds = Math.floor((Date.now() - (r.started ?? r.created)) / 1000);
  switch (r.status) {
    case "scheduled":
      return "等待 " + Math.max(0, Math.ceil((r.at - Date.now()) / 1000)) + "s";
    case "starting":
      return r.investigating ? "正在分析 Capture" : "启动中";
    case "running":
      return (
        (r.investigating ? "已选 " + r.probes + " 项检查 · " : "") +
        (r.gpu ? "Capture" : (r.profile?.selected ?? "astra")) +
        " 运行中 " +
        Math.max(0, seconds) +
        "s"
      );
    case "done":
      return "已完成";
    default:
      if (r.error === "RDC_NOT_CONFIGURED")
        return "请在 Windows 启动 Pi 前设置 OPTICKS_RDC_EXE 为 rdc.exe 的绝对路径";
      if (r.error === "GPUDEBUG_NOT_CONFIGURED")
        return "分析 .gputrace 需要 macOS 27+ 及 Apple gpudebug CLI（或设置 OPTICKS_GPUDEBUG_EXE）";
      if (r.error === "GPUCAPTURE_NOT_CONFIGURED")
        return "macOS 抓帧需要 macOS 27+ 及 Apple gpucapture CLI（目标进程需以 MTL_CAPTURE_ENABLED=1 启动）";
      if (r.error === "GPUCAPTURE_PROCESS_NOT_FOUND")
        return "未找到唯一匹配且启用了 MTL_CAPTURE_ENABLED=1 的 Metal 进程";
      if (r.error === "XCTRACE_NOT_CONFIGURED")
        return "分析 .trace 需要 macOS Xcode Instruments CLI（xcrun xctrace）";
      if (r.error === "METALPERFTRACE_NOT_CONFIGURED")
        return "分析 .atrc 需要 macOS metalperftrace CLI（/usr/bin/metalperftrace）";
      return "失败 " + line(r.error ?? "");
  }
}
const label = (r: Row) =>
  r.id.slice(0, 8) +
  "  " +
  (r.profile ? r.profile.name + "/" + r.profile.selected + " " : "") +
  describe(r) +
  "  " +
  line(r.title);
function explain(e: unknown) {
  const code = e instanceof Error ? e.message : "";
  if (code === "BAD_PRESET")
    return "请配置 OPTICKS_CAPTURE_PRESETS 并选择有效的本地抓帧预设。";
  if (code === "BAD_CONTEXT")
    return "请指定本地 Git 仓库根目录和 7 至 40 位提交前缀。";
  if (code === "REVISION_MISMATCH")
    return "无法确认源码版本。请检查仓库 HEAD、声明的抓帧版本和原任务的源码绑定。";
  if (code === "SOURCE_SCAN_FAILED")
    return "检索固定版本的源码失败，未导出诊断。";
  if (code === "BAD_DIAGNOSTIC")
    return "回放快照缺少可用的帧指纹、Pass 或事件。";
  if (code === "INCOMPATIBLE") return "仅支持同一适配器和图形 API 的对比。";
  if (code === "BAD_EVENT")
    return "用法 /gpu-event 编号 EID [ps|vs|cs] [rt] [texture=ID] [buffer=ID] [source]";
  if (code === "BAD_CAPTURE")
    return "请选择本地可信的 .rdc、.gputrace、.trace 或 .atrc 文件。";
  if (code === "NO_CAPTURE")
    return "请指定已完成的 /gpu 任务唯一编号，需使用 graphics 角色。";
  if (code === "BAD_PROFILE") return "未知角色或模型，请用 /profiles 查看。";
  if (code === "PAID_DISABLED") return "Neon 未获计量授权。";
  if (code === "GATEWAY_DISABLED")
    return "网关未启用，请检查 Host 的 OPTICKS_PI_GATEWAY_KEY。";
  if (code === "PI_LOGIN")
    return "请先用 /login openai 完成 ChatGPT 订阅授权，或刷新即将到期的登录。";
  if (code === "NO_MATCH")
    return "没有匹配的任务，或编号不唯一。请用 /tasks 查看。";
  if (code === "BAD_REQUEST")
    return "任务内容限 1–8000 字符，延时限 0–86400 秒。";
  return "Durable Host 不可用，请检查依赖和登录后用 /tasks 重连。";
}

export default function opticks(pi: ExtensionAPI) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let epoch = 0;
  function stop() {
    epoch++;
    clearTimeout(timer);
  }
  async function refresh(ctx: ExtensionContext, show = false) {
    stop();
    const current = epoch;
    try {
      const { items }: { items: Row[] } = await request(ctx.cwd, {
        op: "list",
      });
      if (current !== epoch) return;
      const running = items.filter(active);
      const first = running[0] ?? items[0];
      ctx.ui.setStatus(
        "opticks",
        running.length
          ? "Opticks · " + running.length + " 运行中"
          : "Opticks · /bg",
      );
      ctx.ui.setWidget(
        "opticks",
        first
          ? [
              "Opticks  " +
                first.id.slice(0, 8) +
                "  " +
                describe(first) +
                "  ·  /tasks  /report",
              line(first.result ?? first.title),
            ]
          : undefined,
      );
      if (show)
        ctx.ui.notify(
          items.length
            ? items.map(label).join("\n")
            : "暂无任务。输入 /bg 加上需求，提交到后台。",
          "info",
        );
      if (running.length) timer = setTimeout(() => void refresh(ctx), 1500);
    } catch (e) {
      if (current === epoch) ctx.ui.notify(explain(e), "warning");
    }
  }
  pi.on("session_start", (_, ctx) => {
    if (ctx.hasUI) void refresh(ctx);
  });
  pi.on("session_shutdown", () => {
    stop();
  });
  pi.registerCommand("tasks", {
    description: "查看当前项目的后台任务",
    handler: async (_, ctx) => refresh(ctx, true),
  });
  pi.registerCommand("profiles", {
    description: "查看后台角色、模型和工具",
    handler: async (_, ctx) => {
      try {
        const { items } = await request(ctx.cwd, { op: "profiles" });
        ctx.ui.notify(
          [
            "/bg --profile 角色 --model astra|flash|neon 需求",
            ...items.map(
              (p: {
                name: string;
                model: string;
                skills: string[];
                tools: string[];
              }) =>
                [
                  p.name,
                  p.model,
                  ["evidence", ...p.skills].join("+"),
                  p.tools.join(",") || "无工具",
                ].join(" · "),
            ),
          ].join("\n"),
          "info",
        );
      } catch (e) {
        ctx.ui.notify(explain(e), "warning");
      }
    },
  });
  pi.registerCommand("trace", {
    description: "查看执行轨迹和角色版本",
    handler: async (args, ctx) => {
      try {
        const { item } = await request(ctx.cwd, {
          op: "trace",
          id: args.trim(),
        });
        const p = item.profile;
        ctx.ui.notify(
          clean(
            [
              item.id.slice(0, 8) + " · " + item.status,
              item.error,
              p &&
                [
                  p.name,
                  p.revision.slice(0, 12),
                  p.requested + " → " + p.selected,
                  p.reason,
                ].join(" · "),
              p && [p.skills.join("+"), p.tools.join(",")].join(" · "),
              ...item.events.map(
                ({ at, ...event }: { at: number }) =>
                  new Date(at).toISOString() + " " + JSON.stringify(event),
              ),
            ]
              .filter(Boolean)
              .join("\n"),
          ),
          "info",
        );
      } catch (e) {
        ctx.ui.notify(explain(e), "warning");
      }
    },
  });
  pi.registerCommand("report", {
    description: "查看指定任务或最新任务结果",
    handler: async (args, ctx) => {
      try {
        const { item } = await request(ctx.cwd, {
          op: "report",
          id: args.trim(),
        });
        const evidence: string[] = (item.evidence ?? []).map(clean);
        const body = [
          label(item),
          item.model,
          clean(item.result ?? ""),
          ...evidence,
        ]
          .filter(Boolean)
          .join("\n");
        let footer = "";
        if (item.investigating && item.status === "done") {
          const digest = createHash("sha256").update(body).digest("hex");
          const file = resolve(
            project(ctx.cwd).dir,
            "report-" + digest.slice(0, 20) + ".txt",
          );
          try {
            await writeFile(file, body, { flag: "wx", mode: 0o600 }).catch(
              (error) => {
                if (error.code !== "EEXIST") throw error;
              },
            );
            footer = "完整报告 · " + file;
          } catch {
            footer = "本地报告写入失败，可再次运行 /report。";
          }
          const textures = (item.exports ?? []).map(clean);
          footer = [footer, ...textures].join("\n");
        }
        ctx.ui.notify([body, footer].filter(Boolean).join("\n"), "info");
      } catch (e) {
        ctx.ui.notify(explain(e), "warning");
      }
    },
  });
  async function submit(
    ctx: ExtensionContext,
    prompt: string,
    delay: number,
    check: boolean,
    options: Record<string, string> = {},
  ) {
    try {
      const { item } = await request(ctx.cwd, {
        ...options,
        op: "submit",
        id: randomUUID(),
        prompt,
        delay,
        check,
      });
      ctx.ui.notify(
        "已交给后台 " +
          item.id.slice(0, 8) +
          (item.profile
            ? " · " + item.profile.name + " / " + item.profile.selected
            : "") +
          " · 可关闭终端，稍后 /report 查看。",
        "info",
      );
      await refresh(ctx);
    } catch (e) {
      ctx.ui.notify(explain(e), "error");
    }
  }
  pi.registerCommand("gpu-grab", {
    description: "启动本地预设并抓帧 · /gpu-grab 预设名",
    handler: async (args, ctx) => {
      const preset = args.trim();
      if (!preset) return ctx.ui.notify("用法 /gpu-grab 预设名", "info");
      await submit(ctx, "RenderDoc · " + preset, 0, false, { preset });
    },
  });
  pi.registerCommand("gpu-export", {
    description: "本地导出版本绑定的 GPU 诊断，供 V3 工程任务参考",
    handler: async (args, ctx) => {
      const m = /^([a-f0-9-]+)\s+--source\s+(?:"([^"]+)"|(\S+))\s+--revision\s+([a-fA-F0-9]{7,40})$/.exec(args.trim());
      if (!m)
        return ctx.ui.notify(
          '用法 /gpu-export 编号 --source "仓库根目录" --revision 抓帧提交前缀',
          "info",
        );
      try {
        const { item } = await request(ctx.cwd, {
          op: "gpu-export",
          id: m[1],
          source: resolve(ctx.cwd, m[2] ?? m[3]),
          revision: m[4],
        });
        const file = resolve(project(ctx.cwd).dir, "gpu-" + randomUUID() + ".json");
        try {
          await writeFile(file, JSON.stringify(item), { flag: "wx", mode: 0o600 });
        } catch {
          return ctx.ui.notify("本地诊断文件写入失败。", "error");
        }
        ctx.ui.notify(
          "仅供诊断，版本来自用户声明，符号命中不证明因果。包含相对源码路径，请在授权分享前检查。\n" + clean(file),
          "info",
        );
      } catch (e) {
        ctx.ui.notify(explain(e), "warning");
      }
    },
  });
  pi.registerCommand("gpu-diff", {
    description: "比较两份本地回放摘要",
    handler: async (args, ctx) => {
      const ids = args.trim().split(/\s+/);
      if (ids.length !== 2)
        return ctx.ui.notify("用法 /gpu-diff 编号A 编号B", "info");
      try {
        const { item } = await request(ctx.cwd, {
          op: "gpu-diff",
          left: ids[0],
          right: ids[1],
        });
        ctx.ui.notify(clean(item.result), "info");
      } catch (e) {
        ctx.ui.notify(explain(e), "warning");
      }
    },
  });
  pi.registerCommand("gpu-event", {
    description:
      "本地 EID 详查与导出 · /gpu-event 编号 EID [ps|vs|cs] [rt] [texture=ID] [buffer=ID] [source]",
    handler: async (args, ctx) => {
      const [capture, ...rest] = args.trim().split(/\s+/);
      if (!capture || !rest.length)
        return ctx.ui.notify(explain(Error("BAD_EVENT")), "info");
      await submit(ctx, "RenderDoc · E" + rest[0], 0, false, {
        profile: "graphics",
        capture,
        event: rest.join(" "),
      });
    },
  });
  pi.registerCommand("gpu", {
    description:
      "/gpu 文件.(rdc|gputrace|trace|atrc) [问题] · 附问题时使用 Astra 自主调查",
    handler: async (args, ctx) => {
      const text = args.trim();
      const extRe = "\\.(?:rdc|gputrace|trace|atrc)/?";
      const match = new RegExp(
        `^(?:"([^"]+${extRe})"|([^"\\s]+${extRe}))(?:\\s+([\\s\\S]+))?$`,
        "i",
      ).exec(text);
      const rawFile =
        match?.[1] ??
        match?.[2] ??
        (!text.includes('"') && new RegExp(extRe + "$", "i").test(text)
          ? text
          : "");
      const file = rawFile.replace(/[\\/]+$/, "");
      if (!file)
        return ctx.ui.notify(
          '用法 /gpu "路径.(rdc|gputrace|trace|atrc)" [问题]。无问题时仅本地回放/解析，附问题时用 Astra 分析结构化证据。',
          "info",
        );
      const path = resolve(ctx.cwd, file);
      if (match?.[3]) {
        let parsed;
        try {
          parsed = gpuOptions(match[3], ctx.cwd);
        } catch {
          return ctx.ui.notify(
            "用法 /gpu 文件.(rdc|gputrace|trace|atrc) [--engine unity|urp|hdrp|ue|opticks|custom|unknown] [--source 目录 [--revision SHA]] 问题",
            "warning",
          );
        }
        const { prompt, ...params } = parsed;
        return submit(ctx, prompt, 0, false, {
          ...params,
          profile: "graphics",
          investigate: path,
        });
      }
      const kind = /\.gputrace$/i.test(file)
        ? "Metal"
        : /\.trace$/i.test(file)
          ? "Instruments"
          : /\.atrc$/i.test(file)
            ? "MetalPerfTrace"
            : "RenderDoc";
      await submit(ctx, kind + " · GPU Capture", 0, false, { file: path });
    },
  });
  pi.registerCommand("bg", {
    description:
      "后台任务 · /bg [--capture 编号|文件.(rdc|gputrace|trace|atrc)] [--engine ...] [--source 目录 [--revision SHA]] [--profile 角色] [--model 模型] [--after 秒] 需求",
    handler: async (args, ctx) => {
      let text = args.trim();
      const options: Record<string, string> = {};
      while (text.startsWith("--")) {
        const match =
          /^--(profile|model|after|capture|engine|source|revision)\s+(?:"([^"]+)"|(\S+))\s+/.exec(
            text,
          );
        const val = match?.[2] ?? match?.[3];
        if (
          !match ||
          !val ||
          Object.hasOwn(options, match[1]) ||
          (match[1] === "after" && !/^\d+$/.test(val))
        )
          return ctx.ui.notify(
            '用法 /bg [--capture 编号|"路径.(rdc|gputrace|trace|atrc)"] [--engine ...] [--source 目录 [--revision SHA]] [--profile 角色] [--model 模型] [--after 秒] 需求。参考 /profiles。',
            "info",
          );
        options[match[1]] = val;
        text = text.slice(match[0].length);
      }
      const captureExt = /\.(?:rdc|gputrace|trace|atrc)[\\/]*$/i;
      if (options.capture && captureExt.test(options.capture)) {
        const filePath = resolve(
          ctx.cwd,
          options.capture.replace(/[\\/]+$/, ""),
        );
        if (options.source) options.source = resolve(ctx.cwd, options.source);
        const { after, capture: _drop, ...rest } = options;
        return submit(ctx, text, Number(after ?? 0), false, {
          ...rest,
          profile: rest.profile ?? "graphics",
          investigate: filePath,
        });
      }
      if (options.capture) options.profile ??= "graphics";
      const { after, ...choice } = options;
      await submit(ctx, text, Number(after ?? 0), false, choice);
    },
  });
  pi.registerCommand("bg-check", {
    description: "离线检查后台存活 · /bg-check 30",
    handler: async (args, ctx) => {
      const delay = Number(args.trim() || "30");
      await submit(ctx, "Durable Host 存活检查", delay, true);
    },
  });
}
