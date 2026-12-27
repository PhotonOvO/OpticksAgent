# 工程记忆与本地材料研究

运行 `npm run build` 后使用 `node dist/research/cli.js help`。知识库、研究目录和输出草案均保存在工程之外。研究命令没有工程写工具，只能提出待审批的原型。所有模型输入和结论仍需业主审阅。

## 从已经验收的运行积累经验

~~~powershell
node dist/research/cli.js memory-import --library "$LIB" --state "$RUN"
node dist/research/cli.js recall --library "$LIB" --filter query.json
node dist/research/cli.js revoke --library "$LIB" --id "$FACT" --reason "测量设备标识不准确"
~~~

首次导入时 `$LIB` 是新 SQLite 文件路径，`$RUN` 指向受信任的 V3 运行目录。导入以只读事务打开 Journal，运行 `verify` 并要求状态为 COMPLETE。库内记录原运行目录和摘要。每次召回都重验原始运行，原文件缺失、校验失败、事件链变化的来源列入 `stale`。不要删除原状态或锁定验收材料。重复导入同一事件链不会重复记录。撤销使用 `matches` 里的完整事实 ID，保留原因与时间，重复导入不恢复已撤销记录。该撤销仅影响研究知识库，不影响原工程的决策。

示例 `query.json` 如下。独立召回命令的相对 repo 路径从当前工作目录解析。

~~~json
{
  "repo": "../engine",
  "phase": "Lighting",
  "revision": "0123456789abcdef0123456789abcdef01234567",
  "mode": "live",
  "file": "src/Probe.cpp",
  "hardware": { "device": "lab-1", "driver": "1.0", "backend": "Vulkan" }
}
~~~

- 要求引擎仓库实际路径一致，匹配阶段、运行模式与完整版本。可指定原基线、阶段验收提交或最终提交。可选 `file` 应匹配记录适用的文件或模块目录。
- `decision` 为采用并落地的设计及复查条件。失败教训只收录分类和原始证据引用，避免复制命令输出。相同项目可能跨设备共享这类经验。
- `experiment` 来自已验收阶段的测量证明。必须指定完全相同的设备、驱动、后端。使用前还应核对返回的场景、视角、画质、采样条件及阈值。历史结果不能给新版本授予通过结论。离线替身记录通过 `mode: "offline"` 单独查询。

## 准备论文与原型研究

只使用业主选择的小型 UTF-8 文本。可提供本地 Markdown、纯文本、TeX 或源码节选。PDF 需要先转为文本，本命令不会上网搜索或获取论文。每份文件上限 2 MiB。行号从 1 开始，首尾均包含，省略范围表示全文。每个 ID 在研究内唯一。相对材料及模板路径从 spec 文件所在目录解析。

~~~json
{
  "question": "比较两种 Probe 更新方案，说明采样偏差和显存带宽风险",
  "template": "reviewed-template.json",
  "materials": [
    { "id": "paper", "path": "paper.md", "from": 30, "to": 80 },
    { "id": "shader", "path": "update.hlsl" }
  ],
  "limits": { "calls": 4, "seconds": 3600, "callSeconds": 300, "maxContextBytes": 60000 }
}
~~~

模板是业主准备的完整 V3 plan。工程目标、写入范围、保护区、检查、验收策略、模型路由与工程预算均由模板指定。常规和工程角色默认使用 `deepseek/deepseek-v4-flash`，战略角色可用 `gpt-6.3-astra`。只有明确批准时才选择计量通道 `gemini/gemini-4-neon`。

可选的 `memory` 字段含 `library` 路径、上面的 `filter` 对象和 `ids` 数组，最多五个经人工选择的完整事实 ID。此时库和 repo 相对 spec 解析。查询版本须等于模板基线，阶段须在模板中。每轮开始前及导出时均重查事实。撤销、漂移或来源失效时停止使用，启动新研究以移除这些材料。

~~~powershell
node dist/research/cli.js prepare --dir "$STUDY" --spec spec.json
node dist/research/cli.js status --dir "$STUDY"
~~~

`$STUDY` 必须是新目录。准备过程只读本地输入，固定材料段落、文件 SHA-256、模板、选中的历史记录、逻辑调用预算及绝对截止时间。输出中含潜在私有文本，禁止提交或发送给未授权人员。确认可向服务端分享后，才将输出里的 `approval` 作为下列 `$HASH`。

~~~powershell
node dist/research/cli.js advance --dir "$STUDY" --approve "$HASH" --live --steps 1
node dist/research/cli.js status --dir "$STUDY"
node dist/research/cli.js advance --dir "$STUDY" --approve "$HASH" --live --steps 2
node dist/research/cli.js draft --dir "$STUDY" --approve "$HASH" --id "$PROTOTYPE" --output candidate.json
node dist/research/cli.js batch --dir "$STUDY" --approve "$HASH" --output "$NEW_DIR"
~~~

研究按提炼主张、反驳与对照实验、提出两个或三个原型的顺序推进。每次默认运行一轮，可用 `--steps 3` 连续执行。只有 `advance --live` 会调用模型，固定采用 DeepSeek Flash。它会发送问题、模板意图和约束、选中的原文段落及来源摘要、历史提示和先前结论。每项主张、反驳、方案须引用存在的来源、行号和该行中的连续原文。引用通过仅证明文本能够在指定行找到，结论合理性仍需复核。

- 手动在研究目录创建 `PAUSE` 可在轮次之间停止。移除标记后继续运行 `advance`。截止时间从 prepare 开始，暂停不延长预算。修改外部材料不会自动影响已固定的摘录。
- 调用先持久化扣减。格式错误、引用无效、超时或调用失败消耗次数。正常失败可以在原预算内再次手动推进。进程恰在外部请求期间退出会留下 `pending`，拒绝自动重复发起请求。核实服务端状态后如需继续，请保留现场并创建新的研究。限制针对逻辑调用，模型服务账单不在此单元验收。
- `draft` 的原型 ID 取自设计轮的返回值。每个候选须单独指定新文件。草案只在原 design 末尾追加方案、资料指纹和研究记录标识，并将所有阶段设为未授权。它仍需新一轮 V3 审批和独立实验。不要将研究审批哈希用于工程运行。
- 研究库和事件校验适用于受信任的本地目录，不能防御拥有完整文件控制权的攻击者。模型意见不拥有命令执行权，也不能作为验收结果。

`batch` 将全部原型导出到新目录，生成未授权的 `plan.json` 与 `spec.json`。默认并发数为 2，建议总调用上限为原型数量乘以模板的单次运行上限。先核对每个方案、预算与测量阶段，再按[并行候选流程](QAAndTrials.md)重新审批。导出不会执行原型。

隔离复测运行 `node --test tests/research.test.mjs`。测试使用本地临时仓库、构造的测量夹具和注入式模型替身，不验证真实论文结论、在线模型或 GPU 设备。
