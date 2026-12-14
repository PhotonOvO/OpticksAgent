# MGIP Agent v2 架构定稿：Pi-Native 角色体系、QA 驱动收敛与 HTML 进度面板

> **文档状态**：设计定稿，Phase 1–5 代码已落地。Phase 1：`tools/agent/roles/`、`tools/agent/mgip_policy/`、`tools/agent/pi.py`；Phase 2：`tools/agent/dashboard.py`；Phase 3：`tools/agent/policy.py` + `test.agent.cases` 受控测试入口 + QA Red-on-Base 闭环；Phase 4：`run_tier0_check` + 分层门禁/分诊/`CONTEST_TEST` 仲裁；Phase 5：`tools/agent/macro.py` Macro-loop、GC/退避/续跑与 TUI 入口。  
> **当前仓库现状**：v1 编排器 `tools/agent/orchestrator.py` 保留不动（既有测试与合同仍可用）；V2 由 `tools/agent/macro.py`、`policy.py`、`dashboard.py`、`pi.py`、`mgip_policy/` 组成。**验证边界**：V2 模块均通过确定性单测与 CLI smoke（stub 模型调用、临时 git 仓库），未在真实模型 + GPU/Windows 构建上跑过端到端 Goal 收敛。

---

## 1. 设计原则：底座回到 Pi，信任根留在确定性控制层

v2 的目标是支撑 MGIF 长任务清单（如 Phase 1 A101–A112 及后续跨后端重构）的**有界自主收敛（Bounded Autonomous Convergence）**，同时避免在 Python 中重复造一个 Pi。

### 分工边界
1. **交给 Pi 原生能力（不再自研）**：
   - Agent 多轮工具循环（`--mode json` / `--mode rpc` / TUI）；
   - 会话持久化、恢复与上下文压缩（`--session <path>` + 原生 Compaction）；
   - 基础代码工具（`--tools read,grep,find,ls,edit,write`）与自定义工具注册（`pi.registerTool()`）；
   - 声明式角色与领域知识（`tools/agent/roles/*.md` + `.pi/skills/*/SKILL.md`，直接复用仓库已有的 `renderdoc-debug`、`superluminal-perf` 及 `rdc_*`/`slp_*` 工具）；
   - 进程内实时工具拦截（Pi Extension `pi.on("tool_call", ...)`）；
   - 交互式 TUI 操控与现场审批（`.pi/extensions/mgip/`）。
2. **保留在模型之外的确定性控制层（信任根，复用 v1 资产）**：
   - 独立 `repo` clone、每次尝试 detached `worktree` 隔离、`clean()` 洁净断言（永不修改 Owner 主工作区）；
   - 四域权限的**进程外终审**（对真实 `git diff` 校验 `allowed_paths`、符号链接逃逸与域 2“只增不减”）；
   - 独立 Gate 预检（`gates.py`）、`tools/validation/*`、`seal_attempt / verify` SHA-256 封存与 Red-on-Base 判定；
   - 外层 Macro-loop 状态机（`goals.json`、Ledger/SQLite、故障分诊、反振荡与硬停机）。
3. **只读 HTML 可视化进度面板**：
   - 零前端构建依赖（单文件 Python stdlib + 内联 HTML），直接消费 Pi 原生 `session.jsonl` 与控制层 SQLite/Ledger，同时支持实时本地服务与离线静态 HTML 快照。

---

## 2. 两层闭环总体架构

```mermaid
flowchart TB
    subgraph UI["操控与观测层（同一份状态目录）"]
        TUI["Pi 交互式 TUI（/mgip 扩展）"]
        CLI["Windows/CLI 无人值守入口"]
        HTML["HTML 进度面板（实时服务 + 静态快照）"]
    end

    subgraph Macro["外层：Macro-loop 确定性收敛控制器（tools/agent/）"]
        G[Owner 冻结的 goals.json + Ledger/SQLite]
        EVAL{评估剩余目标 & 全局预算/振荡检查}
        PROMOTE[晋升 agent/集成分支 & 封存证据]
        T2[Tier 2 全量收敛门禁]
        TERM[终态: CONVERGED / PARTIAL_DEFERRED / HALTED]
    end

    subgraph PiRun["内层：Pi 原生子进程（按角色隔离会话与工具）"]
        QA["pi(qa) + mgip-policy"]
        ENG["pi(engineer) + mgip-policy"]
        REV["pi(reviewer) 独立新会话/只读"]
        INV["pi(investigator) 只读/诊断"]
    end

    TUI --> Macro
    CLI --> Macro
    Macro -.只读数据源: sqlite/ledger + *.session.jsonl.-> HTML

    G --> EVAL
    EVAL -->|全部达标| T2
    T2 -->|全绿| TERM
    T2 -->|出现回归| G
    EVAL -->|超预算/无进展/振荡| TERM
    EVAL -->|存在缺口| QA
    QA -->|全项满足| T2
    QA -->|FIX / TESTABILITY_PREP| ENG
    QA -->|TEST_ADD| CHECK_RED{确定性健康自检 + Red-on-Base}
    CHECK_RED -->|通过| REV
    REV -->|测试基线锁死| ENG
    ENG -->|通过 Tier 1| REV
    REV -->|代码审查通过| PROMOTE --> G
    ENG -->|失败/CONTEST_TEST/SPLIT| INV
    INV -->|代码修复/拆分/仲裁| Macro
    INV -->|BLOCKED_EXTERNAL -> Defer| G
    INV -->|GATE_DEFECT -> Halt| TERM
```

