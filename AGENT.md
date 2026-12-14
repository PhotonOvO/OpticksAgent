# MGIP 本地 Agent 执行系统

从仓库根目录使用 Python 3.10+、Git 和 Pi。已用 macOS、Python 3.14 与 Pi 1.10.0 做本地测试。核心编排只用 Python 标准库。图像比较及相关测试需要 NumPy 和 Pillow。

## 重构主线

Agent 使用完整工程构建出的 Demo，以隐藏窗口运行固定场景，检查 PNG、日志、超时和析构退出。图像回归另需已批准的参考图与阈值。GPU Scene 和 Pass 迁移不再依赖独立 Harness。[历史实验](roadmap/headless/README.md) 仅供追溯。

## 使用入口

```sh
python3 -B -m unittest discover -s tests/agent -v
python3 -m tools.validation.cli audit --output out/audit-001
python3 -m tools.validation.cli check --case architecture.rhi --output out/rhi-001
python3 -m tools.agent.orchestrator plan --state out/preview-001
python3 -m tools.agent.orchestrator status --state out/preview-001
```

为每次 audit、check 或新 plan 选择未占用的目录。plan 和 status 不调用模型。当前 [M09 合同](roadmap/agent/pilot.json) 已标记 authorized，run 或 resume 可执行该合同，授权范围不包含 HEADLESS。预览合同应使用 authorized=false。READY 仅表示任务已登记。

在可信仓库根目录启动交互式 Pi 扩展。

```sh
pi -e ./tools/agent/mgip.ts
```

可使用 `/mgip audit`、`/mgip check contract.gpu`、`/mgip plan preview-002`、`/mgip status preview-002`、`/mgip verify preview-002`、`/mgip report preview-002`、`/mgip pause preview-002`。扩展使用默认合同和策略。执行授权任务使用下面的 owner CLI。

## 授权与恢复

1. 在仓库外准备 [plan](validation/schemas/plan.json) 和 [policy](validation/schemas/policy.json)。参照 [local.json](validation/policies/local.json) 定义固定 argv。每项检查需要非空步骤或明确阻塞原因。占位符为 `{root}`、`{out}`、`{python}`。outputs 为本次检查目录内必须存在且非空的输出。策略具备执行本地命令的权限，只使用主人审阅过的版本。
2. 确认模型、审查模型及其数据传输范围。Pi 会将任务、选定源码、AGENTS.md、错误摘要或 diff 发给所选提供方。示例模型仅为占位，凭据由 Pi 配置管理。确定允许修改的逐文件清单、只读上下文和必需检查，固定 40 位 base SHA，获授权后设置 authorized 为 true。模型不得编辑 tests、tools、roadmap、validation、resources、代理规则或隐藏路径。新增验收用例由维护者独立审阅。
3. 通过 CLI 创建新状态并执行。以下命令假定手动批准的配置已经存在于 out 下。

```sh
python3 -m tools.agent.orchestrator plan --plan out/approved.json --policy out/policy.json --state out/run-001
python3 -m tools.agent.orchestrator run --plan out/approved.json --policy out/policy.json --state out/run-001
```

用相同参数将 run 换成 pause、resume、status、report 或 verify。pause 在任务和验证边界协作停止，不能中止已运行的模型或构建。resume 会重新验证中断的候选，保留已封存的 checkpoint。实现调用中断会消耗一次尝试。相同失败文本出现两次或预算耗尽时停止。串行提交链在首个阻塞处停止。修改合同、策略、编排代码或 Python 版本后需新建状态。

## 角色、会话与策略扩展（v2 Phase 1）

[Pi-Native 架构](roadmap/agent/architecture-v2.md) 的 Phase 1 已落地：角色成为数据，子 Pi 拥有独立会话与可观测约束。

