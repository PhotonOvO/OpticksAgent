# Opticks Agent v2（Pi、Codex CLI、Claude Code）

OpticksAgent 的 Macro 控制器执行一份冻结的 Goal 清单。默认使用 Pi，也可以[按角色配置不同的 CLI、模型和备用项](#按角色选择-cli-与模型)。

> 本仓库是 V2 源码镜像。角色路由预览和 [Pi 原生 RenderDoc 调试](#pi-原生-renderdoc-调试)可在这里使用。完整运行需要 OpticksAgent 主仓的 `tools/validation/`、项目策略、应用源码与构建环境。项目相关命令以 OpticksAgent 根目录为工作目录。

---

[图形研发路线图](roadmap/agent/graphics-engineering-roadmap.md) · [连续执行、设备与评测操作手册](roadmap/agent/continuous-runbook.md)

## 1. 前置条件

- Python 3.10+、Git
- 安装并登录所选角色和备用项需要的 CLI。Pi 工具模式还需要其运行环境和策略扩展。

### 按角色选择 CLI 与模型

在 OpticksAgent 根目录预览[完整示例清单](roadmap/agent/goals-mixed.example.json)的主选、备用顺序与本机可执行文件。此命令只读配置并解析路径，不调用模型，也不检查账号额度或项目门禁。

```powershell
python -B -m tools.agent.runtime --goals roadmap/agent/goals-mixed.example.json
```

| `runtime` | PATH 中的命令 | 可选的入口环境变量 | 工作方式 |
| --- | --- | --- | --- |
| `pi` | `pi` | `OPTICKS_AGENT_PI` | 原生工具会话或结构化请求 |
| `codex` | `codex` | `OPTICKS_AGENT_CODEX` | `exec --json`，只读沙箱，控制器提供文件上下文 |
| `claude-code` | `claude` | `OPTICKS_AGENT_CLAUDE` | `-p --output-format json`，禁用内置工具，控制器提供文件上下文 |

环境变量填写可执行文件路径。模型名使用对应 CLI 认识的标识，不在清单里写命令行、密钥或任意启动参数。示例里的模型和 `runtime.resize` 是配置示意。正式运行前按项目策略选择专项检查、配置可用的模型、固定基线 SHA 并授权。改变清单、角色或启动器后需要重新 plan 到新状态目录。

已有清单可只覆盖一个角色。在顶层保留 `model` 和 `review_model`，加入下面的 `roles` 字段即可。

```json
{
  "roles": {
    "engineer": {
      "runtime": "codex",
      "model": "gpt-5.4",
      "timeout": 1800,
      "max_turns": 20,
      "max_cost_usd": 5,
      "unreported_cost_usd": 1,
      "fallback": [
        { "runtime": "claude-code", "model": "sonnet" }
      ],
      "fallback_on": ["RATE_LIMIT", "SERVICE_UNAVAILABLE", "QUOTA_EXHAUSTED"]
    }
  }
}
```

- 缺省的 QA、Engineer 使用 Pi 和 `model`，Reviewer、Investigator 使用 Pi 和 `review_model`。每组角色都已显式配置时可以省略该组默认模型。配置 `architect` 后，验收未通过且环境可用的 Goal 会先获得一份只读建议，同一集成 SHA 上复用。
- 主选 Pi 时，QA 补测及 `engineer_mode=tools` 的 Engineer 可以使用受控工具。Codex 和 Claude Code 在独立空目录中返回结构化 JSON。控制器按角色和合同检查修改、代写文件、验证 Git 差异并提交。外部 CLI 回退到 Pi 时仍用结构化请求。该模式只看到提供的上下文，建议在 `context` 中列出相关头文件、接口和示例。
- `fallback` 按数组顺序依次尝试。`fallback_on` 默认包含示例中的三种错误，也可显式加入 `TIMEOUT`、`CLI_UNAVAILABLE`。没有可用备用项或未匹配切换条件时，限流、服务不可用和超时在当前目标上最多尝试三次。认证失败、审查驳回、格式不合规、越权和预算耗尽不会触发换模型。
- `timeout` 是单次 CLI 调用的秒数，受批次剩余时间限制。`max_turns` 和 `max_cost_usd` 限制一次角色请求，重试与备用项共享额度。全局 `budget` 继续生效。CLI 未提供金额时，报告列为未报价，并按 `unreported_cost_usd` 扣减预算。该值默认 0，使用只报告 token 的 CLI 时建议显式设置。扣额是预算估算，无法保证供应商的最终账单金额。
- Pi 工具会话约每两秒核对一次已写入的用量，结构化调用在进程返回后核对。用量延迟期间可能多发出请求，超限结果会被拒绝。切换只会把同一合同所需的上下文传给清单中列出的备用 CLI。
- 每次调用使用独立的 `<目标>-attempt-*/<角色>-call-*/`，保存 `runtime.json`、会话摘要或原生会话、标准输出与诊断日志。回退重新从该步骤的输入提交开始，沿用原始目标、锁定测试和反馈。跨 CLI 不复用原生会话 ID。Dashboard 显示实际路由、切换来源和费用状态，SQLite 记录 `FALLBACK` 与 `RETRY`。
- Pi 工具调用失败且留有合法改动时，控制器把范围内文件的有限摘录保存到 `handoff.json`，供同一步骤重试或回退时参考。草稿未经验证，下一次调用需要从干净提交重新提出修改。角色越权或意外提交会中止切换。

---

## 2. 角色与目录

| 路径 | 作用 |
| --- | --- |
| `tools/agent/roles/*.md` | 声明式角色：`qa`、`engineer`、`reviewer`、`investigator`、`architect`。frontmatter 里是 `tools` / `write_mode`，正文是角色职责 |
| `tools/agent/opticks_agent_policy/index.ts` | Pi 扩展：四域写权限进程内实时拦截、`run_tier0_check` 受控工具、`policy-audit.jsonl` 审计 |
| `tools/agent/rdc/index.ts` | Pi 原生 `/rdc` 命令和只读 `rdc_inspect` 工具 |
| `tools/agent/graphics.py` | 夜间任务的抓帧指纹、调查合同、证据校验与报告 |
| `tools/agent/pi.py` | 薄启动器：角色加载、按角色会话 `<role>.session.jsonl`、创建/无工具快速请求、工具模式 `launch()`、进程树 Watchdog、turn/费用预算熔断 |
| `tools/agent/runtime.py` | 角色路由、调用目录、分类重试、回退、计费、预览 |
| `tools/agent/cli_adapters.py` | Codex CLI 与 Claude Code 的非交互调用、结果解析和会话转换 |
| `tools/agent/policy.py` | 进程外四域终审：对真实 git diff 复核（`allowed_paths`、保护域、测试只增不减、拒绝符号链接） |
| `tools/agent/macro.py` | V2 Macro-loop 控制器：Goal 收敛、QA 驱动任务、Red-on-Base、分层门禁、故障分诊、预算/振荡停机、续跑、GC |
| `tools/agent/dashboard.py` | 单文件只读 HTML 进度面板（实时 HTTP + 静态快照） |
| `validation/schemas/goals.json` | `goals.json` 的 JSON Schema |
| `tests/agent_cases/` | 受控验收测试目录（QA 只增不减地新增 `test_*.py`） |
| `tools/agent/opticks.ts` | 交互式 Pi 扩展（`/opticks …` 命令） |

角色写入域一览：

| 角色 | 写权限 | 说明 |
| --- | --- | --- |
| `qa` | `tests-add-only` | 只能新建白名单 `test_globs` 下的测试文件，既有测试只读 |
| `engineer` | `exact` | 只能改任务合同里的 `allowed_paths` |
| `reviewer` / `investigator` / `architect` | `none` | 只读 |

---

## 3. 在 Pi 里交互使用（新用户最快上手）

### Pi 原生 RenderDoc 调试

参考 [RDC-Agent](https://github.com/haolange/RDC-Agent) 的证据组织方式。Pi 负责对话、选模型和调用工具，`rdc-cli` 负责本机 RenderDoc 回放。只打开已有、可信的 `.rdc`，不会启动被调试程序或修改 Shader。抓帧可能含私有素材和代码，查询摘要和符合条件的图片会进入所选模型的上下文。

在仓库根目录运行下面的 PowerShell 命令。扩展按 Pi 1.9.1 和 `rdc-cli` 0.6.1 的接口编写。`rdc doctor` 可以检查 RenderDoc Python 模块与本机环境。需要指定 `rdc` 时，将 `OPTICKS_AGENT_RDC` 设为可执行文件的绝对路径。

```powershell
rdc doctor
pi --no-approve --no-extensions --no-mcp -e ./tools/agent/rdc/index.ts --tools rdc_inspect --rdc-capture "D:\captures\frame.rdc"
```

也可以省略 `--rdc-capture` 和路径，进入 Pi 后输入 `/rdc D:\captures\frame.rdc`。每个会话绑定一个抓帧，输入 `/rdc` 查看绑定和证据目录。示例启动参数仅开放回放查询。只用 `-e` 加载扩展会保留原会话已有的工具和权限。

例如，可以直接在 Pi 里输入这段话。

> EID 842 后屏幕中心变黑。先查 (960, 540) 的像素历史和颜色，找到最后一次写入，再看深度测试、混合状态和 PS 绑定。导出颜色附件，按证据编号列出观察、可能原因和还缺的验证。

| 排查目标 | `rdc_inspect` 的 `op` |
| --- | --- |
| 从整帧缩小到具体绘制 | `info`、`stats`、`passes`、`pass`、`events`、`event`、`draws`、`draw` |
| 核对管线、Shader 和资源读写 | `pipeline`、`bindings`、`shader`、`resource`、`usage`、`log` |
| 分析单个像素 | `pixel`（历史）、`pick-pixel`（取色）、`debug-pixel`（Shader 调试） |
| 检查渲染目标与纹理 | `rt`（颜色、深度、叠加层）、`texture`、`tex-stats` |

首次查询创建独立的命名回放，Pi 正常退出时关闭它。交互会话最多查询 40 次。`~/.pi/agent/opticks-agent-rdc/<会话>/` 保存 `evidence.jsonl` 和带编号的 JSON 或 PNG。文本预览最多 8000 字符，非有限浮点值以同名字符串归档。图片只在模型支持且大小不超过 3 MiB 和 8,388,608 像素时尝试内联，Pi 的图像隐私设置仍生效。

### OpticksAgent 控制器命令

在 OpticksAgent 仓库根目录启动加载了 OpticksAgent 扩展的 Pi：

```sh
pi -e ./tools/agent/opticks.ts
```

常用命令（在 Pi 会话里输入）：

```text
/opticks audit                         # 仓库审计，输出 out/opticks-<ts>
/opticks check contract.gpu            # 运行单个检查
/opticks plan <run>                    # v1 合同状态目录预览
/opticks goals plan <run> goals.json   # 初始化 V2 Goal 状态
/opticks goals run <run> goals.json    # 执行 V2 Goal 收敛
/opticks goals status <run> goals.json # 查看状态
/opticks dashboard <run> [port]        # 启动 HTML 进度面板（默认 8765）
```

也可以不经过交互式 TUI，直接用 CLI（见下节）。交互式 `/opticks` 只做状态查询、面板与受控执行；真正的模型调用在子 Pi 进程或 CLI 中发生。

---

## 4. V2：无人值守推进 Goal 清单

计划通宵运行一批研发目标时，可先看 [V3 夜间批处理设计提案](roadmap/agent/overnight-v3.md)。其中列出了 V2 的验收与恢复风险、拟议的调度规则和晨报样例。

### 4.1 写一个 `goals.json`

以下示例展示清单结构，可保存为 `out/goals-001.json`。G101 使用聚合检查 `test.agent.cases`，运行前需确认套件中已有能验证 resize 后交换链重建的用例。若只有仓库基线用例且检查通过，V2 会直接将 G101 判为已满足，跳过 QA 补测。

```json
{
  "milestone": "P1-GOALS",
  "authorized": true,
  "base": "<40 位 git commit SHA>",
  "model": "deepseek/deepseek-v4-flash-responses",
  "review_model": "deepseek/deepseek-v4-flash-responses",
  "engineer_mode": "tools",
  "goals": [
    {
      "id": "G101",
      "title": "record swapchain rebuild",
      "spec": "A hidden-window resize run must prove the swapchain was rebuilt.",
      "acceptance": ["test.agent.cases"],
      "dependencies": [],
      "allowed_paths": ["render/RenderDevice.cpp"],
      "context": ["render/RenderDevice.h"],
      "test_globs": ["tests/agent_cases/test_*.py"],
      "checks": ["test.agent.cases"],
      "priority": 1,
      "max_repairs": 2,
      "max_test_revisions": 2
    }
  ],
  "milestone_checks": ["architecture.rhi", "architecture.runtime_boundary"],
  "budget": {
    "max_seconds": 43200,
    "max_tasks": 60,
    "max_cost_usd": 50,
    "max_no_progress": 3,
    "min_free_gb": 20
  }
}
```

规则（由 `core.goals()` 校验）：

- `base` 固定为 40 位 SHA；`authorized` 为 `true` 才允许 `run`；未授权只能 `plan` / `status`。
- `allowed_paths` 不可指向 `tests/`、`tools/`、`roadmap/`、`validation/`、`resources/`、`AGENTS.md`、`AGENT.md`。
- `test_globs` 必须以 `tests/` 开头；QA 只能在这些 glob 下**新建**测试。
- `acceptance` / `checks` / `milestone_checks` 必须是策略里存在的检查名（`validation/policies/windows.json`）。
- `engineer_mode` 可选 `tools`（默认，多轮工具会话）或 `fast`（单轮精确 JSON edits，较快）。

#### 夜间任务可选的图形调查

在需要分析抓帧的单个 Goal 里加入 `graphics` 字段。`capture` 必填，支持绝对路径或相对项目根目录的路径。可另填 `sha256`（64 位小写十六进制）、`eid`、`pixel`（必须同时给出 `eid`）和 `max_queries`（每次 Pi 会话 1–40，默认 12）。

```json
{
  "graphics": {
    "capture": "D:/captures/frame.rdc",
    "eid": 842,
    "pixel": { "x": 960, "y": 540 },
    "max_queries": 12
  }
}
```

- `plan` 解析路径并计算抓帧 SHA-256。使用图形调查时，`investigator` 和它的所有备用模型都必须使用 `runtime: "pi"`。缺省使用 Pi 和 `review_model`。其他角色保留各自的配置。
- 初次验收后，即使检查已通过，显式配置的调查仍会执行。它占用一次任务额度，沿用角色和批次预算。控制器提供合同范围内的源码摘录，调查会话仅开放 `rdc_inspect`。同一提交上恢复时，已完成的调查通过证据复核后可复用。
- 每条观察必须引用成功的 JSON 查询。指定 EID 或像素时，至少一条引用要精确命中。PNG 可以作为补充。缺少回放环境、抓帧改变或引用无效时，目标进入 `DEFERRED_EXTERNAL`。模型调用错误仍按原有重试和预算规则处理。
- QA 和 Engineer 接收有长度限制的诊断摘要。**输入抓帧只能说明当时的渲染状态。** 修复是否生效仍取决于 `acceptance` 中针对新构建的检查，建议配置实际图像回归门禁。
- `report.md`、`report.json` 与 Dashboard 展示观察、假设、待确认项和证据路径。原始产物在状态目录的 `<目标>-attempt-*/investigator-call-*/rdc/`。`verify` 可离线复核已满足目标的 Pi 调用记录、抓帧和会话标识、文件哈希及引用，无需重新加载抓帧。

### 4.2 运行

```sh
# 1) 初始化状态目录（克隆仓库副本、创建 ledger 与 SQLite，不调用模型）
python -B -m tools.agent.macro plan --goals out/goals-001.json \
  --policy validation/policies/windows.json --state out/goals-run-001

# 2) 执行直到收敛、挂起或触发停机
python -B -m tools.agent.macro run --goals out/goals-001.json \
  --policy validation/policies/windows.json --state out/goals-run-001

# 3) 查询 / 报告 / 暂停 / 校验
python -B -m tools.agent.macro status  --goals out/goals-001.json --policy validation/policies/windows.json --state out/goals-run-001
python -B -m tools.agent.macro report  --goals out/goals-001.json --policy validation/policies/windows.json --state out/goals-run-001
python -B -m tools.agent.macro pause   --goals out/goals-001.json --policy validation/policies/windows.json --state out/goals-run-001
python -B -m tools.agent.macro verify  --goals out/goals-001.json --policy validation/policies/windows.json --state out/goals-run-001
```

`run` 和 `resume` 读取已有状态与集成分支后继续调度。V2 的 `run` 和 `verify` 都可能对 `PARTIAL_DEFERRED` 返回 0。判断整批是否完成时，请查看 `report.json` 中的 `status`、各目标的专项验收证据和最终 Tier 2 结果。当前 `verify` 只复核部分证据。

### 4.3 一个 Goal 内部发生什么

1. 在集成分支 HEAD 上运行 `acceptance` 检查，并完成该 Goal 配置的可选图形调查。
   - 全部 PASS → Goal `SATISFIED`；
   - 有检查被环境阻塞（平台/SDK/资源缺失）→ `DEFERRED_EXTERNAL`，继续推进其它 Goal。
2. 否则用户/QA 走无工具快速路径决定动作（只返回 JSON）：
   - `FIX` / `TESTABILITY_PREP`：派发给 Engineer，限定 `allowed_paths`；
   - `TEST_ADD`：QA 在 `test_globs` 下新建红测试 → 健康检查（既有检查不回归）→ **Red-on-Base**（旧代码上必须失败且非超时）→ 独立 Spec-to-Test Review → 锁定红测试 → 派 Engineer 实现到绿；
   - `GATE_PROPOSAL`：需要新 shell 门禁或新参考图 → Goal 标 `WAITING_OWNER_GATE`，继续其它 Goal。
3. Engineer 的每次改动都要经过：
   - 进程外四域终审 `policy.verify_worktree`（真实 git diff）；
   - 控制器生成提交（子进程没有 commit 能力）；
   - Tier 1 检查（项目构建 + `checks`）；
   - 独立 Reviewer 审查（全新空会话，只读工具）；
   - 再次验收 `acceptance`。
4. 全部通过才快进 `refs/agent/<milestone>`，进入下一个 Goal；最后跑 Tier 2（`milestone_checks` + 所有已满足 Goal 的 `acceptance`）。

常见终态：

| 状态 | 含义 |
| --- | --- |
| `CONVERGED` | 所有 Goal 达标且 Tier 2 全绿 |
| `PARTIAL_DEFERRED` | 无可推进项，剩余项为 `DEFERRED_EXTERNAL` / `WAITING_OWNER_GATE` / 依赖跳过 |
| `HALTED` | 预算耗尽、无进展、振荡、`GATE_DEFECT` 或瞬态模型失败 |
| `PAUSED` / `PAUSED_LOW_DISK` | 人工暂停或磁盘低于 `min_free_gb` |

失败处理：

- 检查/测试失败 → 回 Engineer 修复（受 `max_repairs` 限制）；
- 测试被 `CONTEST_TEST` 争议 → Investigator 仲裁，只有判定测试缺陷才退回 QA（受 `max_test_revisions` 限制）；
- 同一失败指纹重复出现 → 判定振荡，Goal `EXHAUSTED` 并停机；
- 检查弄脏工作区等门禁自身缺陷 → `GATE_DEFECT` 立即 `HALTED`，不允许实现者绕过。

---

## 5. 四域权限边界

| 域 | 内容 | 谁可写 |
| --- | --- | --- |
| 域 1 | `validation/`、`tools/`、`roadmap/`、`resources/`、`.pi/`、`.git/`、`out/`、`AGENTS.md`、`AGENT.md` | 仅 Owner |
| 域 2 | `test_globs` 白名单测试（默认 `tests/agent_cases/test_*.py`） | 仅 QA，只增不减 |
| 域 3 | 产品源码 `allowed_paths` | 仅 Engineer |
| 域 4 | 封存证据 `manifest.json` / `result.json` / `review.json` | 确定性 Gate + 独立 Reviewer |

双重强制：子 Pi 进程加载 `tools/agent/opticks_agent_policy/index.ts`（`pi.on("tool_call")` 实时拦截，缺合同/越权直接 `{ block: true }`，写 `policy-audit.jsonl`），退出后控制器再用 `tools/agent/policy.py` 对真实 diff 复核。该扩展只在 `OPTICKS_AGENT_SUBAGENT=1` 或 `OPTICKS_AGENT_POLICY` 存在时生效，Owner 自己的交互式 Pi 会话不受影响。

---

## 6. 受控测试入口（QA 补测试零改策略）

Owner 已固定：

- `validation/policies/windows.json` 中的检查 `test.agent.cases` 运行 `python -B -m unittest discover -s tests/agent_cases -v`；
- QA 只需在 `tests/agent_cases/` 下新增 `test_*.py`，**不需要**修改 `validation/policies/*.json` 或 `CMakeLists.txt`。

基线与示例：`tests/agent_cases/test_repo_baseline.py`。

---

## 7. HTML 进度面板

```sh
# 实时本地服务（只读，每 --interval 秒自动刷新）
python -B -m tools.agent.dashboard --state out/goals-run-001 --port 8765

# 离线自包含静态快照
python -B -m tools.agent.dashboard --state out/goals-run-001 --once out/goals-run-001/dashboard.html
```

面板内容：

- 顶栏：里程碑、状态、集成分支 HEAD、已用预算/费用、状态目录占用与磁盘余量；
- **Goals**：每个 Goal 的状态、证据与原因、测试 SHA 与修订次数；
- **Agents** 展示每个角色的 CLI、模型、回退来源、调用状态、轮数、tokens、费用与最近工具调用。旧版 Pi 会话仍可读取。
- **Gate results**：每次检查的结果、原因、耗时与输出目录；
- **Events** 与 **Policy decisions**：状态迁移与放行/拦截记录。

`macro.py` 在每次状态跃迁后会自动刷新 `<state>/dashboard.html`。交互式 Pi 里可用 `/opticks dashboard <run> [port]` 启动。

---

## 8. 运行测试（在 OpticksAgent 仓库根目录）

```sh
python3 -B -m unittest discover -s tests/agent -v        # 含 launcher / policy / dashboard / macro
PYTHONPATH=. python3 -B tests/agent/pi_integration.py   # 真实 Pi CLI + 本地回环 SSE，无需外网
python3 -B -m unittest discover -s tests/agent_cases -v # 受控测试入口
```

说明：

- `tests/agent/test_launcher.py` 中的 TypeScript 策略扩展测试需要 `node`（缺少时自动 skip）。
- `policy` / `macro` 测试使用临时 git 仓库与 stub 模型调用，不访问外部模型，也不需要 GPU。
- 当前这些测试依赖 OpticksAgent 主仓的 `tools/validation/` 与 `tools/agent/core.py`；本仓库只保存 V2 源码镜像时无法独立跑全部测试。

---

## 9. 当前验证边界与已知限制

- V2 模块（Phase 1–5）已通过确定性单测与 CLI smoke（stub 模型、临时仓库）；**尚未在真实模型 + Windows/Vulkan 构建 + GPU 运行上跑过完整 Goal 收敛**。
- `run_tier0_check` 与 Windows 进程树回收（`taskkill /T /F`）只经过接口/单测级验证，未在 Windows 实机跑全链。
- 工作树隔离与哈希校验面向可信本机；未实现操作系统级沙箱、远程 Worker、费用精确计费与自动 push。
- v1 合同编排器（`tools/agent/orchestrator.py`、`planner.py`、`gates.py`）仍保留在 OpticksAgent 主仓，可继续使用，但不在 V2 Macro-loop 路径内。
