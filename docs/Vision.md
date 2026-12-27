# 多帧画面诊断

使用同一场景、设备、画质和摄像机轨迹，分别从基线与候选版本导出有固定帧序的图片。诊断程序读取本地图片，不连接 GPU，不自动调用模型。默认输出只包含统计、位置、版本和指纹。工具不改动计划、验收规则或 Git 引用。

## 运行

在仓库根目录使用 Node.js 24 构建。下面的参数指向两份独立的采集清单。

~~~sh
npm run build
node dist/vision/cli.js --baseline base/frames.json --candidate next/frames.json
~~~

下面的清单仅演示格式。用实际构建提交和每张图片原始文件的 SHA-256 替换示例值。可传入 `--expected-baseline` 和 `--expected-candidate` 核对独立提供的完整提交。未指定时，程序只能检查清单中声明的版本互不相同。

~~~json
{
  "revision": "0123456789abcdef0123456789abcdef01234567",
  "environment": {
    "device": "device-01",
    "driver": "version-1",
    "backend": "Vulkan",
    "scene": "CornellBox-v1",
    "camera": "pan-v3-seed42",
    "quality": "high-v1",
    "colorSpace": "linear-sRGB",
    "width": 1280,
    "height": 720
  },
  "frames": [
    {
      "index": 120,
      "image": "scene120.exr",
      "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    },
    {
      "index": 121,
      "image": "scene121.exr",
      "sha256": "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"
    }
  ]
}
~~~

- 两边的环境、帧号和采样长度必须一致。相机标识应包含运动轨迹、步长、随机种子和抖动序列，场景与画质标识应包含资源版本、曝光和动态分辨率策略。工具无法自行核实提交与实际设备。
- 图片只能来自清单同目录。拒绝符号链接、路径穿越、重复文件名、跳帧、指纹漂移、换编码和未知字段。每份清单最多 512 KiB、240 帧、134217728 像素。单帧最长边 16384，最多 8388608 像素、96 MiB。两组图片合计最多 1 GiB。长序列应分段，保留相邻段间一帧重叠以检查边界。
- 支持与[单帧验收](VisualMetrics.md)相同的 8 位 PNG 和 P6 PPM，按原通道值除以 255 对比。没有自动执行 sRGB 线性化、跨色域变换或预乘转换。
- Radiance HDR 支持 `-Y H +X W`、RGBE 原始数据和逐通道 RLE，要求 LF 头部和单位曝光，不支持旧式重复码。格式参考 [Radiance color.c](https://raw.githubusercontent.com/LBNL-ETA/Radiance/master/src/common/color.c)。
- OpenEXR 只支持无扩展标记的 v2 单部件扫描线文件，原点为零、窗口相同、递增 Y、连续区块、RGB 或 RGBA、全分辨率 HALF/FLOAT 通道、无压缩或 ZIP/ZIPS。对比时需保持相同的通道类型、窗口和颜色属性。文件布局见 [OpenEXR 文档](https://openexr.com/en/latest/OpenEXRFileLayout.html)。
- HDR 和 EXR 直接使用解码的浮点值。负值和大于 1 的值分别计数，可能属于正常光照。NaN 和正负无穷均报告第一个位置和总数，跳过有问题的通道及受影响的相邻差分。数字统计包含存在的 alpha 通道。

## 判断结果

`spatial` 统计同帧同通道的候选值减基线值，`temporal` 统计该残差与上一帧残差之差。两组统计均包括有效通道样本数、RMSE、最大绝对误差以及最差帧和像素的有符号差值。坐标原点在左上角。每帧 `hotspots` 还列出最多四个 RMSE 最大的非零区域，按每边最多 8 块划分。只有一帧时 `temporal` 为 `null`。稳定偏色会产生空间误差，交替闪烁还会产生时间误差。两段视频未正确同步也会放大时序误差，程序不重投影、不推断根因。

退出码 0 表示报告成功生成，2 表示发现非有限通道且已保留报告，1 表示输入或调用无效。所有报告均为 `diagnosticOnly`，不能直接用作画质通过结论。`evidence` 是确定性数值报告的摘要，独立于后续审查意见。正式验收仍需[批准的独立策略和采集器](GraphicsWorkflow.md)。

也可从 `dist/vision/analysis.js` 导入同步函数 `analyzeSequences(baselinePath, candidatePath, options)`。选项有 `expectedBaseline`、`expectedCandidate` 和下节所列的 `bridge`、`frame`、`question`、`approve`。

## 可选的本机图文审查

对指定帧生成一对新的 RGB PNG 缩略图，最长边 768 像素。丢弃原始文件元数据和 alpha，HDR 预览使用 `(max(x,0)/(1+max(x,0)))^(1/2.2)`，RGB 中的非有限值显示为品红。缩略图可能丢失单像素细节。首次命令只输出 `review.approval` 和预览指纹，不启动脚本。

~~~sh
node dist/vision/cli.js --baseline base/frames.json --candidate next/frames.json --bridge "$BRIDGE" --question "检查阴影边界" --frame 120
~~~

审核本机脚本、依赖、图片分享权限与问题后，再在完全相同的命令末尾添加 `--approve "$HASH"`。审批摘要覆盖脚本真实路径、内容指纹、数值证据、问题及预览图。工具不会自动安装或选择推理模型。仅使用受信任的本地独立 `.mjs` 脚本。脚本以独立 Node 进程运行，仅保留必要的 Windows 系统环境变量。进程不具备系统沙箱隔离，脚本自身仍可能访问磁盘或联网。授权启动脚本不扩大模型、费用和上传权限。

标准输入为单个 `opticks.vision-review.v1` JSON，包含 `question`、`frame` 和 `images.baseline`、`images.candidate`。每张预览包含 `width`、`height`、`mimeType`、`sha256` 和 `base64`。标准输出必须是单个 JSON，包含 `summary`、`observations` 和 `usage`。每条观察仅含缩略图整数坐标 `x`、`y` 及 `note`，最多 32 条。用量对象必须记录实际 `requestedModel`、`servedModel` 和字符串数组 `routing`。脚本上限 512 KiB，执行上限 30 秒，输出上限 64 KiB。拒绝越界坐标、通过标记和任意额外字段。审查仅供参考。

## 隔离复验

~~~sh
node --test tests/vision.test.mjs
~~~

测试使用临时生成的二进制样本和本地进程替身，覆盖帧配对、闪烁、非有限值、RGBE、PNG、EXR、审查权限和数据变更。没有验证真实引擎效果、厂商采集工具兼容性或在线模型推理。