- 角色定义在 `tools/agent/roles/*.md`（`qa`、`engineer`、`reviewer`、`investigator`、`architect`），含 frontmatter 的 `tools` 与 `write_mode`。`tools.agent.pi.role()` 读取并校验；当前编排器仍走无工具快速路径，`write_mode` 供后续工具模式使用。
- 每次模型调用写入本次尝试目录下的 `<role>.session.jsonl`（`implement`、`review`、`plan`、`plan.refine`），JSONL 格式即 Pi 原生会话格式，供后续 HTML 进度面板只读消费。
- `pi.launch()` 为工具模式薄启动器：注入 `tools/agent/mgip_policy/index.ts` 并把四域合同写入 `<role>.policy.json`。该扩展只在控制器设置 `MGIP_SUBAGENT=1` 或 `MGIP_POLICY` 时生效，交互式 owner 会话保持惰性；被拦截与放行的写操作记录到 `policy-audit.jsonl`。进程内拦截只是第一道防线，控制器仍须在进程外核对真实 git diff。
- `pi.run_process()` 超时后按整棵进程树回收（POSIX 进程组、Windows `taskkill /T /F`），避免孤儿编译器或 Demo 占用句柄。
- `pi.session_usage()` 汇总会话的 assistant turns、token 与费用；`launch()` 的 `max_turns`、`max_cost_usd` 触顶时抛出 `BudgetExceeded`。
- 新增 `tests/agent/test_launcher.py` 覆盖角色加载、会话路径、四域拦截、缺失合同时的 fail-closed、owner 会话惰性、预算熔断与整树回收；`tests/agent/pi_integration.py` 额外断言两个角色的会话文件落盘。

## 验收与证据

- [编排器](tools/agent/orchestrator.py) 读取 SQLite，创建独立 clone 和每次尝试的 detached worktree。只读取提交内容，不包含工作区未提交文件或未初始化的子模块资产。保留每次尝试的目录，需预留空间。
- [Pi 适配器](tools/agent/pi.py) 通过标准输入发送有界上下文。实现和审查使用两个无工具、无 MCP、无扩展的 Pi 进程，每次调用在尝试目录写入自己的 `<role>.session.jsonl`，不从既有会话加载历史。精确替换要求旧文本唯一匹配，新增文件要求旧文本为空。超大任务需拆分。独立会话可以使用同一模型。
- 每个任务在候选提交运行必需检查并审查完整任务 diff。最终 SHA 重新执行全部任务检查与阶段检查。只有 verify 返回 0 才表示当前本地链完整。status/report 返回 0 仅表示查询成功。环境阻塞、失败、未完成或证据损坏均不能通过 verify。
- 状态目录包含 contract.json、state.sqlite、report.md、report.json、repo 以及 attempt-*。从报告的 folder 可定位 manifest.json、review.json、检查 result.json 和原始日志。用 `git -C out/run-001/repo show refs/agent-checkpoints/PILOT-001` 查看候选。没有自动合并、推送或改动主仓库引用。
- 工作树隔离和哈希校验适用于可信本机。构建脚本及候选程序仍具有当前用户权限，SQLite 和证据目录也由该用户控制。只运行经过信任评估的内容。未实现操作系统级隔离、远程 Worker、设备调度、费用计量或自动合并。

## 当前验证范围

- [Validator](tools/validation/cli.py) 支持独立审计、静态合同、显式 CMake/CTest 步骤、超时和产物哈希。audit 列出 CMake 直接引用但未找到的测试文件，未计算平台条件。当前策略保守阻断测试清单不全的构建。RHI 边界 baseline 缺失时保留原脚本警告。
- [CSM 检查](tools/validation/vulkan.py) 使用 `python3 -m tools.validation.vulkan --exe <Demo.exe> --expected <SHA256> --output <新目录>`。仅用于 Windows Ninja Debug，要求 Sponza。执行五组固定场景并核对日志、SDF 与程序哈希，仍需按 [Vulkan 手册](tools/VULKAN_SMOKE_RUNBOOK.md) 核查构建来源、验证层和其他验收项。
- [图像检查](tools/validation/image.py) 使用 `python3 -m tools.validation.image reference.png candidate.png --expected <参考图SHA256> --tolerance 0 --fraction 0 --output <新目录>`。示例要求完全相同。PNG 使用归一化 RGBA，PFM 使用单位比例小端线性 RGB。仅比较同配置同色域的非黑图，输出逐像素最大通道差热图及 metrics.json。门限和参考图需另行批准。
- `PYTHONPATH=. python3 -B tests/agent/pi_integration.py` 用临时配置、合成仓库及回环模拟服务运行真实 Pi CLI，检查扩展注册、两个无工具请求及完整 checkpoint。该测试不访问外部模型。
- [历史 ImGui 案例](tools/agent/examples/imgui-decoupling/README.md) 属于另一分支，旧版的 unified diff 流程与当前适配器不同。当前 M09 尚未验收。默认策略明确阻塞未接通的 Windows Vulkan、Metal 和图像采集，需提供实际平台与受保护资产后才能替换这些条目。

