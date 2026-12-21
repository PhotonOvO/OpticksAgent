# 连续执行与图形实验操作手册

本分支提供可选执行路径和独立评测工具。旧清单不打开新模式。实验室需自行提供真实引擎、独立验证器、采集程序与隐藏题目。以下命令在控制器仓库执行，PowerShell 中按实际目录设置变量。状态目录置于引擎和控制器之外。

## 输入与执行

```powershell
$env:PYTHONPATH = $ValidatorRoot
python -B -m tools.agent.lab inspect $Engine
python -B -m tools.agent.runtime --goals $Profile
python -B -m tools.agent.mission --root $Engine --profile $Profile --policy $Policy --out $Plan --draft-only "保留画质，优化 Bistro_ML"
```

ValidatorRoot 指包含 tools/validation 的受信仓库根目录。inspect 只检查入口、版本标识和设备列表，不证明驱动或登录可用。Profile 使用 V2 Goal 清单，声明项目可写范围、固定验收、模型和预算。正式规划另用全新的 Plan 路径并去掉 --draft-only，会调用真实模型。计划把原始请求附在每个 Goal 上，模型只补充目标、依赖和上下文。检查 proposal.json 的约束、未知项与验收时机。只有业主原先授权的范围可执行。草案始终 authorized=false，执行前按项目授权流程签发 pinned goals.json。

可选 --memory 指向 JSON 数组。每项含 project（inspect 的项目摘要）、sha、platform、expires（Unix 秒）、evidence、fact。只有精确匹配 --platform、仓库和提交且未过期的记录进入规划提示。保留外部证据，勿录入密钥。

```powershell
python -B -m tools.agent.macro plan --root $Engine --goals $Goals --policy $Policy --state $State
python -B -m tools.agent.macro run --root $Engine --goals $Goals --policy $Policy --state $State
```

continuous=true 使 Engineer 持续处理同一任务。Pi 工具会话按合同、模型、Goal、锚点与文件权限分区。会话在 sessions 下，计费和面板读取单次增量。普通失败保留私有候选，权限变化重建会话。每轮反馈为不可信数据。候选修复可用文件上限为业主预授权列表。检查点保留基线、父提交、变更、反馈与轮次。原始日志只保存在受信本机。恢复用 resume，合同或控制器版本改变时另开状态目录，保留旧目录供审计。

native_edits=true 只影响 tools 模式下的外部 Engineer。Codex 或 Claude 在一次性文件副本中编辑，禁用任意 Shell，控制器审查差异后写回。仅限可信本地运行，临时目录不提供 OS 沙箱。需要强隔离时使用受控虚拟机。独立对照 D 必须另起原生 Codex 会话，不使用该适配器。控制器只推进隔离仓库，不自动推送。

## 图形验收

通过受信验证器的 steps 串联采集程序和下列命令。使用绝对解释器或 {python}，将 {root} 和 {out} 由验证器展开。将 graphics-metrics.json 声明为检查 outputs。控制器读取摘要，最终以完整验收和独立组合复验为准。实验图像依赖 Pillow、NumPy。

```powershell
python -B -m tools.agent.device --serial $Serial --state $Lease run --apk $Apk --activity $Activity --out $Telemetry
python -B -m tools.agent.device --serial $Serial --state $Lease recover
python -B -m tools.agent.recapture $Events --base $Base --root $Engine
python -B -m tools.agent.experiment $Manifest --protocol $Protocol --protocol-sha256 $Hash --root $Engine --output $Output
```

run 会安装指定 APK。仅在已有授权时加 --allow-refresh。recover 只用于确认旧进程退出后处理未释放的租约。设备工具保存系统日志与温度、显示状态快照，显示间隔由 SurfaceFlinger 的实际呈现时间戳计算。禁止用 dumpsys 轮询时间充当帧时间。