---

## 3. Pi-Native 角色与 Skill 组合

放弃 Python 函数定义角色和自建 Registry，完全对齐 Pi 的目录与启动参数：

- **Role（`tools/agent/roles/<role>.md`）**：声明角色职责、允许的工具集、默认 Skill、输出契约与回合/费用预算；运行时以 `--append-system-prompt` + `--tools` + `--model` 注入子 `pi` 进程。
- **Skill（`.pi/skills/<skill>/SKILL.md`）**：领域方法与证据规范，运行时用 `--no-skills --skill <path>` 精确按任务挂载，直接复用仓库现有 `renderdoc-debug`、`superluminal-perf`，逐步沉淀 `rhi-contract`、`vulkan-sync`、`d3d12-binding`、`metal4-lifetime`、`shader-abi`。
- **两种调用模式共存**：
  - **多轮调查模式**（默认用于复杂实现、调查与 QA 补测）：启用受控工具集 + `--mode json` + `--session <attempt>/<role>.session.jsonl`；
  - **单次快速路径**（用于极小文档/确定性替换任务）：仍可配置 `--no-tools` 单轮结构化输出，节省 token 与耗时。

### 精简 5 角色

| 角色 | 核心职责 | Pi 工具策略（受 `mgip-policy` 约束） | 会话隔离 |
|---|---|---|---|
| **QA** | 对照 `goals.json` 与实测证据盘点缺口、编写新增测试、生成下一步任务 | `read,grep,find,ls,write,edit`（仅域 2 白名单）+ `run_tier0_check` | 按 Goal/轮次独立 `.session.jsonl` |
| **Engineer** | 调查代码、完成产品实现或可测性准备、在 Tier 0 内迭代并通过验证 | `read,grep,find,ls,edit,write`（仅任务 `allowed_paths`）+ `run_tier0_check` | 任务内可延续，跨任务新建 `.session.jsonl` |
| **Reviewer** | 独立审查 Spec-to-Test 一致性、正确性、RHI 边界、生命周期、同步与 ABI | 严格只读：`read,grep,find,ls`（禁止 `write/edit/bash`） | **每次全新空 `.session.jsonl`**，不继承实现者/QA 历史 |
| **Investigator** | 故障分诊、根因定位（可挂载 `rdc_*` / `slp_*`）、`CONTEST_TEST` 仲裁 | 只读代码工具 + 诊断工具 + 读取门禁证据 | 每次独立 `.session.jsonl` |
| **Architect** | 跨模块公共 RHI 契约分析与超大目标前置拆解（按需触发） | 严格只读：`read,grep,find,ls` | 每次独立 `.session.jsonl` |

> **关键细节**：所有子 `pi` 进程默认**不暴露裸 `bash`**，编译与局部单测只能通过 `mgip-policy` 扩展注册的受控工具（如 `run_tier0_check`）调用 Owner 策略白名单内的命令，杜绝通过 shell 绕过文件写权限。

---

## 4. 四域权限边界与双重防线

### 四域划分

