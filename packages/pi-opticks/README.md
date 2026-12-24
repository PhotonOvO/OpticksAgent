# OpticksAgent · Pi TUI 与 Durable Host

Pi Native TUI 提交后台文本任务，Pi Durable 管理会话和恢复。只发送本次提交的文字、角色指令和授权工具结果。没有前台历史、工程文件、Shell 或设备访问权限。

## 使用

本工作树的 .pi/settings.json 已登记相对路径的 Pi Package。新检出后在项目根目录使用 Node 24 安装依赖。运行实验需要自己的 Pi OpenAI 订阅授权。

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
| /tasks | 查看最近 25 个任务以及较早的活动任务 |
| /report | 查看最新任务 |
| /report 任务编号 | 查看指定结果，接受唯一前缀 |

看到“已交给后台”才代表提交已经持久化。已有任务时，输入框上方显示进度或最近结果的摘要，长结果通过 /report 查看。状态刷新间隔约 1.5 秒。任务按 Git 工作树根目录区分，非 Git 项目按启动目录区分。使用同一用户、同一工作树和相同数据目录重新打开即可找回。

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
