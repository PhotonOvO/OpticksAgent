# OpticksAgent · Pi TUI 与 Durable Host

Pi Native TUI 提交后台任务，Pi Durable 管理会话和恢复。RenderDoc 抓帧和回放在本地执行。模型只接收提交的文字、角色指令和授权工具结果，无法直接启动程序或访问工程文件。

## 使用

本工作树的 .pi/settings.json 已登记相对路径的 Pi Package。新检出后在项目根目录使用 Node 24 安装依赖。使用 Astra 需要 Pi OpenAI 订阅授权，本地 RenderDoc 命令无需模型登录。

~~~powershell
npm ci --prefix packages/pi-opticks --omit=dev --ignore-scripts
pi
~~~

项目扩展需要 Pi 的项目信任。只想临时加载时可以在仓库根目录使用 `pi --no-approve -e ./packages/pi-opticks`。也可以在其他工程通过 `pi -e <包的绝对路径>` 启用。未安装全局包。默认后台使用 Pi 的 openai 登录，前台的 /model 不影响它。

| Pi 命令 | 作用 |
| --- | --- |
| /bg-check 30 | 离线延迟 30 秒，返回实际唤醒时间和宿主 PID |
| /bg 给出排查 TAA 拖影的三个对照实验 | 使用订阅模型 GPT-6.3 Astra 后台回答 |
| /bg --after 45 请调用 host_clock 并返回 UTC 时间 | 延迟 45 秒再发起模型请求 |
| /gpu 文件.(rdc\|gputrace\|trace\|atrc) 问题 | 通过 Astra 订阅自主分析 RenderDoc / Xcode Metal / Instruments / MetalPerfTrace 捕获 |
| /gpu 文件.(rdc\|gputrace\|trace\|atrc) | 本地回放/解析可信的 Capture |
| /gpu-grab 预设名 | 启动预设应用并抓帧 |
| /gpu-event 编号 EID | 详查指定事件 |
| /gpu-diff 编号A 编号B | 对比两份回放摘要 |
| /gpu-export 编号 --source 仓库根 --revision 提交前缀 | 把已完成的快照导出为本地 V3 诊断 JSON |
| /bg --capture 编号\|文件.(rdc\|gputrace\|trace\|atrc) 问题 | 授权后台 `graphics` Agent 读取指定回放编号，或直接传入本地 Capture 文件自动分析 |
| /tasks | 查看最近 25 个任务以及较早的活动任务 |
| /report | 查看最新任务 |
| /report 任务编号 | 查看指定结果，接受唯一前缀 |

看到“已交给后台”才代表提交已经持久化。已有任务时，输入框上方显示进度或最近结果的摘要，长结果通过 /report 查看。状态刷新间隔约 1.5 秒。任务按 Git 工作树根目录区分，非 Git 项目按启动目录区分。使用同一用户、同一工作树和相同数据目录重新打开即可找回。

## Apple Metal / Instruments / MetalPerfTrace（macOS）

除 Windows RenderDoc（`.rdc`）外，在 macOS 上 `/gpu` 按扩展名自动分发到 Apple 官方命令行工具（无需额外环境变量，也支持用 `OPTICKS_GPUDEBUG_EXE` / `OPTICKS_XCTRACE_EXE` / `OPTICKS_METALPERFTRACE_EXE` 指定绝对路径）：

| 扩展名 | 后端工具 | 分析内容与 Agent 流程 |
| --- | --- | --- |
| `.gputrace` | `/usr/bin/gpudebug`（macOS 27+） | 目录包校验与指纹；自动 `profile load` / `profile run`，按 encoder `stageMs` 排序分账、硬信号（Partial Render / Register L1 溢出）、compute 粒度检查、帧级 occupancy/LLC/bandwidth；`/gpu-event` 与 `capture_investigate` 通过 `:d` 跨树读取真实 shader 绑定并导出 color0/depth/`@texN` PNG |
| `.trace` | `/usr/bin/xcrun xctrace` | 目录包校验与指纹；解析 TOC 与关键表（温控 `SystemThermalState`、电池功耗 `SystemPowerLevel`、进程 CPU%、`potential-hangs`、`metal-gpu-intervals`、`OSSignpostIntervals` 等）；`/gpu-event` 按 EID 下钻对应 schema 明细行 |
| `.atrc` | `/usr/bin/metalperftrace` | 单文件校验与指纹；通过 `metalperftrace overview --json --include-state-transitions` 解析进程内存/Metal 占用/CPU P-E 核分布/磁盘 I/O，以及每个 Metal Layer 的 FPS、Frame-On-Glass、CPU Begin-to-Present、On-GPU、Next Drawable Wait、Shader Compilation 与 MetalFX 统计 |

