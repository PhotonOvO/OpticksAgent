# OpticksAgent 架构

## Pi Native TUI

![Pi TUI 与 Durable Host](OpticksAgent.svg)

[本地包](../packages/pi-opticks) 按工作树连接独立的后台进程。扩展只负责提交、查询和展示。宿主通过本地 IPC 接收请求，按请求 ID 去重，使用单写者锁和 Pi Durable 的 SQLite 存储。操作系统进程与终端分离，任务暂停等待由 Durable 管理。

| 文件 | 主要职责 |
| --- | --- |
| extension.ts | 注册 /profiles、/bg、/bg-check、/tasks、/report、/trace 和 /gpu 系列命令，重新连接后展示摘要 |
| ipc.mjs | 工作树定位、宿主启动、命名管道或 Unix 域套接字通信 |
| host.mjs | 写入互斥、串行处理请求、空闲退出 |
| durable.mjs | 订阅认证、任务调度、会话、结果查询和轨迹投影 |
| profiles.mjs / skills | 组合通用与领域技能，冻结角色、工具清单和指令版本 |
| routing.mjs | 注册 Pi 网关模型，检查显式授权及预算，保留路由原因 |

### Graphics Tools

Pi 扩展将 /gpu 的本地路径相对于当前 cwd 解析，Host 校验格式（单文件 `.rdc`/`.atrc` 或目录包 `.gputrace`/`.trace`）并记录文件大小、修改时间和实际路径。opticks.dispatch 的回放分支在事务外执行，完成后将有界摘要及 SHA-256 作为 Durable 任务结果提交。graphics/index.mjs 负责适配器选择、同一 Host 串行回放、指纹校验、报告与 Pi Tools。graphics/renderdoc.mjs 负责 Windows rdc-cli，graphics/metal.mjs 负责 macOS gpudebug（`.gputrace`），graphics/xctrace.mjs 负责 macOS Xcode Instruments（`.trace`），graphics/metalperftrace.mjs 负责 macOS metalperftrace（`.atrc`）。新增适配器时按扩展名登记，返回相同帧摘要，并保留设备特有指标的来源和单位。

/bg --capture 在当前工作树按唯一前缀寻找已完成的回放，将摘要复制到新会话的 opticks.frame 文档。该 graphics 会话获得八个只读工具和 frame-analysis 技能，仅能读取快照。任务恢复时读取已提交摘要，未提交的回放可能重新执行。外部进程和 GPU 状态不随 Durable 事务保存。

带问题的 /gpu 通过同一个 opticks.dispatch 完成初始回放，原子提交帧摘要、调查文档与模型请求。只有该会话额外获得 capture_investigate 和 gpu-investigation 技能。graphics/investigation.mjs 将文件指纹、路径、检查额度和导出路径保留在当前会话的私有 Durable 文档中。模型只传 EID 与纹理 ID。Host 对重新打开的文件核对大小、修改时间和 SHA-256，纹理仅允许来自选中事件的描述符或关联 Pass 附件。重复检查复用已有结果。中断后同一工具任务可以重新执行未完成的回放，因此可能留下额外的本地导出文件。每个会话最多四组不同的检查。

graphics/event.mjs 校验 EID 和导出选项，按指定事件读取反射、绑定和调用次数。graphics/capture.mjs 处理本地预设和帧结构对比。/gpu-grab 只允许用户指定预设名，Host 保存配置指纹，首次启动前独占创建任务目录，完成后记录抓帧文件。恢复时若没有完成记录则报告中断，避免重复启动程序。/gpu-event 与 /gpu-diff 读取已有任务的证据，事件导出的文件和路径从模型会话剔除。

后台分析和以下 V3 工程任务是独立的执行路径。V3 仍负责工作树隔离、验收与集成。

两条路径可以通过[诊断文件](GraphicsWorkflow.md)显式传递信息。`graphics/diagnostic.mjs` 从已完成的 Durable 快照筛选事件、绑定、资源依赖和相对源码位置。`attach` 将它嵌入待审批阶段，`parsePlan` 校验声明的提交等于基线。阶段内的模型可读这些线索，控制器不据此生成命令、写权限或通过结论。

## V3 工程控制器

## 代码边界