## Agent 静默截图

在 Pi 中执行 `/mgip capture metal`。默认使用 `build-macos-xcode26/Release/Demo`。通过环境变量 `MGIP_DEMO` 指定可信 Demo 路径，选择 Vulkan 或 D3D12 时必须设置。也可以从仓库根目录直接调用。

```sh
python3 -B -m tools.validation.capture --backend metal --exe build-macos-xcode26/Release/Demo --output out/sponza-001
```

[截图入口](tools/validation/capture.py) 使用现有隐藏窗口模式，仍需桌面会话，仍创建 GLFW 窗口、Swapchain 并初始化 ImGui。固定 Sponza、TAA、禁用 DDGI、无 UI 绘制，预热 8 帧、运动 24 帧、停留 8 帧。默认平移，可选 `--motion rotate`。可用 `--expected` 固定 Demo SHA-256，超时默认 180 秒。

每次使用新目录。控制台只输出一行 JSON。成功时读取 png 字段指向的 final.png，其他文件为 runtime.log、metrics.json 和 result.json。退出码 0 表示第 39 帧 PNG 可解码、非全黑，日志与指标符合截图协议。1 表示运行或产物校验失败，2 表示环境或输入阻塞。只有成功时才消费 PNG。截图不证明画质达标、源码与构建一致或验证层无错误。调用前自行确认构建来源，正式回归另需受保护参考图和验收策略。

### 退出与超时验收

`/mgip capture metal 600 60` 将 Demo 总时限设为 600 秒，渲染完成后的退出时限设为 60 秒。两项可省略，默认分别为 180、30 秒。Python 截图和 Vulkan 验证入口均接受 `--timeout` 和 `--shutdown-timeout`。按每个 Demo 进程计时，两个截止时间取较早者，外层任务时限还需覆盖整个矩阵。超时仅说明进程未按期退出，不能据此判定 GPU Hang。

使用带 `[MGIP_SHUTDOWN]` 标记的新构建。验证器要求依次观测到渲染 complete、主循环退出后的 begin、应用与 SDL 析构后的 app-released，再等待操作系统确认进程正常退出。任一标记缺失、顺序错误、异常信号、非零退出、超时或已识别的退出期致命错误日志都会失败。即使 PNG 已写入也不例外。旧 Demo 需要重新构建。

结果的 shutdown 字段包含 PID、最后的渲染标记、阶段、相对时间和退出耗时。render、leaving_loop、app_shutdown、process_exit 分别表示尚未完成渲染、等待离开主循环、应用资源释放中、等待进程最终退出。时间是父进程从合并日志观测的近似值，轮询间隔约 10 毫秒，不作为 GPU 计时。进程退出后才发布的系统崩溃报告未纳入自动采集。

## Phase 0/1 隐藏窗口验收

Phase 1 的参考后端是 Windows x64 / Vulkan 1.4 / MSVC Debug，验收目标是运行时提取完整性；macOS Metal 4 与 D3D12 的运行证据归 Phase 3 parity。Gate 内容与逐项状态见 [Runtime 验收范围](roadmap/phase1/README.md)。

工作入口：

```sh
tools\agent\run_windows.cmd plan  --plan <合同> --policy validation\policies\windows.json --state F:\Temp\mgif-agent\<run>
python -B -m tools.agent.gates --policy validation/policies/windows.json --state <新目录>
tools\agent\run_windows.cmd run   --plan <合同> --policy validation\policies\windows.json --state F:\Temp\mgif-agent\<run>
tools\agent\run_windows.cmd verify --plan <合同> --policy validation\policies\windows.json --state F:\Temp\mgif-agent\<run>
```

