# Pi Durable 验收记录

## Windows RenderDoc 真实回放

2026-12-24 在 NVIDIA GeForce RTX 5060 Ti、Windows、RenderDoc 1.43、rdc-cli 0.6.1、Pi 及 Durable 1.11.0 上验证。外部工程为 Opticks 92620ef，使用已有 out/win Debug 渲染库。场景为 CornellBox，Mobile Vulkan，960×540。外部工程和设备设置未修改。

原始 MGIPViewer 通过 CPU 回读显示，按呈现帧序号抓取在目标退出时未得到文件。另在工程外复制 tools/viewer/Viewer.cpp，按原 Ninja 参数编译链接。首次 poll 成功后通过 RenderDoc App API 开始抓取，重新提交相同场景，在第二次 poll 完成时结束抓取。由 rdc capture 启动临时程序，得到 4,114,486 字节的诊断帧。运行时报告缺少 lilienstein_4k.ktx2，本次不验收环境光或画质。

- 独立使用具名 rdc 会话复核 info、passes、draws、pipeline 35、events 和 counters。文件 SHA-256 为 62caa89dc69702a6943e6612806f46b9b0e9d802d6eaa96bdfc33a7ca58731bf。
- npm run test:gpu 在真实 ConPTY 中提交 /gpu，关闭终端，确认同一 Host 完成，重开 Pi 查看 /report 和 /trace。149 个事件、13 个 Pass、51 个 Draw、7 个 Dispatch，E35 为 TriangleList、PSO 331。64 个 GPU Duration 样本中，E332 对应 vkCmdCopyImageToBuffer。事件编号并不连续。
- npm test 覆盖异常关闭清理、计时单位、缺失能力、文件变化、按任务去重、重开数据库后给指定会话附加证据及工具调用。模型部分使用离线替身。未验证其他 GPU 厂商、其他 API 或跨进程设备互斥。

### 事件详查、预设抓帧与模型实测

- 一次 Pi 原生 Astra 订阅任务成功调用 capture_overview、capture_pipeline、capture_duration，返回首绘 E35、PSO 331、E332 拷贝 141.312 微秒，并指出无法据此确认 Shader 瓶颈。只发送帧摘要，新增反射工具未做在线模型测试。
- /gpu-event 指定 E294 ps，得到 TriangleList、图形管线 620、fragmentHdrMain 入口、12 条绑定记录、PS Invocations 518400 和 VS Invocations 3。首个颜色目标与独立 rdc rt 294 导出的 PNG 哈希一致。资源 189 导出 4 MiB，纹理 639 成功导出。源码输出为空，记录 SOURCE_UNAVAILABLE。
- 在同一环境以独立预设启动上述显式抓帧 Viewer，自动采集、回放并与首份 Capture 对照。两份 SHA-256 不同，149 个事件、13 个 Pass、51 次绘制、7 次派发一致。最高回放样本均为 E332。不能用该结果确认画质或性能改善。
- 真实 Pi ConPTY 在 OPTICKS_TEST_EVENT 设置为 294 ps rt 时验证终端关闭后事件回放、重新连接和 /gpu-diff 展示。预设变更、重复启动保护与空源码处理有隔离测试。

## 角色、模型路由和执行轨迹

在 packages/pi-opticks 目录复测。以下测试均离线执行。

| 命令 | 已验证的行为 |
| --- | --- |
| npm test | 4 项通过。验证宿主隔离、角色工具权限、技能注入、预算降级、网关请求格式及重新打开数据库后的轨迹 |
| npm run test:tui | 使用真实 Pi 和 ConPTY，关闭终端后完成延迟检查，重连可查 /report、/trace 和 /profiles，未知角色被拒绝 |
| npm run test:recovery | 两种工具中断场景均通过，可重放工具恢复执行，不可重放工具未重复产生外部效果 |

模型响应和网关 HTTP 请求使用测试替身。此轮未实测 Gemini、DeepSeek 或 Astra 在线推理，也未验证真实网关账单。下方订阅实测对应早期版本。

## Windows 终端实测

使用 Windows ConPTY 和 Node 24.5.0。三个 Pi 进程分别启动独立终端，禁用会话恢复，显式加载本地包。真实订阅使用已安装的 Pi 1.9.1，独立 Host 使用 Pi Durable 1.11.0。时间为 2026-12-23 UTC。