| 域 | 对应路径 / 资产 | 唯一写入方 | 硬性不变量 |
|---|---|---|---|
| **域 1：宪法与执行策略** | `validation/policies/*.json`、`validation/schemas/*`、`tools/agent/*`、`tools/validation/*`、`AGENTS.md`、`AGENT.md`、冻结的 `goals.json`、批准参考图哈希 | **仅 Owner** | 所有 Agent 绝对只读；防止任意命令执行、偷换参考图或篡改目标清单。 |
| **域 2：受控测试资产** | 白名单测试入口（如 `tests/render/agent_*.cpp` 或指定合同测试目录） | **仅 QA** | **只增不减**：禁止修改/删除既有测试、禁止放宽既有断言或棘轮上限；新增测试必须通过健康自检与 Red-on-Base。 |
| **域 3：产品源码** | `rhi/`、`render/`、`scene/`、`loader/`、`app/`、`shaders/`、`common/`、`docs/` 等 | **仅 Engineer** | 严格限定在任务合同 `allowed_paths` 内；`tests/` 与域 1 全程只读。 |
| **域 4：独立判定与封存** | `manifest.json`、检查 `result.json`、`review.json`、checkpoint refs | **确定性 Gate + 独立 Reviewer** | 任何 Agent 不得绕过、覆写或伪造确定性检查结果。 |

### 双重强制（防线不靠 Prompt 自觉）
有效权限永远取四重交集：`Owner Policy ∩ Task Contract ∩ Role Permissions ∩ Runtime Environment`：
1. **第一道防线（进程内实时拦截）**：子 `pi` 启动时强制带 `-ne -e tools/agent/mgip_policy/index.ts` 并通过只读合同环境变量/文件传入本次任务的域与 `allowed_paths`。`mgip-policy` 在 `pi.on("tool_call")` 中实时校验每次 `write`/`edit`（含路径规范化、防 `..` 与符号链接逃逸、域 2 仅允许创建白名单新文件），越权立即返回 `{ block: true, reason }`，同时记录到 policy 审计日志供 HTML 面板展示。
2. **第二道防线（进程外终审）**：子 `pi` 退出后，确定性控制层在 worktree 上检查真实 `git status` / `git diff`（路径范围、域 2 只增不减、无残留脏文件），再由控制层执行 `git commit` 与后续 Gate。

### 受控测试入口（QA 补测零修改 `policy.json`）
Owner 一次性在构建配置与 `validation/policies/*.json` 中固定一个聚合测试收录入口（如自动编入白名单目录下符合命名约定的测试文件）：
- QA 新增常规 C++/Python 验收测试无需触碰 `validation/policies/*.json`、`tools/validation/` 或核心 `CMakeLists.txt`；
- 确需新增特殊驱动脚本或更换批准参考图哈希时，QA 输出 `GATE_PROPOSAL`，挂起该 Goal 等待 Owner 确认（交互模式下可在 Pi TUI 直接弹窗审批），同时继续推进其他无依赖 Goal。

---

## 5. QA 驱动的三种任务类型与仲裁

QA 面对 `goals.json` 中尚未达标的条目，只生成以下三类标准任务（外加 `GATE_PROPOSAL`）：

1. **`FIX`（已有门禁/测试为红）**：已排除门禁/环境故障后，生成产品源码修复任务交 Engineer。
2. **`TEST_ADD` → 自动派生 `IMPLEMENT`（缺测试覆盖）**：
   - QA 在域 2 白名单新增测试；
   - 控制层执行**健康自检**（可编译、不超时、运行后 `clean()` 洁净、所有既有测试仍 PASS）；
   - 控制层执行 **Red-on-Base 证明**（在旧 `base` 上新测试必须明确 FAIL；若直接 PASS，由独立 Reviewer 复核是“已实现”还是“断言过弱”）；
   - 独立 Reviewer 审核 **Spec-to-Test Alignment**（断言忠实于 `goals.json`，不写死脆弱私有实现）；
   - 新测试 commit 锁死后，自动派生 `IMPLEMENT` 任务交 Engineer（域 2 切回只读）将新旧检查跑成全 Green。
3. **`TESTABILITY_PREP`（缺测试钩子/可观测信号）**：目标当前无法直接测试（如设备丢失注入点、swapchain rebuild 日志）时，QA 先派极小范围 `TESTABILITY_PREP` 任务给 Engineer（不改业务行为、全量既有门禁保持 PASS），晋升后再进入 `TEST_ADD (Red) -> IMPLEMENT (Green)`。
4. **`CONTEST_TEST` 防扯皮仲裁**：Engineer 无权改动 QA 锁定的测试；若认为锁定测试违反公共 RHI 契约或存在假红，可返回 `CONTEST_TEST`（附证据），由独立 **Investigator / Reviewer** 仲裁，确认测试缺陷才退回 QA 修订（受 `max_test_revisions` 上限限制）。

---

## 6. 长清单收敛控制（Macro-loop）

