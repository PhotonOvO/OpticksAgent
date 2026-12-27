# 独立 QA 与并行候选

先在控制器根目录运行 `npm run build`。以下 PowerShell 示例使用受信任的工程、测试脚本和独立运行目录。真实调用需要额外授权。离线测试运行 `node --test tests/qa.test.mjs tests/graphics-workflow.test.mjs`。

## 固定验收用例

在 `brief.txt` 说明输入格式、正确结果和边界条件。先检查将发给模型的内容，确认可披露后再使用输出中的审批哈希。单次提案使用 DeepSeek Flash，独立于工程计划的调用次数。

~~~powershell
node dist/cli.js qa --plan plan.json --id P1 --input brief.txt
node dist/cli.js qa --plan plan.json --id P1 --input brief.txt --live --approve "$QA_HASH" --output proposal.json
node dist/cli.js qa-attach --plan plan.json --id P1 --input proposal.json --runner "$DRIVER" --output draft.json
~~~

也可以离线准备 `proposal.json`，直接执行最后一条命令。每组允许 1 至 32 个用例，标识与输入分别唯一。

~~~json
{
  "vectors": {
    "cases": [
      {"id":"edge","purpose":"右边界钳制","input":"width=8,x=8","expected":"7"}
    ]
  }
}
~~~

业主负责复核预期值，并提供工程外独立的 `.mjs` 驱动脚本。控制器在候选工作树中以 Node 启动脚本，`process.argv[2]` 是含 `id`、`input`、`revision` 的 JSON 字符串。脚本应对该版本运行实际检查，成功时只打印一条 JSON，例如 `{"id":"edge","observed":"7"}`。控制器逐字比较观测值，检查脚本 SHA-256、候选版本和工作树。模型只能提出数据，无法指定脚本。

草案清空所有阶段的授权。业主复核后才能启用阶段、生成新审批哈希并运行。每个阶段会重跑此前所有已锁定的用例。常规检查或 QA 不通过会阻止测量，修复沿用原有次数和时间限制。复验时会核对用例、驱动和观测值摘要。请保持脚本原位。工作树隔离不能阻止恶意程序读取宿主文件，应在可信或另有系统隔离的环境中执行。

## 同一基线并行实施

准备一份各阶段均已审核授权的 V3 计划和一份 `spec.json`。也可从[研究记录](Research.md)导出后进行审核。下面假定每个候选最多调用 24 次，且 P1 已配置[锁定测量](GraphicsWorkflow.md)。

~~~json
{
  "parallel": 2,
  "totalCalls": 48,
  "rankPhase": "P1",
  "variants": [
    {"id":"compact","design":"压缩可见列表后批量提交绘制"},
    {"id":"tiles","design":"按屏幕分块裁剪可见物体"}
  ]
}
~~~

每批 2 至 8 个不同设计，并发数为 1 至 4。所有候选共享同一基线、授权范围、验收条件和单项预算。每个候选只追加自己的设计文字。`totalCalls` 必须覆盖所有候选的调用上限总和，它不限制供应商费用。省略 `rankPhase` 时只汇报各候选的验证状态。

~~~powershell
$common = @("--repo", $REPO, "--state", $NEW_DIR, "--plan", "plan.json", "--spec", "spec.json")
node dist/trials.js plan @common
node dist/trials.js run @common --live --approve "$BATCH_HASH"
node dist/trials.js verify @common --approve "$BATCH_HASH"
~~~

先审阅 `plan` 输出的全部候选和总预算，使用其中的 `approval`。首次运行要求工程外的新目录，每个候选有独立工作树和日志。相同设备的测量在进程内排队。多个进程共用设备时需配置同一 `deviceLockDir`，设备被占用时检查会停止。

查看 `batch.json`、`results.json` 和各候选目录。复核命令从各自的日志与原始测量重算，保留失败现场，拒绝模拟回复冒充正式结果。排名只使用通过复验的最终提交，输出只供审阅。任一候选不合格或指定排名但无优胜者时返回 2。命令不会自动采纳、合并或推送结果。