| 时间 | 实测事件 |
| --- | --- |
| 15:18:28 | 第一个 Pi 打开，提交延时 20 秒的 Astra 请求 |
| 15:18:31 | 强制关闭第一个终端，确认 Pi 已退出 |
| 15:18:32 | 第二个 Pi 在任务面板和 /tasks 中看到同一任务处于等待，随后也退出 |
| 15:18:55 | 后台工具 host_clock 返回 UTC 时间，GPT-6.3 Astra 在回答里返回该时间 |
| 15:18:58 | 只读观察请求确认原 Host 已完成，观察端禁止启动进程 |
| 15:18:59 | 第三个 Pi 的任务摘要和 /report 均显示完成结果 |

实测回复为 `OPTICKS_LIVE_OK 2026-12-23T15:18:55.116Z`。所有终端关闭、任务结束后，Host 通过空闲退出检查。另用 Pi 1.11.0 和本地计时任务完成离线终端测试。测试使用临时项目，不修改全局信任配置。

## Host 和项目隔离

同一请求 ID 并发提交两次只创建一个任务，冲突载荷和非法延迟被拒绝。未授权的模型请求被拒绝。不同工作树分别保存状态。强制终止 Host 后重新打开 SQLite，原定时任务由新进程完成，再次重开仍能查询相同结果。未安装开机服务，未做断电、长时间刷新授权或工程修改验收。

## 工具执行中断恢复

在包目录执行 `npm run test:recovery` 进行两项离线测试，或执行 `npm run test:recovery:live` 进行真实订阅测试。真实测试要求 Pi 的 openai 订阅授权剩余有效期超过六分钟，探针只读登录状态。失败时保留本地临时目录。成功时销毁临时存储。

迁入包内后复测了 OAuth 与两种离线情况。真实模型两轮回复、一次逻辑工具调用、一个工具结果，恢复后正确回答随机标记，未完成任务和提交数均为零。此轮用量记录为 331 输入和 42 输出。

1. 首个子进程提交一次输入。模型请求 read_probe，工具按任务 ID 保存一个随机 memo。父进程收到工具进入执行阶段的通知后强制结束子进程，不调用正常关闭逻辑。
2. 确认进程已退出后，父进程才生成本次回答所需的随机标记。第二个进程只得到工作目录和恢复用的 ID，不接收 memo 或答案。
3. 第二个进程重新打开同一 SQLite 库，核对会话、原提交、工具任务仍存在，调用 resume 并等待原提交。可安全重放的工具重新进入执行函数，必须取回原 memo，读出新生成的标记，并由模型原样回答。
4. 最终记录必须只有一个用户输入、两轮助手回复、一条工具调用和一条匹配的工具结果。工具函数实际进入两次。所有待处理任务和提交清零。
5. 离线反例不声明 replay safe，在终止前追加一次写入。恢复后检查工具结果为 interrupted，文件只有一条记录。它验证了本次中断没有导致自动重放。模型主动重发新请求以及 Git、设备操作的幂等性仍需单独设计。

## 自主调查验收

在同一 CornellBox 帧上，用真实 Pi 终端输入 /gpu、文件和自然语言问题，没有给定事件或纹理编号。关闭终端后，Astra 通过 Pi 原生订阅在同一个 Durable Host 中调查 E294、E132、E332，并沿 E294 的 shadowMap 描述符继续查询资源 291。重新打开 Pi 后 /report 显示结论和两份 PNG 路径。颜色目标 224 与独立导出一致。额外调用 capture_investigate 的能力只属于带问题的任务。

首次采样把 E132 记为 126.592 微秒，而独立三次复测均为 1.824 微秒。随后增加三次采样中位数与波动范围。使用真实 Vulkan 回放和离线模型复核修改，E332 为 141.344 微秒，E294 为 20.800 微秒。没有为改动后的统计逻辑再次消费在线额度。只验证此设备、此帧的诊断能力。

在包目录运行 npm test 覆盖授权隔离、输入事件校验、缓存、检查上限、统计排序和数据库重开。实机复测需设置 OPTICKS_RDC_EXE、OPTICKS_TEST_RDC。npm run test:gpu 使用真实本地回放，npm run test:gpu:live 还会使用一次 Astra 订阅任务并在临时目录保留结果，仅在明确授权后运行，选择具有可导出颜色目标的可信帧。