~~~text
/bg --capture "/path/to/Frame.gputrace" 研究这帧的渲染流程、Pass 依赖关系和最慢瓶颈
/bg --capture "/path/to/PowerProfiler.atrc" 总结帧率、卡顿尖峰、CPU/GPU 占比和 MetalFX 表现
/bg --capture "/path/to/System.trace" 检查是否存在温控降频、Hang 或 CPU 热点
/bg --capture "captures/Cornell Box.rdc" 这帧慢在哪里？
~~~

## RenderDoc

在装有 RenderDoc 和 rdc-cli 的 Windows 上，先用 PowerShell 检查 Python 回放模块和 Vulkan 层，然后在同一窗口启动 Pi。Host 仅接受显式设置的本地 rdc.exe 绝对路径。旧 Host 要等空闲退出后才会继承新环境。

~~~powershell
rdc doctor
$env:OPTICKS_RDC_EXE = (Get-Command rdc.exe).Source
pi
~~~

### 给出文件和问题

在 Pi 原生 TUI 输入一行即可。路径有空格时用双引号包住。只打开可信的本机文件。

~~~text
/gpu "captures/Cornell Box.rdc" 这帧慢在哪里？检查最贵绘制的输入绑定和输出纹理，判断是否存在着色器瓶颈。
~~~

附带问题会使用 Pi 的 OpenAI 订阅登录和 Astra，不回退到其他服务。问题、帧摘要、事件标签、绑定名、Shader 入口和反射、计数器、纹理尺寸及通道极值可能发给模型。文件参数、本地导出路径、PNG、原始帧、Buffer 和 Shader 源码不会作为工具结果发送。模型没有看到图像像素，不能据此确认视觉效果。

Host 先回放并尝试采集三次 GPU Duration，按三次均有效的事件中位数排序，另列最大值超过中位数两倍的尖峰。重复采样失败会标记警告。Astra 可以在四轮预算内选择最多四组不同的事件与纹理，细查后再追踪输入。RenderDoc 按任务串行执行。收到提交提示即可关闭 Pi。回到同一工作树用 /tasks 查看进度，/trace 查看 EID 和导出数量，/report 查看结论、统计和本地 PNG 路径。调查完成后，/report 会在本地 Durable 状态目录保存完整文本报告，末尾列出报告和纹理路径。只分析首个 mip 和切片。默认输出取对应 Pass 的首个颜色目标，缺少时尝试深度目标。无附件的事件可能没有可导出的纹理。

### 跨项目调查与渲染研究

在 Pi TUI 输入以下任一问题。路径中的空格需用双引号包围，选项写在抓帧路径之后、问题之前。

~~~
/gpu "captures/game.rdc" 研究角色渲染方案，找出关键 Pass、上下游纹理和耗时
/gpu "captures/game.rdc" 这是一个 Unity URP 项目，为什么透明物体发黑？
/gpu "captures/game.rdc" --engine ue 研究这帧 GI 的生产和消费链
/gpu "captures/game.rdc" --source "../renderer" --revision abc1234 分析 GPU Driven 的剔除和绘制
~~~