- 所有文件引用为 {file,sha256}，相对于清单目录。recapture 的 before、after 各含 workload、capture、binary、event。事件文件由可信回放工具生成，字段为 sha、binary_sha256、capture_sha256、workload、pass、resource、binding、eid、output_ok。前后输出分别失败与成功。此命令检查归属，不能替代真实重捕获。
- Protocol 冻结 base_sha、settings、regions、limits、noise_fps、temp_min、temp_max。settings 必含 scene_hash、camera_hash、resolution、quality、driver、sdk、gpu、device、build、seed、animation、exposure、color_space。regions 为像素矩形数组，右下边界不含。limits 含 min_ssim、max_local、max_flicker、max_rgb。SSIM 按整块亮度统计；flicker 为相邻帧亮度误差变化。阈值先校准再冻结。
- Manifest 在 Protocol 字段外增加 candidate_sha、pairs。每对含 first（base 和 candidate 轮换）、base、candidate。每轮含唯一 id、sha、settings、binary、validation=true、capture_during_timing=false、backend、validation_report、present、frames 与可选 scopes_ms（作用域到耗时样本数组）。报告含 backend、sha、binary_sha256、enabled、errors；present 含 id、source=display、refresh_hz、temperature_c、intervals_ms。frames 为按时间排序的截图引用，至少两张。正常轮次需 600 秒，至少三对。
- 生产者必须在控制器外可信环境运行并独立封存数据。摘要防止误配，不能证明上游未伪造。CPU / GPU scope 单独命名，缺失时不能声称定位瓶颈。

## 留出集

```powershell
python -B -m tools.agent.lab schedule $Tasks --seed 730
python -B -m tools.agent.compare $Results
```

Tasks 为 JSON 数组，每项有 task、category、cluster、base、protocol。调度输出为评测管理员保管，使用 trial 交付匿名候选。Results 每行一个 JSON，除原字段外添加 group、repeat、verified、violation、interventions、over_budget、seconds、cost。验证和违规为布尔值，人工介入为次数，缺失费用为 null。隐藏评测者负责重建和判定。重复轮次与缺组会被拒绝，未满足所有门槛以非零退出。评分器不会自动执行付费盲测。

## Windows 样例与实际边界

[Windows profile](opticks-windows.profile.json) 和 [Windows policy](opticks-windows.policy.json) 是一对预检输入。前者只演示 Pass 边界，已有检查通过时会直接满足该目标。为新需求配置能真实检测缺失行为的验收器，避免让无关的绿灯代表功能完成。混合 CLI 示例中的 runtime.resize 和 test.agent.cases 需要对应项目策略，不能直接套用其他项目的验证器。

- 在已初始化 MSVC x64、Vulkan SDK、Ninja、CMake 和依赖源的终端中运行。build.opticks 用于 Windows 引擎工作树，构建 Viewer、Blender 宿主并执行 CTest。若指定 V2 的 build.project 则继续使用其原始实现。它对 Demo 产物的要求不适用于独立 Opticks。
- 使用 --installed 代替 --apk 可以启动设备已有包。设备工具产生 display.json 原始显示间隔和 telemetry.jsonl 系统记录。采集结果含运行 ID、PID、设备、APK SHA-256 和电池温度（temperature_source=battery），电池温度不能视作 GPU 温度。可用 --warmup 指定预热秒数。正式验收还需可信工具绑定 APK 与源提交，补齐定时截图和验证报告。
- Python 测试需把控制器根目录和含 tools/validation 的仓库根目录按此顺序放入 PYTHONPATH。执行 python -B tests/agent/pi_integration.py 可用本地回环服务验证真实 Pi CLI 的两次会话计量，不会调用外部模型。
- 当前提供候选恢复、签收前后证据核验、规划草案、实验数据验收和评分入口。未提供自动生成的独立隐藏题、各驱动专用采集器或无人监督授权。已有委托需要新增权限或改变硬性验收时，重新生成并审核清单。工具副本模式与原生不限工具的工作区模式不同。


显式执行 python -B tests/agent/recovery_matrix.py 可在临时仓库运行十个控制器中断点，每个重复三次。该测试以异常模拟中断，使用替代模型，不能证明真实断电、远程服务或设备驱动的恢复行为。
