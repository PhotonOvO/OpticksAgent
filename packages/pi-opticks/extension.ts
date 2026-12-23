import { randomUUID } from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { request } from "./ipc.mjs";

type Row = {
  id: string;
  status: string;
  title: string;
  at: number;
  created: number;
  started?: number;
  model?: string;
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
      return "启动中";
    case "running":
      return "Astra 运行中 " + Math.max(0, seconds) + "s";
    case "done":
      return "已完成";
    default:
      return "失败 " + line(r.error ?? "");
  }
}
const label = (r: Row) =>
  r.id.slice(0, 8) + "  " + describe(r) + "  " + line(r.title);
function explain(e: unknown) {
  const code = e instanceof Error ? e.message : "";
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
  pi.registerCommand("report", {
    description: "查看指定任务或最新任务结果",
    handler: async (args, ctx) => {
      try {
        const { item } = await request(ctx.cwd, {
          op: "report",
          id: args.trim(),
        });
        ctx.ui.notify(
          [label(item), item.model, clean(item.result ?? "")]
            .filter(Boolean)
            .join("\n"),
          "info",
        );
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
  ) {
    try {
      const { item } = await request(ctx.cwd, {
        op: "submit",
        id: randomUUID(),
        prompt,
        delay,
        check,
      });
      ctx.ui.notify(
        "已交给后台 " +
          item.id.slice(0, 8) +
          " · 可关闭终端，稍后 /report 查看。",
        "info",
      );
      await refresh(ctx);
    } catch (e) {
      ctx.ui.notify(explain(e), "error");
    }
  }
  pi.registerCommand("bg", {
    description: "Astra 订阅后台问答 · /bg [--after 秒] 需求",
    handler: async (args, ctx) => {
      const parsed = /^(?:--after\s+(\d+)\s+)?([\s\S]+)$/.exec(args.trim());
      if (!parsed || parsed[2].startsWith("--after"))
        return ctx.ui.notify(
          "用法 /bg [--after 秒] 需求。仅发送这段文字，无工程文件访问权限。",
          "info",
        );
      await submit(ctx, parsed[2], Number(parsed[1] ?? 0), false);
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