- 默认只读指定抓帧。不会搜索当前项目源码或根据文件名猜引擎。可用 --engine 指定 unity、urp、hdrp、ue、opticks、custom 或 unknown。帧内推断要求至少两类不同信号，提示与推断冲突时采用通用指南。/trace 显示本次追加的引擎、API 与研究技能。
- 仅 --source 显式绑定本地 Git 仓库根目录。提交时固定 HEAD，忽略工作区修改。可用 --revision 给出抓帧版本的 7 至 40 位提交前缀。declared-match 仅表示用户声明与 HEAD 一致，unverified 表示未提供版本。revision-mismatch 或 unavailable 时继续分析帧，跳过源码匹配。scan-failed 表示本地检索失败。
- 从着色器入口、Pass 名和绑定名选取最多 32 个标识符，在已提交的常见 Shader、C++ 与 C# 文件中查找同名词。模型只收到版本匹配状态、帧内符号与命中次数。/report 在本地列出每个符号前三处文件和行号。不要把路径或私密源码写进问题正文。
- 依赖图最多 48 条边，每条最多 12 个资源。对最多 4 个高频资源采集使用历史，超过 24 条时保留首尾各 12 条。关注同名 Pass 和屏障，结合事件类型、实际绑定和纹理统计复核。没有足够数据时不能推断完整管线或断言某种渲染技术。
- 运行真实研究验收需要设置 OPTICKS_TEST_RDC、OPTICKS_RDC_EXE、OPTICKS_TEST_RESEARCH=1 和 OPTICKS_TEST_PROJECT（本地 Git 根目录），然后执行 npm run test:gpu:live。该测试使用 Pi 订阅并保留本地证据。

不附问题时，/gpu 仅在本地回放，无需模型凭据。相对路径以 Pi 当前目录为准，支持带空格的路径。以下编号替换成 /tasks 中对应的唯一前缀。

~~~text
/gpu "captures/Cornell Box.rdc"
/tasks
/report 1234abcd
/trace 1234abcd
/bg --capture 1234abcd 结合 EID 判断最慢事件是绘制、计算还是拷贝，列出还需要的测量
~~~

在上面这组命令中只有最后一条会调用模型，自动选择 graphics。可同时加 --model。会话可读取摘要、标记名、事件编号和指纹，提交前确认允许向所选服务分享。原始文件和本地路径不作为工具结果发送。不要在问题中粘贴敏感路径。未附加 capture 的 graphics 仍只有时钟和显存估算工具。

| 附加工具 | 本次回放快照 |
| --- | --- |
| capture_overview | API、事件统计、文件指纹、缺失能力 |
| capture_passes | 前 128 个 Pass，含事件范围、Draw 和 Dispatch 计数 |
| capture_draws | 前 64 个 Draw |
| capture_pipeline | 默认首个 Draw，事件任务取指定 EID 的拓扑及管线 ID |
| capture_duration | RenderDoc 回放中 GPU Duration 最高的 10 个事件，原始单位秒，报告转成微秒 |
| capture_bindings | 指定事件最多 128 条阶段、集合、槽位和名称 |
| capture_shader | 指定阶段的入口、Shader ID、输入、输出和常量缓冲反射 |
| capture_invocations | 指定事件可用的绝对调用次数，最多 24 行 |

### 向 V3 工程任务交付诊断

在原工作树中用 /tasks 选取已完成的本地回放、事件详查或带问题的 /gpu 任务，指定与抓帧对应的源码仓库和 Git 提交。示例中的编号及版本需替换成自己的值。

~~~text
/gpu-export 1234abcd --source "../engine repo" --revision 92620ef
~~~

命令从 Durable 查询持久化快照，无需重新回放或调用模型。只有仓库 HEAD 与声明的 7 至 40 位提交前缀一致且与原任务源码记录无冲突时，才会在项目状态目录创建新的 JSON 并显示路径。符号检索只读取指定提交。声明版本相符不证明该帧由该提交构建。

文件格式为 opticks.gpu-diagnostic.v1，保留帧 SHA-256、完整提交号、适配器、API、最多 32 个 Pass、16 个 EID、每事件最多 8 个绑定名和 12 条同名符号的相对源码路径及行号，总计不超过 24 KiB。事件优先采用探针和着色器样本，普通本地回放可能只有 EID。Instruments 和 MetalPerfTrace 的编号表示表或图层，不能当作着色器绑定。没有可用的 Pass 或事件时拒绝导出。

原始采集、源码内容、绝对路径、模型回答和验证结论均不进入文件。导出只提供诊断线索，不扩大 V3 写权限，不能用于画质或性能验收。相对路径、符号及事件名称仍可能包含项目敏感信息，交付前请检查内容和授权范围。

若快照有依赖图，`dependencies` 最多保留 12 条候选关系。`from` 和 `to` 为导出 Pass 数组的零起始下标，`resources` 最多列出 8 个资源 ID。同名 Pass、倒序关系和范围之外的目标不会建立连接。关系不完整时不能仅据此断定资源来源。下一步见[绑定到工程计划与独立验收](../../docs/GraphicsWorkflow.md)。

