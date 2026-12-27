# OpticksAgent

在 Pi TUI 中提交独立后台任务，关闭终端后由本地 Pi Durable Host 继续执行。回到同一工作树打开 Pi，即可查看任务进度和回答。

## Pi TUI 快速开始

需要 Node.js 24 和已安装的 Pi。在仓库根目录安装本地扩展依赖，第一次进入时由你决定是否信任项目。

~~~powershell
npm ci --prefix packages/pi-opticks --omit=dev --ignore-scripts
pi
~~~

在 Pi 中输入 `/bg-check 30` 可离线检查后台存活。收到提交提示后关闭终端，重新打开 Pi，用 `/tasks` 查看进度，或用 `/report` 查看最新结果。

通过 `/login openai` 授权 ChatGPT 套餐后，可以使用 `/bg 给出排查 TAA 拖影的三个对照实验`。默认使用 GPT-6.3 Astra。用 `/profiles` 查看角色，`/bg --profile graphics 分析 TAA 拖影的可能原因` 提交图形分析，`/trace` 回看执行轨迹。详见[模型路由与工具权限](packages/pi-opticks/README.md)。工程文件修改、构建和独立验收仍由下方的 V3 CLI 承担。

在 Windows 的 Pi TUI 输入 `/gpu frame.rdc 这帧最慢的操作是什么？检查相关绘制和纹理`，Astra 会在后台选择事件并调查。只想本地查看时用 `/gpu frame.rdc` 本地回放可信的 RenderDoc 文件。查看[准备环境、读取报告与向模型提问](packages/pi-opticks/README.md#renderdoc)。

<p align="center"><img src="docs/OpticksAgent.svg" width="520" alt="OpticksAgent 的 Pi 原生终端、后台宿主、模型与持久化架构"></p>

[使用指南](packages/pi-opticks/README.md) · [验收记录](packages/pi-opticks/Acceptance.md) · [架构说明](docs/Architecture.md)

## V3 工程控制器

从一份已经讨论过的任务清单出发，控制器按依赖执行，遇到设计分歧时比较候选方案，保留落选理由。阶段通过后，若下一阶段已授权，自动继续。

控制器版本为 **3.0.0-alpha.2**，使用独立的 npm 依赖和运行目录。Pi SDK 与可选 Codex CLI 执行已批准的计划。工程源目录只读，候选保留在隔离的 Git 仓库中。TUI 的任务库和控制器的 Journal 各自独立。

从 [GPU 诊断到工程验收](docs/GraphicsWorkflow.md) 介绍了如何用 `/gpu-export` 和 `attach` 将帧线索交给已授权的工程任务，如何用独立采集器和锁定的[帧耗时与画质策略](docs/VisualMetrics.md)验收，并[比较多个候选](docs/Experiments.md)。长期运行可选用[进程守护](docs/Supervisor.md)和[保守费用路由](docs/StrictRouting.md)。这些功能均需显式启用。

| 任务 | 操作指南 |
| --- | --- |
| 找到异常帧和像素，检查资源绑定和指令来源 | [多帧、HDR 与视觉复核](docs/Vision.md) · [SPIR-V 离线诊断](docs/Shader.md) |
| 在独立工程验证修改，比较不同实现 | [设备调度与 Opticks 示例](docs/Devices.md) · [独立 QA 和并行候选](docs/QAAndTrials.md) |
| 使用已复验的历史结果，从论文摘录提出可测试的原型 | [研究与经验库](docs/Research.md) |
| 复查哪些用例跑过、哪些仍需真机 | [验收记录](docs/Acceptance.md) |

### 工程执行能力

- **原生 Coding Agent 会话**：Engineer 在隔离 Worktree 内使用 `read` / `edit` / `write` / `grep` / `run_check` + `request_decision` 多轮探索、局部编辑并自主跑验收检查自修，直到通过或主动举手。
- **双重写权限护栏**：Phase 级 `scope` 模块目录允许业务代码重构与新建文件；验收测试、构建/策略配置等保护区由 Pi Extension 实时拦截，宿主 `git diff` 终审再次校验每个变更路径。
- **按预算降级的模型路由**。战略通道依次尝试 Codex、Gemini Neon 和 DeepSeek Flash。Codex 限流后进入冷却。计量模型的当日网关花费达到 `OPTICKS_PAID_BUDGET_USD`（默认 30）时改用 `deepseek/deepseek-v4-flash`。降级结果记录在 REPLY 的 `usage.servedModel / requestedModel / routing`。网关不可达时默认保持计量模型可用，保守模式跳过计量模型。
- **只读审查**。计划写 `gpt-6.3-astra` 时，Judge 与 Phase 审查以 Codex CLI `--sandbox read-only` 在隔离 Worktree 内运行并输出结构化结果。写 `gemini/gemini-4-neon` 时同一角色由 Pi 单轮会话承担，不下发工具。
- **目标冻结、计划可演进**：Phase 目标与验收命令冻结；受阻时可通过受控 `replan` 插入前置子任务，控制器校验无环、不删验收、不越模块边界。
- **结构化经验**：区分运行故障（网络/格式/超时独立重试，不污染经验库）与工程教训；决策与失败沉淀为带适用条件的 Markdown（`knowledge/decisions`、`knowledge/lessons`）；撤销后下游仅重验通过即可恢复 `DONE`。
- **本地大仓与环境**：`repository: "shared"` 复用源仓库共享对象库，临时 Worktree 槽位复用；`environment` 显式声明环境变量组与白名单，不再硬编码固定列表。

固化运行规则见 [AGENTS.md](AGENTS.md)。

## 先跑离线演示

在解压后的项目目录执行以下命令。需要 Node.js 24、npm 和 Git。首次安装需要访问 npm 或已有缓存。

```bash
npm ci
npm test
npm run demo -- --keep
```

最后一条命令打印临时目录。示例在其中创建 `source`、`plan.json` 和 `run`。去掉 `--keep` 时，演示成功后自动清理。演示使用固定回复，实际运行 Git、验收命令、SQLite、证据校验和两阶段调度。测试还通过本地 SSE 服务运行实际 Pi SDK，并用替身进程测试 Codex 参数和 JSONL。**离线 COMPLETE 不代表真实模型已通过验收。**

将下面的 RUN 改成输出目录下的 run。后续命令采用 Bash 写法，可直接用实际路径替换变量。

```bash
RUN=/tmp/opticks-demo-xxxx/run
node dist/cli.js status --state "$RUN"
node dist/cli.js decisions --state "$RUN"
node dist/cli.js lessons --state "$RUN"
node dist/cli.js impact --state "$RUN" --id D1
node dist/cli.js verify --state "$RUN"
node dist/cli.js events --state "$RUN"
node dist/cli.js export --state "$RUN" > result.patch
```

在源项目根目录用 `git apply --check /绝对路径/result.patch` 检查可应用性。导出只允许已通过所有阶段且证据完整的运行。程序不会自动覆盖当前分支，也不会推送。

## 只读进度看板

`dashboard` 子命令随 CLI 分发，直接只读状态目录的 `run.sqlite` 与 `objects/`，不写 state，也不需要 Python 或额外服务。页面资产（`endfield.css` 与 `Saira.ttf`）位于包内 `assets/dashboard/`，字体许可见 `Saira-OFL.txt`。

```bash
node dist/cli.js dashboard --state "$RUN" --port 8768 --host 0.0.0.0 --interval 2
node dist/cli.js dashboard --state "$RUN" --once panel.html
```

页面每 2 秒只替换 `[data-live]` 区块，保留展开状态、滚动位置与文字选区，可暂停刷新和切换深浅主题；页面隐藏时不请求。`--once` 导出内联字体的单文件离线快照。用 `--token`（或 `OPTICKS_DASH_TOKEN`）可要求 `?t=<token>` 或 HttpOnly cookie，默认仅按给定 `--host` 暴露，局域网共享时请自行限制访问。面板展示任务进度、当前动态、下一步、设计决策、自动检查、事件时间线、经验，以及按模型聚合的 token 用量与费用估算（`gpt-6.3-astra` 按 API 标准价估算，`gemini/gemini-4-neon` 按价目表，`deepseek/*` 仅统计用量）。

## 准备真实运行

**先评估执行权限。** Git 副本保护原工作树，无法隔离宿主系统。验收命令和测试加载的候选代码具有宿主用户的权限。请在低权限、无敏感凭据的隔离环境运行受信任的项目和检查。只向模型开放允许外发的代码。状态目录含明文源码、模型输入输出、测试日志和仓库副本，避免同步到公共空间。

1. 运行 `node examples/demo.mjs --prepare` 可生成一份带真实基线提交的示例清单，且不会调用模型。自己的项目请将 `base` 设为已提交的完整 Git SHA-1，配置项目实际文件和验收命令。未提交的改动不会进入运行。
2. 在 Pi 本地配置 `deepseek/deepseek-v4-flash` 和经批准的 `gemini/gemini-4-neon`。通过已登录的 Codex CLI 访问 GPT。V3 计划只接受这两个 Pi 标识。旧计划如使用了其他名称，请保留原运行目录，在新计划中修正并重新审批。
3. 阅读规范化后的清单和所有命令，核对只读上下文、写入范围、阶段授权、预算和仓库路径，再使用其 approval。哈希确认绑定清单和仓库路径，不提供身份签名。

```bash
REPO=/path/to/project
PLAN=/path/to/plan.json
RUN=/path/outside/project/run-001
node dist/cli.js doctor --repo "$REPO" --plan "$PLAN"
node dist/cli.js plan --repo "$REPO" --plan "$PLAN"
node dist/cli.js run --repo "$REPO" --plan "$PLAN" --state "$RUN" --approve <HASH> --watch
```

把 `<HASH>` 整体替换为上一步的 approval。`doctor` 只检查本地 Pi 目录和 CLI 版本，不验证账号权益。清单的 `phases[].scope` 声明该阶段可自由重构/新建文件的模块目录，`protected` 追加保护区模式，`environment` 声明校验命令可继承的环境变量组（`base`/`path`/`locale`/`temp`）与显式白名单 `allow`，`repository: "shared"` 可让隔离仓库共享源仓库对象库以适配本地大仓。`run` 和 `resume` 会产生真实调用。建议先用小工程验证路由、调用费用和权限。若只准备了初步想法，可先用以下独立命令生成问题和草案，多轮时把上次结果与自己的补充写入 brief。该命令会调用一次 Pi 会话，不修改工程，也不启动执行。草案需人工整理为有效清单并确认。

```bash
node dist/cli.js research --live --input brief.md --model deepseek/deepseek-v4-flash > draft.json
```

## 复查、推翻和续跑

```bash
node dist/cli.js pause --state "$RUN"
node dist/cli.js decisions --state "$RUN"
node dist/cli.js impact --state "$RUN" --id D1
node dist/cli.js revoke --state "$RUN" --id D1 --reason "原方案遗漏了下一阶段的兼容条件"
node dist/cli.js resume --state "$RUN" --watch
```

暂停在下一个调度或调用检查点生效。待当前写入进程退出后再撤销。旧决定和提交留档，受影响任务回到就绪，后续阶段重新验收。重新实现从当前集成提交开始，旧改动需要通过新提交修正。离线演示禁止切换到 live 续跑，自动化测试包含离线撤销后的二次实现。

| 状态 | 行为与处理 |
|---|---|
| COMPLETE | 全部阶段通过。先 verify，再 export |
| PARTIAL_DEFERRED | 查看 status。外部条件恢复后 resume，带 --watch 时约每分钟复查等待条件 |
| WAIT_DECISION / EXHAUSTED | 这是任务状态。查看失败记录后可执行 `retry --state DIR --id TASK --reason "新依据"`，然后 resume |
| GATE_FAILED | 复查阶段测试或审查结果。修复环境后可 resume。需要改变既有决定时先 impact 和 revoke |
| WAIT_AUTHORIZATION / CALL_LIMIT / TIME_LIMIT | 生成更新后的清单，重新 plan 取得新哈希，再执行 `extend --state DIR --plan updated.json --approve HASH` 和 resume。只接受新增阶段授权或增加总调用数和总秒数；已通过 replan 插入的任务会被保留 |
| PAUSED | 执行 resume。总时限从首次授权开始，暂停期间继续计算 |

运行完成的退出码为 0，有待处理项为 2，命令错误为 1。`verify` 成功说明当前日志和已接受的阶段证据一致，是否完成仍需看 status。详见 [架构说明](docs/Architecture.md) 和 [验收与后续清单](docs/Acceptance.md)。