| 模块 | 持有的职责 |
|---|---|
| src/domain.ts | Zod 合同、图校验、候选排序、否决规则、写入边界（`WriteGrant`/保护区/模块域）、受控 replan 校验和运行故障分类 |
| src/controller.ts | 确定性调度、预算预扣、原生 Agent 会话、取证、验收、修复、Git 集成恢复和受控 replan |
| src/runtime/pi.ts | Pi Coding Agent SDK 会话：Engineer 原生工具会话（read/edit/write/grep/run_check/request_decision）与 Pi Extension 实时写拦截；审查和旧式单轮兼容 |
| src/runtime/codex.ts | 按模型路由到 Codex CLI。工程师需要隔离工作树，其他角色只读。校验 JSONL 和最终结构化结果 |
| src/runtime/live.ts | 将角色绑定到通道。替换终端时保持 Request / Reply 边界 |
| src/routing.ts | 预算感知路由：Codex 配额失败冷却、网关 `/spend/logs` 查询计量模型当日花费、超过上限降级到免费 Pi 模型，并在 usage 里记录实际服务模型 |
| src/knowledge.ts | 结构化经验：带适用条件的决策/失败 Markdown、写出与按任务过滤 |
| src/store.ts | node:sqlite、单写者、事件链、撤销影响（下游仅重验）、计划演化校验和追加授权 |
| src/workspace.ts | 隔离副本（独立或共享对象库）、复用 Worktree、写入边界终审、环境变量构建、命令超时和 Git 引用更新 |
| src/cli.ts | 人工入口、审阅与交付；`status` 摘要含 `repairs`（`resolved` 标记已解决）与 `stopped`（最后停止状态与原因） |
| src/benchmark.ts | 阶段累计测量、外部采集器与基线输入锁定、可选设备互斥、原始证据复算 |
| src/verification | 有界图片解码、固定条件的帧时间及画质对比、离线候选排序 |
| src/vision 和 src/shader | [图像序列诊断](Vision.md)、授权的视觉复核与 [SPIR-V 检查](Shader.md)。诊断仅提供线索 |
| src/devices | [设备选择、执行机队列和产物检查](Devices.md)。候选须在执行机上独立准备 |
| src/qa.ts 和 src/trials.ts | [测试向量、外部驱动与并行试验](QAAndTrials.md)。不同实现各有工作区、预算和证据，设备测量串行 |
| src/research | [带来源的经验、文献研究和原型草案](Research.md)。研究审批与工程授权分开 |
| src/supervisor.ts | 可选前台守护进程，核查写锁、授权、预算及恢复点，在可安全恢复时有界重启 |

Pi 提供会话、工具和供应商接入，TypeScript 控制器持有跨会话状态。V3 CLI 独立运行，不依赖后台宿主。默认只对同一任务运行一个实施会话。方案竞争发生在同一问题的设计空间内。

## 执行顺序

```mermaid
flowchart TD
 A[已授权清单] --> B[查找就绪任务]
 B --> C{外部条件}
 C -->|缺少| D[登记延期并选其他任务]
 D --> B
 C -->|具备| E[Engineer 在 Worktree 多轮使用工具]
 E --> F{主动举手 request_decision}
 F -->|决策| G[提交候选与权衡]
 F -->|replan| R[受控插入前置子任务]
 R --> B
 F -->|常规改动| J[宿主 Git diff 终审并提交]
 G --> H[Codex 只读探索 Worktree 并比较方案]
 H -->|补充材料| I[按白名单读取同一提交]
 I --> H
 H -->|采纳| J2[Engineer 按采纳方案实现]
 H -->|无法决定| D
 J2 --> J
 J --> K[宿主验证和独立审查]
 K -->|失败| L[记录结构化教训并有限重试]
 L --> B
 K -->|通过| M[更新隔离集成引用]
 M --> N{阶段任务全部完成}
 N -->|否| B
 N -->|是| O[重跑累计检查与阶段审查]
 O -->|下一阶段已授权| B
 O -->|最后阶段通过| P[可导出补丁]
```