- **冻结的 `goals.json`**：每条 Goal 定义 `id`、`spec`、`dependencies`、`acceptance`、预算上限（任务数、测试修订次数、拆分深度）。
- **持久化 Project Ledger（`ledger.json` + `state.sqlite`）**：跨任务记录各 Goal 状态（`PENDING / IN_PROGRESS / SATISFIED / DEFERRED_EXTERNAL / WAITING_OWNER_GATE / FAILED`）、证据 SHA、集成分支 HEAD、已证伪路径（Negative Knowledge）与棘轮当前水位。
- **故障分诊**：失败先归类为 `CODE_DEFECT`（修复）、`SPLIT_REQUIRED / REPLAN_REQUIRED`（重拆）、`CONTEST_TEST`（仲裁）、`BLOCKED_EXTERNAL`（Defer 并继续推进其他项）、`GATE_DEFECT`（立即停机，禁止 Engineer 绕过）。
- **分层门禁**：
  - **Tier 0**（子 `pi` 内部通过受控工具调用）：增量构建 + 受影响目标 + 静态契约 + 关联单个/新增测试；
  - **Tier 1**（Task Checkpoint）：干净 worktree + 任务 `required_checks` + 锁定新测试 + 独立 Reviewer；
  - **Tier 2**（Milestone / 每 N 步 / 最终收敛）：全量 `build.project` 指纹 + 全套 regression + 绑定图像/事务/resize 检查。
- **反振荡与硬停机**：全部达标且过 Tier 2 → `CONVERGED`；剩余全为已记录证据的外部挂起/待审批 → `PARTIAL_DEFERRED`；达到全局时长/任务数/费用上限、连续 K 轮无进展（未完成新 Goal 且未降低棘轮）、或跨批次失败指纹振荡 → 强制 `HALTED`。
- **Git 集成**：通过 Tier 1 + Review 的提交只快进推进状态仓专用分支 `refs/agent/<milestone>`，永不直接改 Owner 主工作区或自动 push。

---

## 7. 无人值守长跑运维保障（面向 Phase 2 级通宵任务）

多条目长清单（如 Phase 2 A201–A210）会持续 4–12 小时、跨越数十个 attempt。除逻辑收敛外，控制层必须强制实施三项硬性运维保障：

### 7.1 证据与大构建产物分离（磁盘防爆 GC）
- **永久保留（体积极小）**：`manifest.json`、各检查 `result.json`、日志、PNG 截图、`review.json`、`*.session.jsonl`、`policy-audit.jsonl`、`ledger.json`；
- **封存/归档后即清理**：每个 attempt 在 `seal_attempt()` 完成校验或判定失败归档后，立即删除其 `work/` worktree 与临时构建目录（`build/`、`regress/`），避免数十次 MSVC Debug + PDB 写爆磁盘；
- **磁盘水位硬下限**：每次新 attempt 启动前检查状态盘剩余空间，低于阈值（默认 `20 GB`）自动协作暂停（`PAUSED_LOW_DISK`）并在 HTML 面板告警。

### 7.2 瞬态故障自愈与断点续跑（Watchdog + Auto-Resume）
- **瞬态错误指数退避**：模型 API 429/5xx/网络抖动/超时与代码缺陷严格分离，走独立指数退避重试，**不消耗任务的代码修复预算**，也不因为一次网络瞬断直接 `BLOCKED` 停掉整条通宵链；
- **进程树级 Watchdog**：子 `pi`、编译器或 `Demo.exe` 超时/挂起时，按整棵进程树强制回收（Windows 下使用 Job Object 或 `taskkill /T /F`），防止孤儿进程持续占用 GPU 或锁死文件句柄；
- **崩溃后无人工续跑**：宿主机或控制器异常中断后，重新启动 `orchestrator` 自动检测 SQLite 中未完结的 attempt 与陈旧锁，安全清理孤儿 worktree 并从上一个已封存 checkpoint 无缝继续。

### 7.3 Tier 0 持久化增量构建槽与单会话熔断
- **Tier 0 复用增量构建槽**：控制层为子 `pi` 的受控 `run_tier0_check` 维护持久化增量构建缓存目录，大幅降低单任务内部编译试错耗时；**硬约束**：该缓存仅用于内部迭代，**绝不**参与 Tier 1 / Tier 2 正式封存（正式封存必须在干净 worktree 完整验证）；
- **单会话硬熔断**：每个子 `pi` 进程受独立 `max_turns` / `max_wall_seconds` / `max_cost_usd` 上限约束；触顶时自动收束并提取进度摘要写入 Ledger，转入 `SPLIT_REQUIRED` 拆小任务或挂起，防止单个死胡同耗光整夜预算。

