# OpticksAgent · Pi TUI 与 Durable Host

P1 支持后台文本任务、断开后继续、重新查看进度和结果。后台只发送命令中提供的文字，唯一的模型工具 host_clock 读取宿主当前 UTC 时间。不会读取前台聊天、代码或执行工程命令。原控制器、模型策略和验证流程不受影响。

## 使用

本工作树的 .pi/settings.json 已登记相对路径的 Pi Package。新检出后在项目根目录使用 Node 24 安装依赖。运行实验需要自己的 Pi OpenAI 订阅授权。

~~~powershell
npm ci --prefix packages/pi-opticks --omit=dev --ignore-scripts
pi
~~~

项目扩展需要 Pi 的项目信任。只想临时加载时可以在仓库根目录使用 `pi --no-approve -e ./packages/pi-opticks`。也可以在其他工程通过 `pi -e <包的绝对路径>` 启用。未安装全局包。后台使用 Pi 的 openai 登录，前台的 /model 不影响它。

| Pi 命令 | 作用 |
| --- | --- |
| /bg-check 30 | 离线延迟 30 秒，返回实际唤醒时间和宿主 PID |
| /bg 给出排查 TAA 拖影的三个对照实验 | 使用订阅模型 GPT-6.3 Astra 后台回答 |
| /bg --after 45 请调用 host_clock 并返回 UTC 时间 | 延迟 45 秒再发起模型请求 |
| /tasks | 查看最近 25 个任务以及较早的活动任务 |
| /report | 查看最新任务 |
| /report 任务编号 | 查看指定结果，接受唯一前缀 |

看到“已交给后台”才代表提交已经持久化。已有任务时，输入框上方显示进度或最近结果的摘要，长结果通过 /report 查看。状态刷新间隔约 1.5 秒。任务按 Git 工作树根目录区分，非 Git 项目按启动目录区分。使用同一用户、同一工作树和相同数据目录重新打开即可找回。

## 执行约束

- 本地进程通过 Windows 命名管道或 Unix 域套接字通信。每个项目一个写入宿主，owner.lock 仅用于互斥。任务索引保存在 Durable 文档中，延迟唤醒和模型执行由 Harness 负责。任务提交 ID 用于请求重试去重，重新手打命令会创建新任务。
- 运行目录默认为用户主目录下的 .opticks-agent/durable-v1，可通过 OPTICKS_STATE_HOME 指定私有目录。此处包含连接凭据、用户输入、结果和会话数据。请勿共享、提交或存入项目。主机凭据、API Key 和 Pi 登录文件不写入任务库。
- 后台独立于终端运行，清空活动任务且无访问后约 30 秒退出。下次查询已有任务时会重新打开存储。Host 异常退出后，重新打开 Pi 或调用 /tasks 可恢复。没有安装系统服务，不保证关机、注销或宿主进程退出后仍自动执行。
- 模型通道只使用授权的 OpenAI OAuth，临近过期时委托 Pi SDK 刷新。授权失效须通过 Pi 登录处理。没有 API Key 或其他模型回退。最长延迟 86400 秒，单次输入最多 8000 字符。P1 未实现后台任务取消或跨机器同步。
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
