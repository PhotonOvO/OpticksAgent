# Opticks Agent v2（MGIP Pi-Native Agent 系统）

MGIP 的 V2 Agent 系统：把 Pi 当作真正的 Agent 运行时（会话、工具循环、Skill、Extension 拦截），外层由确定性的 Macro-loop 控制器驱动一个**冻结的 Goal 清单**收敛。

> 本仓库是 V2 源码的版本控制镜像（`.pi/` 在 MGIP 里被 gitignore，所以角色、策略扩展、控制层都放在 `tools/agent/` 下跟踪）。完整运行还需要 MGIP 主仓库的 `tools/validation/`、应用源码与构建环境；本 README 的命令均以 MGIP 仓库根目录为 cwd。

---

## 1. 前置条件

- Python 3.10+、Git
- Pi CLI（`pi --version` 可运行），Node 20+（Pi 扩展运行环境，也用于策略扩展测试）
- Pi 已配置模型与凭据（`pi auth` / Pi 自己的 models 配置）
- 本机具备 Pi 的 `pi` 可执行文件；多版本时用环境变量 `MGIP_PI` 指定入口

---

## 2. 角色与目录

| 路径 | 作用 |
| --- | --- |
| `tools/agent/roles/*.md` | 声明式角色：`qa`、`engineer`、`reviewer`、`investigator`、`architect`。frontmatter 里是 `tools` / `write_mode`，正文是角色职责 |
| `tools/agent/mgip_policy/index.ts` | Pi 扩展：四域写权限进程内实时拦截、`run_tier0_check` 受控工具、`policy-audit.jsonl` 审计 |
| `tools/agent/pi.py` | 薄启动器：角色加载、按角色会话 `<role>.session.jsonl`、创建/无工具快速请求、工具模式 `launch()`、进程树 Watchdog、turn/费用预算熔断 |
| `tools/agent/policy.py` | 进程外四域终审：对真实 git diff 复核（`allowed_paths`、保护域、测试只增不减、拒绝符号链接） |
| `tools/agent/macro.py` | V2 Macro-loop 控制器：Goal 收敛、QA 驱动任务、Red-on-Base、分层门禁、故障分诊、预算/振荡停机、续跑、GC |
| `tools/agent/dashboard.py` | 单文件只读 HTML 进度面板（实时 HTTP + 静态快照） |
| `validation/schemas/goals.json` | `goals.json` 的 JSON Schema |
| `tests/agent_cases/` | 受控验收测试目录（QA 只增不减地新增 `test_*.py`） |
| `tools/agent/mgip.ts` | 交互式 Pi 扩展（`/mgip …` 命令） |

角色写入域一览：

| 角色 | 写权限 | 说明 |
| --- | --- | --- |
| `qa` | `tests-add-only` | 只能新建白名单 `test_globs` 下的测试文件，既有测试只读 |
| `engineer` | `exact` | 只能改任务合同里的 `allowed_paths` |
| `reviewer` / `investigator` / `architect` | `none` | 只读 |

---

## 3. 在 Pi 里交互使用（新用户最快上手）

在 MGIP 仓库根目录启动加载了 MGIP 扩展的 Pi：

```sh
pi -e ./tools/agent/mgip.ts
```

常用命令（在 Pi 会话里输入）：

```text
/mgip audit                         # 仓库审计，输出 out/mgip-<ts>
/mgip check contract.gpu            # 运行单个检查
/mgip plan <run>                    # v1 合同状态目录预览
/mgip goals plan <run> goals.json   # 初始化 V2 Goal 状态
/mgip goals run <run> goals.json    # 执行 V2 Goal 收敛
/mgip goals status <run> goals.json # 查看状态
/mgip dashboard <run> [port]        # 启动 HTML 进度面板（默认 8765）
```

也可以不经过交互式 TUI，直接用 CLI（见下节）。交互式 `/mgip` 只做状态查询、面板与受控执行；真正的模型调用在子 Pi 进程或 CLI 中发生。

---

## 4. V2：无人值守推进 Goal 清单

### 4.1 写一个 `goals.json`

示例（保存为仓库外的 `out/goals-001.json`）：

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

每次 `run`/`resume` 在中断后会从 `state.sqlite` + `ledger.json` 与已推进的集成分支续跑；`verify` 返回 0 才代表当前链完整收敛（`CONVERGED` 或 `PARTIAL_DEFERRED`）。

### 4.3 一个 Goal 内部发生什么

1. 在集成分支 HEAD 上运行 `acceptance` 检查：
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

双重强制：子 Pi 进程加载 `tools/agent/mgip_policy/index.ts`（`pi.on("tool_call")` 实时拦截，缺合同/越权直接 `{ block: true }`，写 `policy-audit.jsonl`），退出后控制器再用 `tools/agent/policy.py` 对真实 diff 复核。该扩展只在 `MGIP_SUBAGENT=1` 或 `MGIP_POLICY` 存在时生效，Owner 自己的交互式 Pi 会话不受影响。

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
- **Agents (Pi sessions)**：按 `*.session.jsonl` 展示每个角色实例的状态（RUNNING/IDLE）、turns、tokens、费用、最近工具调用与末尾文本；
- **Gate results**：每次检查的结果、原因、耗时与输出目录；
- **Events** 与 **Policy decisions**：状态迁移与放行/拦截记录。

`macro.py` 在每次状态跃迁后会自动刷新 `<state>/dashboard.html`。交互式 Pi 里可用 `/mgip dashboard <run> [port]` 启动。

---

## 8. 运行测试（在 MGIP 仓库根目录）

```sh
python3 -B -m unittest discover -s tests/agent -v        # 含 launcher / policy / dashboard / macro
PYTHONPATH=. python3 -B tests/agent/pi_integration.py   # 真实 Pi CLI + 本地回环 SSE，无需外网
python3 -B -m unittest discover -s tests/agent_cases -v # 受控测试入口
```

说明：

- `tests/agent/test_launcher.py` 中的 TypeScript 策略扩展测试需要 `node`（缺少时自动 skip）。
- `policy` / `macro` 测试使用临时 git 仓库与 stub 模型调用，不访问外部模型，也不需要 GPU。
- 当前这些测试依赖 MGIP 主仓库的 `tools/validation/` 与 `tools/agent/core.py`；本仓库只保存 V2 源码镜像时无法独立跑全部测试。

---

## 9. 当前验证边界与已知限制

- V2 模块（Phase 1–5）已通过确定性单测与 CLI smoke（stub 模型、临时仓库）；**尚未在真实模型 + Windows/Vulkan 构建 + GPU 运行上跑过完整 Goal 收敛**。
- `run_tier0_check` 与 Windows 进程树回收（`taskkill /T /F`）只经过接口/单测级验证，未在 Windows 实机跑全链。
- 工作树隔离与哈希校验面向可信本机；未实现操作系统级沙箱、远程 Worker、费用精确计费与自动 push。
- v1 合同编排器（`tools/agent/orchestrator.py`、`planner.py`、`gates.py`）仍保留在 MGIF，可继续使用，但不在 V2 Macro-loop 路径内。