### 查看具体事件

~~~text
/gpu-event 1234abcd 294 ps rt
/gpu-event 1234abcd 294 ps source texture=639 buffer=189
/report 事件任务编号
/bg --capture 事件任务编号 结合绑定表和反射解释该事件，并列出仍需验证的假设
/gpu-diff 任务编号A 任务编号B
~~~

编号和资源 ID 仅为示例。EID 不连续，从回放报告选取。/gpu-event 会核对原帧 SHA-256 并重新回放，产生单独的任务编号。反射阶段可选 vs、ps、cs、gs、hs、ds。rt 导出首个颜色目标，texture 和 buffer 按资源 ID 导出，不是绑定槽号。source 需要同时指定阶段和捕获内可用的调试源码。资源导出限制为 64 MiB，纹理最多 16,777,216 像素。空文件不算成功。导出路径只显示在本地 /report。提交事件任务给模型会共享绑定名和反射摘要，不提供本地路径、图片、二进制或源码。/gpu-diff 仅比较相同适配器和 API 下已记录的有序 Pass 结构，列出各自的最高耗时事件，不比较画质或给出性能验收结论。

### 使用本地抓帧预设

在工作树外创建受信任的 JSON 文件。只登记允许启动并在抓帧后退出的程序，参数不要放凭据。示例中的路径和帧号需按实际应用填写。

~~~json
{
  "demo": {
    "exe": "D:/Demo/viewer.exe",
    "cwd": "D:/Demo",
    "args": ["scene.gltf"],
    "frame": 30
  }
}
~~~

在启动 Pi 前设置 OPTICKS_CAPTURE_PRESETS 为该 JSON 文件的绝对路径，同时设置 OPTICKS_RDC_EXE。执行 /gpu-grab demo 后由 Host 调用 rdc capture，自动回放并在 /report 显示路径。CLI 等待抓帧 60 秒。提交后如果预设内容发生变化，任务停止。应用启动后若意外中断且没有写入完成记录，恢复时返回 RDC_CAPTURE_INTERRUPTED，先检查残留进程和文件再决定是否发起新任务。

/gpu 处理已有 .rdc。普通呈现程序可用 RenderDoc UI 抓帧，离屏工作负载可能需要显式 StartFrameCapture 和 EndFrameCapture。按任务 UUID 隔离 rdc 会话，在同一 Host 中串行回放。文件大小或修改时间变化、回放前后摘要不同会拒绝结果。每个 CLI 调用限 90 秒和 16 MiB 输出。缺少可选数据会显示 UNAVAILABLE，不能按零耗时解释。诊断采样不能替代固定设备、负载和画质的正式计时。

在本包目录安装开发依赖后，可设置 OPTICKS_TEST_RDC 为可信且有绘制和 GPU Duration 的本地文件绝对路径，运行 npm run test:gpu。测试在独立状态目录中启动真实 Pi，关闭终端后等待同一个 Host 完成回放，再开 Pi 查看报告和轨迹，不调用在线模型。另设 OPTICKS_TEST_EVENT 为有效的事件参数（如 294 ps rt）可复测终端事件详查和对比。

## 角色与调度

在 Pi 输入 /profiles 查看内置角色。每个任务选择一个模型，可用 --model 覆盖角色默认值。参数放在需求之前，顺序不限。

~~~text
/bg --profile graphics 估算 3840×2160 RGBA16F 四倍采样单层渲染目标的基础显存
/bg --profile architect 比较延迟回收和每帧等待 GPU 空闲的影响
/bg --profile reviewer --model astra 评审这个改动：描述符在提交三帧后复用
/bg --profile reviewer --model flash --after 30 检查下面的接口设计
/trace
/trace 任务编号前缀
~~~

| 角色 | 默认模型 | 技能（均含 evidence） | 可用工具 |
| --- | --- | --- | --- |
| general | astra | 通用证据分析 | host_clock |
| architect | astra | design-review | 无 |
| graphics | astra | gpu-triage | gpu_footprint、host_clock |
| reviewer | flash | design-review | 无 |