---

## 8. HTML 可视化进度面板设计

面板作为一等只读观测组件保留，直接复用 Pi 原生会话格式，**不侵入 Agent 执行逻辑，不引入 Node/React 构建链**。

### 数据源（全只读、零额外埋点）
所有子 `pi` 进程统一写入状态目录下的独立会话文件，面板直接聚合三类现成文件：
1. **Macro-loop 状态**：`<state>/goals.json`、`<state>/state.sqlite`、`<state>/ledger.json`（Goal 进度、棘轮水位、当前活跃任务与历史事件）；
2. **各 Agent 实时轨迹**：`<state>/attempt-*/<role>.session.jsonl`（Pi 每执行一步 tool call 实时追加 JSONL，包含 `tool_call`、`tool_result`、时间戳与 `assistant.usage` 的 token/费用）；
3. **验证与安全审计**：`<state>/attempt-*/<check>/result.json`、`<state>/attempt-*/review.json`、`<state>/attempt-*/policy-audit.jsonl`（门禁结果、Red-on-Base 状态、被 `mgip-policy` 拦截的越权记录）。

### 面板视图组成
1. **顶栏总览**：Milestone、当前集成分支 SHA、运行态（`RUNNING / PAUSED / PAUSED_LOW_DISK / CONVERGED / PARTIAL_DEFERRED / HALTED`）、已耗时、总 token/费用、全局预算进度条与状态盘剩余空间；
2. **Goal 清单矩阵**：每条 Goal 的状态徽章、依赖关系、已锁定测试、最近证据 SHA、棘轮变化曲线、以及 `DEFERRED_EXTERNAL` / `WAITING_OWNER_GATE` 原因；
3. **Agent 实时进度卡片**（核心需求）：
   - 按 Agent 实例（`QA` / `Engineer` / `Reviewer` / `Investigator` / `Architect`）卡片化展示；
   - 显示绑定 Goal/Task ID、模型、实时态（`RUNNING / IDLE / BLOCKED / DONE / FAILED`）、当前正在执行或最近完成的 tool call、turns 数、token/费用与运行时长；
   - 展开即可按时间轴查看最近工具调用流、Policy 拦截事件和最终产出摘要；
   - 支持直接链接由 `pi --export <role>.session.jsonl` 生成的单会话完整 HTML 回放。
4. **Gate 与证据抽屉**：Tier 0 / Tier 1 / Tier 2 每次检查状态、耗时、Red-on-Base 对比结果、`manifest.json` 封存哈希、瞬态退避/Watchdog 回收记录与失败日志尾部摘录。

### 两种运行模式（延续单文件 stdlib 风格）
- **实时本地服务**：
  ```sh
  python -B -m tools.agent.dashboard --state <state-dir> --port 8765
  ```
  同时在 Pi TUI 中提供 `/mgip dashboard <run>` 一键启动并显示访问地址，页面定时轮询（如每 2 秒）自动刷新，只读不锁 SQLite（WAL/只读打开）。
- **离线静态快照**：
  ```sh
  python -B -m tools.agent.dashboard --state <state-dir> --once <state-dir>/dashboard.html
  ```
  控制层在每次任务状态跃迁及运行结束时自动刷新一份自包含静态 `dashboard.html`（无外链 CDN），离线直接浏览器打开即可完整复盘。

---

## 9. 目标仓库布局

```text
.pi/                            # 本仓库 .gitignore 将 .pi/ 标为本地配置，不存跟踪源码
├── skills/                    # 本地技能；复用 renderdoc-debug / superluminal-perf
└── extensions/mgip/           # 交互式 TUI 扩展（默认由 tools/agent/mgip.ts 显式加载）

tools/
├── validation/                # 现有确定性验证与产物哈希封存（V2 检查复用）
└── agent/
    ├── roles/                 # 已落地：qa / engineer / reviewer / investigator / architect
    ├── mgip_policy/index.ts   # 已落地：四域 tool_call 拦截 + run_tier0_check + policy-audit.jsonl
    ├── pi.py                  # 已落地：角色、按角色会话、Watchdog、launch/预算
    ├── policy.py              # 已落地：进程外四域 Git 终审 + 域 2 只增不减
    ├── macro.py               # 已落地：QA 驱动 Macro-loop、ledger/sqlite、分诊、停机与续跑
    ├── dashboard.py           # 已落地：单文件只读 HTML 面板（--port / --once）
    ├── core.py                # 已扩展：Schema 校验（含 goals.json 与 number 类型）
    ├── orchestrator.py/planner.py/gates.py  # v1 保留，不参与 V2 run
    └── run_windows.cmd        # Windows 无人值守启动入口
validation/schemas/goals.json  # 已落地：Goal 清单 Schema
validation/policies/windows.json # 已扩展：test.agent.cases 受控测试入口
tests/agent_cases/             # 已落地：QA 只增不减的受控验收测试目录
```

