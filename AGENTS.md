# OpticksAgent — 固化规则

这些规则由靶场运行（MGIF Phase 1）逐次验证后固化。修改前先读 `docs/Architecture.md` 与 `docs/Acceptance.md`。

## 1. 模型与预算路由

- 允许的 Pi 模型只有两个，其它型号（含 `gemini/gemini-3.8-flash`）不得进入 plan 或运行时配置：
  - `deepseek/deepseek-v4-flash` — 免费，routine 与 engineering 通道的默认模型（含 review），也是降级兜底；
  - `gemini/gemini-4-neon` — 计量，仅在 owner 明确批准时用于 engineering/review，或作为战略通道的第二顺位；超过 `OPTICKS_PAID_BUDGET_USD` 即自动降级到 deepseek。
- 战略通道按 `gpt-6.3-astra`（Codex CLI，ChatGPT 配额内不计费）→ `gemini/gemini-4-neon` → `deepseek/deepseek-v4-flash` 依次尝试；Codex 返回配额/限流错误后进入冷却（`OPTICKS_CODEX_COOLDOWN_MS`，默认 30 分钟）并降级。
- 计量模型额度：网关当日该模型花费（`OPTICKS_PAID_MODEL_PATTERN`，默认 `gemini-4-neon`）达到 `OPTICKS_PAID_BUDGET_USD`（默认 30 USD）后自动降级到免费模型；网关不可达 fail-open。窗口用 `OPTICKS_BUDGET_SINCE/UNTIL`。
- 网关 `OPTICKS_GATEWAY_URL`（默认 `https://tokenapi.happyelements.net`，LiteLLM Enterprise，`/openapi.json` 列全部路径）；key 取 `OPTICKS_GATEWAY_KEY` 或 Pi `auth.json`（沙箱目录里是 `gemini`/`deepseek` 两个 provider 各存一份同一把 key）。
  - `GET /key/info` → `spend` / `max_budget` / `budget_duration` / `budget_reset_at`；
  - `GET /spend/logs?start_date=YYYY-MM-DD&end_date=YYYY-MM-DD` → 按天、按模型的美元花费，`end_date` 是**开区间**（单日窗口传次日），模型名带前缀（如 `vertex_ai/gemini-4-neon`），所以用子串匹配；
  - `/v1/responses` 的 `usage.cost` 是 `null`，只能查 `/spend/logs` 拿金额；
  - `/v1/models` 返回 60 个 provider 前缀 id（`deepseek/deepseek-v4-flash`、`gemini/gemini-4-neon` …）；沙箱 Pi 目录里用别名 `deepseek-v4-flash` / `gemini-4-neon`，由 `model-proxy.mjs` 改写成网关真名。
- 每次都把实际服务模型写进 REPLY 的 `usage.servedModel / requestedModel / routing`。

## 2. 提交规范

- 宿主提交遵循仓库自己的 Conventional Commits：`feat|fix|refactor|perf|chore|docs|test|build(scope): 英文祈使句`，正文说明改了什么与为什么。
- 提交信息**不得**出现任务编号（A108/A111…）、决策编号（D1/D5…）、阶段编号；这些只存在控制器状态与证据里。
- 提交信息来自 plan 的 `task.commit`（首行 subject + 空行 + 正文）；缺省时由 `title` 去掉编号生成 `feat: ...`。
- 提交作者默认 `PhotonOvO <photonovo@users.noreply.github.com>`，可用 `OPTICKS_GIT_NAME` / `OPTICKS_GIT_EMAIL` 覆盖。状态目录里 1:1 的原始提交（含编号）只作证据，交付前用 `format-patch` + 重写信息落地。

## 3. plan.json 规则

- `extend` 可在 owner 批准（新 approval hash）下放宽：`limits` 各类资源上限单调上调、`phases[].scope` 只增不减、`models` 改路由、`intent/design/constraints/future` 的提示性文字（无写权限）；不可缩小或删除。
- 评审/检查否决的候选提交（`state.tasks[].lastCandidate`）会带进下一次 Engineer 请求的 `previousAttempt`（sha / 文件列表 / 截断 diff），重试修复既有 diff 而不是从 base 重来；成功后清除。

- `constraints` 只写宿主/仓库能判定的硬约束，来源必须是仓库文档（AGENTS.md、roadmap、检查脚本）或 `plan.protected`。OpticksAgent 自身的机制限制（会话轮数、上下文预算、`violations` 语义、`additionalSources` 上限、工具链环境说明）写进 `design`，不要混进 `constraints`。
- `additionalSources` 只列小文件；`context + files + additionalSources` 总量必须低于 `maxContextBytes`。大实现文件（数百 KB 的 .cpp/.h）不进，让 Engineer 自己在 worktree 里读。
- 基线检查本来就通过的任务用 `decision: "required"` 强制产生真实改动与方案竞争；有真实红灯检查的任务用 `decision: "auto"`。
- 检查分级：任务级只放秒级静态检查（Engineer 可反复 `run_check` 自修）；全量构建与回归放阶段级 `phases[].checks`，因为每次门禁会重跑全部累计检查。
- 默认 limits：`calls 90 / seconds 86400 / repairs 1 / attempts 3 / runtimeRetries 5 / replans 2 / sessionTurns 160 / callSeconds 1800 / checkSeconds 3600 / maxContextBytes 180000`。
- `protected` 至少覆盖 Owner 域：`validation`、`tools`、`CMakeLists.txt`、`roadmap`、`AGENTS.md`、`AGENT.md`。
- 隔离 worktree 不含 submodule；需要外部资源或依赖缓存的检查通过 `environment.allow` 透传环境变量，命令本身用仓库外的受信 wrapper。

## 4. 运行约定（本机）

- 控制器跑在 WSL 的 Node 24 上；Pi 沙箱目录用 `PI_CODING_AGENT_DIR=F:\Temp\opticks-agent`（只注册上述两个模型 provider），`model-proxy.mjs` 监听 8787 把 `deepseek-v4-flash` / `gemini-4-neon` 改写成网关注册名。
- 检查命令 argv 无 shell、cwd 为候选 worktree；Windows 工具链通过仓库外 wrapper（`F:\Temp\opticks-agent\mgif-case.cmd`）进入 VS 环境，并用 `GIT_DIR` 把隔离 worktree 的 Linux `.git` 指针转成 Windows 路径。
- 每次运行用新的状态目录；失败的运行保留作证据，不复用。
