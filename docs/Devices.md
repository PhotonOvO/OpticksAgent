# 本地与跨主机设备调度

在 OpticksAgent 根目录用 Node 24 构建 `npm run build`。下文将 `$CLI` 指向本机受信的 `dist/devices/cli.js` 绝对路径。运行目录必须是干净的隔离候选 Git 根目录。控制器与执行机可以不同，远端必须已通过受信的工具把同一提交准备在独立工作树中。调度器不会推送代码、启动网络服务或更改设备设置。

## 准备执行机

确认使用的工具、资源、设备、运行范围与费用已经授权。将适配脚本和 JSON 配置放到候选不可改写的独立目录，预先创建工作状态目录。下例中的路径、设备标识和摘要需替换成本机值。PowerShell 可用 `(Get-FileHash -LiteralPath $ADAPTER -Algorithm SHA256).Hash.ToLowerInvariant()` 得到脚本摘要。

~~~json
{
  "kind": "worker",
  "version": 1,
  "target": {"platform":"win32","backend":"Vulkan","device":"render-host-1","mode":"capture"},
  "stateDir": "D:/lab/device-state",
  "adapter": "D:/lab/opticks-viewer.mjs",
  "sha256": "<64 位小写 SHA-256>",
  "allow": ["VULKAN_SDK","INCLUDE","LIB","LIBPATH"],
  "timeoutMs": 600000
}
~~~

执行 `node "$CLI" pin --config "$WORKER"`，核对规范化配置和脚本内容，记录输出的 `approval`。pin 只计算摘要，业主仍需审核。远端模式在这一步前额外加 `"inbox": "/Volumes/lab/queue"`，指向受信共享目录的执行机挂载路径。它必须与状态目录分开。主机间同步时钟，确保共享文件系统支持独占创建和同目录原子重命名。队列仅允许授权双方读写。摘要不能认证远端身份或抵御有写权限的伪造者。

## 固定调度目标

下例为控制器的本地配置。跨主机时将对应路由的 `via` 改为 `queue`，删除 `config`，增加 `inbox` 指向相同共享目录在控制器上的挂载路径。远端的程序路径和环境配置始终留在执行机上。

~~~json
{
  "kind": "fleet",
  "version": 1,
  "target": {"platform":"win32","backend":"Vulkan","device":"render-host-1","mode":"capture"},
  "timeoutMs": 600000,
  "routes": [{
    "via": "local",
    "target": {"platform":"win32","backend":"Vulkan","device":"render-host-1","mode":"capture"},
    "config": "D:/lab/worker.json",
    "approval": "<上一步的 worker 审批摘要>"
  }]
}
~~~

用 `node "$CLI" pin --config "$FLEET"` 核对配置，另行确认调度摘要。可声明多个路由，每次按平台、后端、设备、模式精确匹配一个。零个或多个匹配都停止。Windows 的后端可选 Vulkan、D3D12，macOS 可选 Metal、Vulkan，Linux 只接受 Vulkan。实际可用性由脚本探测和复核。运行必须在目标操作系统上执行，WSL 不冒充 Windows。

~~~powershell
# 只在远端队列模式需要。先在执行机的候选目录运行，只接收已经批准的版本和一次任务
node "$CLI" worker --config "$WORKER" --approve "$WORKER_HASH" --revision "$COMMIT" --next

# 再在控制器的候选目录运行。COMMIT 为 40 位小写 SHA，OUT 为独立的空目录
$ID = [guid]::NewGuid().ToString()
node "$CLI" dispatch --config "$FLEET" --approve "$FLEET_HASH" --revision "$COMMIT" --run-id "$ID" --output "$OUT/measurement.json"
~~~

也可用 `--run-id "$ID"` 替换执行机的 `--next`，只接收指定票据。队列只携带运行标识、提交、目标、审批摘要、截止时间与回传证据，不接受任意命令。每个 worker 只处理一项任务。跨主机使用时，双方还需显式授权传输图像和测量文件。

## 接入现有 Opticks

核对的引擎为 Opticks Git 提交 `dd9d9167238aa738d9e85e931d439c4d495d71a7`，依据为引擎内的 `CMakeLists.txt`、`docs/renderer.md`、`tools/viewer/Viewer.cpp`、`src/integration/RenderHost.cpp` 和 `src/rhi/RHIFactory.cpp`。当前只核对源码。未在 Windows 真机构建或渲染，也未运行 macOS Metal。

- 复制 [Viewer 适配器](../examples/devices/opticks-viewer.mjs) 到受信目录，填入 CMake、外部 glTF 和离线依赖源。示例使用 Ninja Release、MGIPViewer 目标、Windows Vulkan 或 macOS Metal。Windows 需已配置的 VS 工具链，macOS 需相应 Xcode 与 SDK。需自行准备和固定构建依赖、动态库、资源及工具链版本。环境只透传基本路径、用户目录、区域、临时目录以及批准的 `allow` 名字，V3 嵌套运行时也要在外层环境清单中授权。
- 设备名应等于执行机 `node -p "require('node:os').hostname()"`。这个示例只按主机独占，不能区分同机多块 GPU。它运行 `MGIPViewer <场景> --output <frame.png> pipeline=Mobile`，核对输出统计的实际后端和 960×540 尺寸。只产出诊断图、请求与回执。capture 模式中 `--output` 仍指定协议保留的 measurement.json 路径，但该文件不应生成。
- 引擎当前 `frame_ms` 来自主机计时并包括回读，不能写为 GPU 帧样本。示例在 benchmark 模式直接拒绝执行。需由工程提供正式计时适配器后，才能复制 [V3 入口](../examples/devices/benchmark-runner.mjs)，填入受信调度模块、fleet 路径及固定审批摘要，按[工作流](GraphicsWorkflow.md)重新锁定。V3 的外层超时应留出排队、执行和校验时间。

## 自定义受信适配器

每阶段独立运行 `node <adapter.mjs> <阶段> <request.json>`，当前目录为候选仓库，输出目录取请求文件的父目录。每步必须等待所有子任务结束再返回 0。脚本需从真实设备取得信息，不能照抄未经核实的请求字段。

| 阶段 | 必须产生的文件及约束 |
| --- | --- |
| probe | `probe.json` 含 `{target,revision,runId}`，必须与请求完全相符 |
| build | 构建生成 `build/viewer.exe`，非 Windows 为 `build/viewer` |
| deploy | 在执行机的独立 `deploy` 目录部署同名程序和依赖，程序字节须与构建产物相同 |
| capture | 运行部署程序，输出 `frame.png`，不得产生正式计时文件 |
| benchmark | 在固定负载下独立计时并另行导出对应的 `frame.png`，提交[测量 JSON](VisualMetrics.md)，包含实际 revision、runId 和设备信息 |

状态目录中的 `<runId>/events.jsonl` 记录阶段起止、退出码和超时。所有使用同一设备的 worker 应共享同一状态目录与设备标识。运行过程中脚本、工作树、可执行文件、票据、图像和测量文件须通过检查。没有有效 `result.json` 或进程非零退出均不能采信。超时、执行失败或控制器中断不会触发自动重试或转发到其他主机。失败可能保留独占锁和已认领票据。先核对运行标识、检查所有相关进程和设备活动，确认结束后由管理员处理遗留锁。新运行使用新目录和新标识，保留失败现场。

构建脚本及引擎程序必须受信。隔离目录、提交检查和摘要不提供容器级安全性。控制器只核对文件一致性，不为上报数据的真实性背书。根目录执行 `node --test tests/devices.test.mjs` 可用临时 Git 仓库、独立本地进程和测试图复验协议，全程不连接真机。