---

## 10. 分阶段落地路线图

| 阶段 | 核心交付 | 保持不变 | 验收标准 |
|---|---|---|---|
| **Phase 1：Pi-Native 角色与会话底座** | 建立 `tools/agent/roles/` 角色定义与 `tools/agent/mgip_policy/` 实时四域拦截扩展；升级 `tools/agent/pi.py` 为薄启动器，统一为子 `pi` 开启独立 `--session <role>.session.jsonl`（同时保留无工具快速路径），加入进程树 Watchdog 与单会话熔断 | 现有 `plan.json`、Gate、封存哈希与 `verify_chain` | **已落地**：V2 相关单测通过（当前 `tests/agent` 69 项，1 项既有 CMake 跳过），真实 Pi 离线集成测试确认两个角色会话落盘；扩展四域拦截、缺失合同 fail-closed、owner 会话惰性与整树超时回收均有单测 |
| **Phase 2：HTML 进度面板先行落地** | 实现单文件 `tools/agent/dashboard.py`（`--port` 实时服务 + `--once` 静态快照），读取 `state.sqlite` + `*.session.jsonl` + `policy-audit.jsonl` + `result.json` 展示每个 Agent 进度、工具轨迹与磁盘/预算水位；在 `/mgip` 接入 `/mgip dashboard` | 面板纯只读，不影响执行与封存哈希 | **已落地**：`tests/agent/test_dashboard.py` 覆盖 collect/静态快照/实时 handler；每次状态跃迁自动写 `<state>/dashboard.html` |
| **Phase 3：进程外四域终审 + 受控测试入口 + QA `TEST_ADD`** | 实现 `tools/agent/policy.py` 四域 Diff 终审与域 2 只增不减校验；建立白名单测试自动收录入口；打通 `QA TEST_ADD -> 健康自检 -> Red-on-Base -> Reviewer -> Engineer IMPLEMENT (Green)` | `validation/policies/*.json` 对所有 Agent 绝对只读 | **已落地（确定性 stub 验证）**：`test_policy.py` 覆盖域 1/2/3、符号链接与只增不减；`test_macro.py` 跑通 TEST_ADD(Red) → IMPLEMENT(Green) → CONVERGED；真实模型/GPU 端到端未跑 |
| **Phase 4：分层门禁、故障分诊与 `CONTEST_TEST`** | 在 `mgip-policy` 暴露受控 `run_tier0_check` 工具（子进程不暴露裸 `bash`）并接入 Tier 0 持久化增量构建槽；实现 Tier 0/1/2 分层验证、`Investigator` 故障分诊与 `CONTEST_TEST` 独立仲裁 | 确定性 Gate 仍为唯一裁决依据；Tier 0 缓存绝不参与正式封存 | **已落地**：`test_launcher.py::test_tier0_tool_runs_only_whitelisted_checks`；`test_macro.py` 覆盖脏工作区 `GATE_DEFECT` 停机、阻塞验收 `DEFERRED_EXTERNAL`、`CONTEST_TEST` 由 Investigator 仲裁退回测试 |
| **Phase 5：Macro-loop 长清单收敛器与长跑自愈** | 落地 `goals.json` Schema、Project Ledger、反振荡/无进展硬停机、大产物自动 GC 与磁盘下限检查、瞬态 API 指数退避、崩溃无人工续跑与集成分支推进；升级 `.pi/extensions/mgip/` 支持 TUI 驱动与弹窗审批 | Owner 主工作区零自动修改，需审阅后合并 | **已落地**：`validation/schemas/goals.json` + `macro.py`（ledger/sqlite、`refs/agent/<milestone>`、预算/磁盘/无进展/振荡停机、退避、续跑、GC）；`mgip.ts` 增加 `/mgip dashboard` 与 `/mgip goals`；CLI plan/run/verify/status smoke 通过；真实 Phase 2 清单未端到端运行 |