gpu_footprint 计算未压缩基础层字节数，不包含对齐、mipmap 或驱动开销。技能来自包内固定 SKILL.md，作为指令注入。技能无法自行增添权限。受 Harness² 启发，通用和领域指令分开维护。提交时记录技能、角色、模型、轮数以及指令与工具定义的 SHA-256 指纹。会话保存当时的指令，工具实现仍使用当前包版本。未实现自动改写或择优采纳。

/trace 从 Durable 会话读取已提交的模型轮次、token 数、工具名与成败，不显示输入、工具参数、输出或推理正文。/report 查看回答。模型 ID 是 Pi 记录的值，无法据此验证网关后端身份。旧任务可能缺少角色版本。

### 可选网关

- astra 固定使用 Pi 的 openai/gpt-6.3-astra 订阅。不会跨服务回退。
- flash 和 neon 只使用显式设置的 OPTICKS_PI_GATEWAY_KEY，经 Pi 原生 OpenAI 兼容接口访问项目网关 https://tokenapi.happyelements.net/v1。精确请求 deepseek/deepseek-v4-flash 或 gemini/gemini-4-neon。不会从其他 Pi 账号取密钥。未启用网关时请显式指定 --model astra。
- 仅业主批准后设置 OPTICKS_PI_ALLOW_NEON=1。按 UTC 当日或 OPTICKS_BUDGET_SINCE 到 OPTICKS_BUDGET_UNTIL（不含结束日）的网关消费判断。达到 OPTICKS_PAID_BUDGET_USD（默认 30）或提交时查不到预算，改选 flash。提交后固定模型，执行时若授权或预算失效则停止。消费检查不预留额度，并发和账单延迟可能导致超支。Pi 本地费率占位值不用于结算。
- Host 在启动时继承上述环境。变更配置后等待旧 Host 空闲退出再提交。不要把密钥写进仓库或提示词。

## 执行约束

- 本地进程通过 Windows 命名管道或 Unix 域套接字通信。每个项目一个写入宿主，owner.lock 仅用于互斥。任务索引保存在 Durable 文档中，延迟唤醒和模型执行由 Harness 负责。任务提交 ID 用于请求重试去重，重新手打命令会创建新任务。
- 运行目录默认为用户主目录下的 .opticks-agent/durable-v1，可通过 OPTICKS_STATE_HOME 指定私有目录。此处包含连接凭据、用户输入、结果和会话数据。请勿共享、提交或存入项目。主机凭据、API Key 和 Pi 登录文件不写入任务库。
- 后台独立于终端运行，清空活动任务且无访问后约 30 秒退出。下次查询已有任务时会重新打开存储。Host 异常退出后，重新打开 Pi 或调用 /tasks 可恢复。没有安装系统服务，不保证关机、注销或宿主进程退出后仍自动执行。
- Astra 通道只使用授权的 OpenAI OAuth，临近过期时委托 Pi SDK 刷新。授权失效须通过 Pi 登录处理。没有 API Key 或其他模型回退。最长延迟 86400 秒，单次输入最多 8000 字符。未实现后台任务取消或跨机器同步。
- “已完成”表示对应的存活检查或模型回答成功，不代表代码、构建或 GPU 验收通过。

## 复测

在包目录安装开发依赖，Windows x64 使用 node-pty 的预编译二进制。默认终端测试使用本包固定的 Pi，可设置 OPTICKS_PI_CLI 为本机 Pi 的 JavaScript 入口文件。

~~~powershell
npm ci --ignore-scripts
npm test
npm run test:tui
npm run test:live
~~~

前两种测试离线执行，最后一个明确消耗 ChatGPT 订阅额度。终端测试创建独立临时项目，在三个不同的伪终端中启动真实 Pi 并读取渲染出来的文本。第一次提交后关闭，第二次在延迟阶段查询再关闭，等待到计划执行时间以后再用禁止启动宿主的客户端检查同一进程。最后第三次打开 Pi，验证已完成状态和 /report 结果。成功后等 Host 空闲退出并清除测试数据。失败时保留临时目录。

在 Windows ConPTY、Node 24.5.0、用户安装的 Pi 1.9.1 和 Durable 1.11.0 上完成真实订阅测试。也在包内 Pi 1.11.0 上完成离线终端测试。主仓使用 npm test，[验收记录](Acceptance.md) 还包含工具执行中断恢复的复测方法。
