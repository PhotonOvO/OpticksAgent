# 从 GPU 诊断到工程验收

已有 V3 计划可以单独选择两项能力。阶段的 `diagnostic` 为模型提供基线帧线索。`benchmark` 要求独立采集器对该阶段及后续阶段的实际集成提交重新测量。两者都不设置默认阈值，不授权新增文件写入或扩大预算。

## 1. 带入诊断

在 Pi 中完成本地回放，通过 `/tasks` 找到任务编号，然后执行以下命令。替换示例编号和提交前缀。

~~~text
/gpu-export 1234abcd --source "../engine" --revision 92620ef
~~~

在控制器仓库运行以下命令。示例用 PowerShell，变量指向本地、未提交的文件。先安装根依赖并构建。若只使用 V3 独立采集，可以跳过导出和 attach。

~~~powershell
npm ci
npm run build
node dist/cli.js attach --plan "$PLAN" --id "$PHASE" --input "$DIAGNOSTIC" --output "$DRAFT"
~~~

`attach` 只新建草案。阶段必须存在且尚未绑定诊断，声明的完整提交必须等于计划的 `base`。任何变化都需要重新计算并确认审批哈希。审核时注意，接受该计划后，模型可能收到相对源码路径、符号、资源 ID 和帧指纹。诊断不会触发仓库文件的自动读取。帧版本来自人工声明，同名符号和资源边只供调查。工程变化后，模型会收到 `baselineIsCurrent: false`。

## 2. 固定采集器和验收文件

在引擎仓库和候选工作树之外，准备受信的独立 Node.js 采集脚本、原始基线 JSON、同目录参考图片和独立策略。格式见[性能与画质验收](VisualMetrics.md)。确保这些输入不受候选控制。将脚本依赖、编译器、资源版本及设备权限固定在验证环境中。

~~~powershell
node dist/cli.js benchmark-lock --runner "$RUNNER" --baseline "$BASELINE" --policy "$POLICY" --device-lock-dir "$LOCKS"
~~~

命令只读文件。确认输出的 `base` 和 `device`，将整个 `benchmark` 对象放入草案相应的 `phases[i].benchmark`。它包含采集器、基线、策略的绝对路径，以及覆盖脚本、基线 JSON、参考图片、策略原始字节的摘要。包含本机路径的草案仅供本机审批，不提交仓库。

可选参数 `--device-lock-dir` 指向已经存在的独立本地目录。在同一设备上并行发起实验时，各控制器应使用相同目录和完全相同的设备标识。锁文件名为 `gpu-<设备名的 SHA256>.lock`，内容为运行标识。控制器独占创建锁，采集脚本成功退出并核对归属后释放。非零退出、超时或崩溃可能留下锁。须人工核对运行标识、确认设备和采集器已空闲，再由管理员清除遗留锁。它不阻止未接入此协议的程序使用设备。

### 外部脚本契约

控制器以干净的候选工作树为当前目录，无 shell 执行以下命令。超时由 `limits.checkSeconds` 和剩余总时间共同限制。子进程只继承计划指定的环境变量组及白名单。

~~~text
node <runner.mjs> <output/measurement.json> <candidate SHA> <runId>
~~~

脚本从 `process.argv.slice(2)` 取三个参数。每次输出到新的独立目录。脚本需核实当前提交，使用该提交构建并部署，按锁定条件采样，将实际构建提交写入 `revision`，原样回传 `runId`，将图片写入同目录。外部构建产物放在工作树以外。写完后应等待所有测量活动结束再返回 0。设备或工具不可用时返回非零，并在输出目录保存无凭据的失败证据。缺数据不得填入估计值。

只有业主认可的受信脚本才能执行上述工作。控制器能检查文件和报告的一致性，无法证明脚本报告的硬件读数为真。进程隔离与环境白名单不能替代针对不受信任代码的操作系统沙箱。特定引擎的部署和测量脚本、设备和正式阈值由实际项目提供。

## 3. 执行、复验与恢复

~~~powershell
node dist/cli.js plan --repo "$REPO" --plan "$DRAFT"
# 审核路径、写入范围、阈值和预算后，使用对应的批准哈希
node dist/cli.js run --repo "$REPO" --plan "$DRAFT" --state "$RUN" --approve "$HASH"
node dist/cli.js benchmarks --state "$RUN"
node dist/cli.js verify --state "$RUN"
~~~

- 任务原有检查已经全绿时，需要主动开发的任务应在审批前设置 `decision: "required"`。基线提交自身无法作为优化候选通过阶段门禁。
- 普通累计检查通过后，逐个复跑当前和此前已配置的采集器。错误提交、旧运行标识、条件不同、证据丢失和采样噪声超限会阻止阶段通过。可复现的指标超限可触发现有有界修复，重新测量后再审查。
- `benchmarks` 列出已记录的尝试和报告，包括失败项。根据 `runId` 可在运行目录下的 `measurements/<runId>/` 找到原始数据。模型审查可收到数字、策略和环境标识，不会附带图片文件。
- `verify` 和 `export` 重新读取已接受阶段的原始测量、图片和外部锁定输入，复算并核对审批证据。请保持文件原位。复算不发起新测量。
- 长任务见[受控进程恢复](Supervisor.md)与[保守费用路由](StrictRouting.md)。多个完整结果可通过 [rank](Experiments.md) 比较。排序不写入工程或自动修改批准计划。

## 4. 本地隔离验证

根目录的 `npm test` 构建并执行控制器套件。`tests/graphics-workflow.test.mjs` 用临时 Git 仓库、独立测试进程和生成的单像素图片验证协议及拒绝路径。Pi 子包另跑 `npm --prefix packages/pi-opticks test` 和 `npm --prefix packages/pi-opticks run test:recovery`。这些测试不产生真机画质、性能或长期在线稳定性结论。