没有就绪任务时停止调度，等待外部条件、人工补充或新的授权。普通任务如果原有验收已经通过，直接记录基线证据。要求决策或被撤销影响的任务仍需产生实际修改。默认只对失败的累计检查尝试一次修复，范围为当前阶段最后一次集成所对应的任务，追加失败的检查并重跑。禁止扩大写入集合。阶段审查明确拒绝时保留失败。

## 原生实施会话与写权限护栏

Engineer 会话在临时隔离 Worktree 内运行，可调用 `read` / `grep` 探索、`edit` / `write` 局部修改、`run_check` 执行本任务验收命令并自修，直到最终返回 `{kind:"done"}` 或通过 `request_decision` 提交决策/`replan` 提案。若提交提案，控制器丢弃试探性改动并重新从基线 Worktree 开始。

写入边界由两层锁定：

1. **Pi Extension 实时拦截**：`tool_call` 钩子在任何 `write`/`edit` 执行前校验目标路径，越界立即阻断并返回原因。
2. **宿主 Git diff 终审**：会话结束后控制器扫描 `git diff` 与未跟踪文件，逐路径复核同一写入边界后才允许提交，并在提交后校验工作树干净。

允许写入的路径 = 任务显式 `files` ∪ 阶段 `scope` 模块目录内的业务文件。保护区（默认 `.git`、`.github/**`、`package.json`、锁文件、`tsconfig.json`、`plan.json` 等，可叠加 `protected` 配置与校验命令引用的验收测试输入）始终只读，`parsePlan` 阶段即拒绝把任务显式 `files` 指向保护区。

## 经验、复议与运行故障

- **运行故障**（网络、格式/JSON 解析、超时、传输）：触发独立重试，受 `limits.runtimeRetries` 限制，只写 `FAULT` 事件，不增加工程重试次数，也不进入经验库。
- **工程失败**（检查不通过、审查拒绝、回归）：记入 `limits.attempts` 并生成结构化教训。
- **结构化经验**：决策与失败分别写成带 frontmatter（任务、阶段、适用文件/模块目录、证据对象）和“适用条件”章节的 Markdown，落在 `<state>/knowledge/decisions/` 与 `<state>/knowledge/lessons/`；请求只附带与当前任务文件/阶段相关的最多五条。
- **撤销后下游**：决策被撤销时原任务必须重做；已 `DONE` 的下游任务标记为仅重验，若在原集成头上任务验收通过即恢复 `DONE`，不重复实现。

## 清单约定

- `intent` 记录目标，`design` 记录你经过调研后的设计及理由，`constraints` 是硬约束，`future` 用于提示未来演进。自然语言约束依赖模型理解，关键要求须落成可失败的检查。
- `phases[].authorized` 控制阶段准入。任务 ID 全局唯一，依赖允许同阶段乱序声明，禁止环和依赖未来阶段。每个任务和阶段至少提供一条受信任的 argv 命令。命令通过独立进程运行，工作目录为候选工作树，不经 shell。
- `phases[].scope` 声明该阶段允许自由重构和新建文件的模块目录；任务 `files` 仍可显式限定文件，`files` 与 `scope` 至少提供一项。
- `protected` 追加保护区 glob/目录模式。`environment.groups` 选择环境变量组（`base`/`path`/`locale`/`temp`，默认四组共 10 个变量），`environment.allow` 显式透传额外变量名；不在声明内的宿主环境变量不会传给校验命令。
- `repository` 为 `isolated`（默认，`--no-local` 完整副本）或 `shared`（本地大仓共享对象库，通过 Git alternates 复用）。临时 Worktree 槽位在多次尝试间复用。
- `files` 限定可创建或替换的 UTF-8 文件。`commit` 可选，给出宿主提交信息（首行 conventional commit 主题，其余行作为正文）；省略时控制器从 `title` 去掉任务编号后生成 `feat: ...`。任务、决策和阶段编号只保存在控制器状态与证据里，不写进提交消息。提交身份默认 `OpticksAgent <agent@localhost>`，可用 `OPTICKS_GIT_NAME` / `OPTICKS_GIT_EMAIL` 覆盖（例如改成仓库所有者的 GitHub 身份）。`context` 随首次请求发送。`additionalSources` 只有决策者要求取证时读取，最多两轮，记录内容与哈希。`external` 是前置探测命令，非零退出会延期。`decision` 可选 auto 或 required。
- `limits.calls` 按控制器逻辑请求预扣，失败不退款。一次 Pi 会话可能有多个底层模型回合。用量按通道实际返回记录，不能当作精确 token 或金额硬上限。`seconds` 是运行期限，`attempts` 限制单任务失败重试，`runtimeRetries` 限制运行故障重试，`repairs` 限制每阶段的回归修复，`replans` 限制受控计划拆分次数，`sessionTurns` 限制单次原生会话轮数。单次调用、命令和输入大小另有限制。
- 默认路由为 DeepSeek Flash 处理常规改动，Gemini 处理采纳后的实现、重试和独立复审；战略通道（关键取舍与阶段审查）默认由 `models.strategic` 指定的 Pi Gemini 模型承担，只有写 `gpt-6.3-astra` 时才走 Codex CLI。路由按预算降级：Codex 配额/限流错误后冷却并改用计量 Pi 模型，计量模型当日花费超过 `OPTICKS_PAID_BUDGET_USD`（默认 30 USD）后改用免费 Pi 模型 `deepseek/deepseek-v4-flash`；`OPTICKS_GATEWAY_URL`、`OPTICKS_BUDGET_SINCE/UNTIL`、`OPTICKS_CODEX_COOLDOWN_MS` 可覆盖窗口与冷却。任务间不并发竞跑。底层适配器接口可以替换，目前由代码定义路由。

