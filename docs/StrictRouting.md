# V3 控制器的保守费用路由

在启动已经获批的 run 或 resume 之前，为当前进程设置环境变量。在 PowerShell 中可使用以下命令。

~~~powershell
$env:OPTICKS_STRICT_BUDGET = "1"
~~~

此开关只作用于本次进程的 V3 BudgetedRuntime。恢复任务时需继续设置。它不批准新模型或新增费用，不影响 Pi 后台任务和直接调用 PiRuntime 的 research 命令。默认关闭，保留现有网关故障时放行的策略。

- 开启后，每次准备把一个逻辑请求发给 Gemini Neon 时都重新查询网关，最多等待 5 秒，禁用重定向。免费 DeepSeek 和 Codex 请求不查询。Codex 配额耗尽后的 Neon 备用通道也执行同样检查。
- 使用 OPTICKS_GATEWAY_KEY，或 Pi 登录配置中 Gemini / DeepSeek 的网关密钥。密钥缺失、查询失败、超时、空账单、金额格式异常或金额达到 OPTICKS_PAID_BUDGET_USD（默认 30 美元），均跳过 Neon，改用 DeepSeek Flash。检查 usage.requestedModel、usage.servedModel 和 usage.routing 可复核降级原因。
- 默认窗口为 UTC 当日，跨日后自动更新。指定 OPTICKS_BUDGET_SINCE 或 OPTICKS_BUDGET_UNTIL 时，固定窗口须包含当前日期，结束日期不计入。网关模型名按 gemini-4-neon 子串匹配（含供应商前缀），自定义 OPTICKS_PAID_MODEL_PATTERN 可扩大统计范围。
- 两种模式都固定使用 gemini/gemini-4-neon 和 deepseek/deepseek-v4-flash，忽略 OPTICKS_PAID_MODEL 和 OPTICKS_FREE_MODEL 的重映射。路由器可将旧的 google/gemini-4-neon 别名映射到同一个 Neon 路由。计划和直接 Pi 调用要求使用完整的正式标识。

这是调用前的费用快照检查。账单延迟、其他并发任务和同一 Pi 会话的后续回合仍可能导致实际金额超出阈值。需要硬上限时，应由计费网关独立执行额度控制。

运行 npm run build 后，使用 node --test tests/strict-routing.test.mjs 做离线复查。测试以本地替身验证路由与异常，不验证真实账单。