`tools.agent.planner` 产出草案（`authorized` 恒为 false），所有者只做"钉 base + 翻授权"。授权前必须先跑 `tools.agent.gates`：它用候选提交建独立 worktree 把策略里所有非 blocked 检查跑一遍，门禁本身写错会在这里暴露（见 [ErrorLog](ErrorLog.md) 的 E-002、E-003、E-008）。

注意：`validation/policies/local.json` 保留 macOS/Windows 的阻塞条目作历史；Windows worker 只使用 `validation/policies/windows.json`，其中不引用任何 blocked 检查。历史证据按原策略保留，不再作为 Gate 条件。见 [重复采样与场景限制](roadmap/phase0/A002-A003-sponza.md)。

## H01 完整工程与运行产物绑定

CMake 工程的每个任务和最终阶段都会先执行内置 `build.project`。即使合同只列出源码检查也会补上完整构建。策略缺失该内置项或试图替换成任意命令时，规划失败。构建执行 Ninja 默认目标图 `all`，检查 Demo 链接产物、CMakeCache、工具链配置和生成的 shader。配置为 BUILD_TESTING=OFF，独立的 CTest 合同、平台验证层和画质回归仍按策略另行验收。

macOS 使用仓库本地策略时，每个 CMake 任务及最终阶段自动加入 `runtime.bound.metal`，复用本次构建的 Demo。显式列出同名检查只执行一次。此检查只接受 macOS Metal Release。既有合同中的独立 smoke 和 image 检查仍需通过，历史报告不追补证据。工具或策略变动后使用新的状态目录，旧报告保留作历史证据。

也可在受信任的工具仓库中单独执行，指定干净且包含退出标记的候选 checkout，输出目录必须不存在。

```sh
python3 -B -m tools.validation.cli check --case runtime.bound.metal \
  --candidate-root /path/to/clean-candidate --output out/h01-run
python3 -B -m tools.validation.verify --output out/h01-run \
  --sha <candidate_sha> --expected <manifest_sha256>
```

- MGIP_CMAKE 可指定 CMake 程序。MGIP_DEPENDENCY_CACHE 指向包含 _deps 与 stb_image.h 的依赖缓存根目录。默认探测本机 build-macos-xcode26。运行阶段不读 MGIP_DEMO。
- MGIP_RESOURCES 指向已初始化并展开 LFS 的 resources 仓库，默认使用工具仓库中的 resources。按候选 gitlink 读取 Sponza 和指定 IBL 的 LFS 指针，只将哈希一致的文件复制到独立运行目录。缺资产会阻塞，不会自动下载或覆盖用户资源。
- 运行前后核对同一候选、构建记录、Demo 和 shader。运行使用隐藏窗口，按原截图及退出协议验收。输出包含 build.project、runtime.bound.metal、environment.json、manifest.json 及 result.json。保留整个目录，另在可信位置记录候选 SHA 和 result.json 中的 manifest_sha256，供离线复核。不要从待复核目录重新推导期望哈希。
- 独立验证只证明产物与运行一致。阶段审批、独立审查及图像参考基线仍需另外完成。

## Phase 2 编辑事务隐藏窗口复验

在已核对构建摘要的 Demo 上运行，输出目录必须不存在。普通截图仍按 H01 执行，事务测试为额外检查。

```sh
python3 -B -m tools.validation.capture --backend metal --exe build-macos-xcode26/Release/Demo --expected <Demo_SHA256> --output <新目录> --editor-transaction
```

固定使用 Sponza，核对帧 1/2/3 的重命名、撤销与重做发布，检查 Save As 重载语义、GLB 长度和摘要、PNG、超时和进程退出。测试 GLB 写入输出目录下的 transaction 子目录，需额外约 132 MB。保留此证据与独立的图像对比结果。覆盖范围见 [Phase 2 记录](roadmap/phase2/README.md)。