## 目标冻结与受控 replan

所有者批准的 Phase 目标与验收命令集合冻结。Engineer 在遇到前置阻塞或重大架构分歧时可返回 `replan` 提案，控制器校验后才应用：

- 目标只能是当前活跃 Phase；只允许追加新任务，不改写既有任务定义，不删除任何阶段或任务验收命令；
- 新任务 `files` 必须位于该 Phase 的 `scope` 模块目录内，且不得触碰保护区或校验输入；
- 新任务依赖不得指向未来阶段或形成环；控制器自动把新任务设为受阻任务的前置依赖；
- 应用次数受 `limits.replans` 限制，并写入 `replan` 记录；`verify` 通过重放批准清单 + replan 记录校验当前计划确为批准的合法演化，`extend` 扩展授权时会保留已插入任务。

## 可复查的决定

实施方一次提出 2–3 个候选，每个包含设计、取舍、回退方法、违反项和六维分数。默认权重依次为阶段收益 25、用户设计一致性 25、后续兼容 20、正确性证据 15、可撤销性 10、成本效率 5。每维 0–5 分，未知按 0 与 5 分别计算下界与上界。控制器拒绝已标注硬冲突的选项。评分用于辅助排序，Codex 在隔离 Worktree 中可自主读取源码和调用链，并可结合全局目标选择其他有效方案，且须交代每个落选项的理由。分数来自模型判断，无法证明全局最优。

决策保留选项、选择理由、风险、复查条件、原始提交和实现提交，并写出对应 Markdown 记录。审查者看到具体候选差异、被选方案和测试输出，只有两个布尔值 approve 和 conforms 同时为真才通过。每次请求附带与当前任务相关的结构化经验，完整证据按事件对象查询。撤销会使显式依赖链失效，保留无关提交，重新验收有关阶段，下游已完成后仅需重验即可恢复。当前不自动发现未声明的隐式依赖。

## 运行目录与恢复

`run.sqlite` 存放当前状态和事件索引。`writer.sqlite` 的写事务用于排他运行，进程异常终止后由 SQLite 释放。`objects/<sha256>` 保存证据与状态摘要，事件引用前序哈希。`repository` 保存独立 Git 副本（或共享对象库副本），`worktree` 是可复用的隔离 Worktree 槽位，`refs/opticks/integration` 指向当前集成提交。`knowledge/` 保存结构化决策与教训 Markdown。每次候选审查后先持久化 PREPARED，再按旧值更新引用，最后写入 INTEGRATED。恢复时若引用已经指向候选，则只补记集成结果。未进入 PREPARED 的模型请求可能重做，已扣预算不会重置。

`verify` 会遍历证据对象、事件链、最新状态、计划的合法演化、集成引用和已接受阶段的检查清单。它可发现意外损坏，无法防止有权重写整套数据库和对象的管理员伪造历史。它也不会重新执行验收。
