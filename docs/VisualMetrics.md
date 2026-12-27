# GPU 帧耗时与画质验收

用同一台设备、同一版本驱动、同一个后端、场景、镜头、分辨率和画质分别测量基线与候选。先独立预热，再按固定区间取每帧的 GPU 时间。关闭抓帧和诊断工具，另起一次确定性运行导出对应 `firstFrame` 的图像。禁止把 RenderDoc 重放事件或 Xcode 诊断计数当作正式帧耗时。

## 运行对比

从仓库根目录编译，再指定两个测量文件和由业主批准的独立策略文件。

```sh
npm run build
node dist/cli.js compare --baseline baseline/run.json --candidate candidate/run.json --policy policy.json
```

这条命令只比较已有证据。接入独立采集器、绑定候选提交、锁定基线和策略时，见[图形工作流](GraphicsWorkflow.md)。建议把验证器、策略、基线和采集输出放在工程师不可写的独立目录中。不要使用模型生成的数字或截图作为运行证据。

## 测量文件

基线和候选采用同一种格式。下面的数字、提交和样本数只演示格式，实际验收要由受信采集器填写，采样区间要足以评估尾延迟。

```json
{
  "revision": "0123456789abcdef0123456789abcdef01234567",
  "runId": "sample-run-1",
  "mode": "benchmark",
  "environment": {
    "device": "test-device-01",
    "driver": "1.0",
    "backend": "Vulkan",
    "scene": "CornellBox-v1",
    "camera": "fixed-seed42",
    "quality": "high-v2",
    "width": 1280,
    "height": 720,
    "warmupFrames": 120,
    "firstFrame": 120
  },
  "gpuMs": [10.05, 9.96, 10.12, 10.03, 9.99],
  "image": "frame.png"
}
```

- `revision` 为 40 位小写 Git SHA。单独对比时可省略 `runId`，受控运行应原样回传本次分配的标识。只有 `benchmark` 模式能参与验收。
- 两次 `environment` 和样本数必须完全一致。设备标识应精确到同一台设备，场景、镜头和画质标识要覆盖资源版本、轨迹、随机种子及设置。`gpuMs` 为按时间顺序排列的连续帧样本，单位毫秒，从 `firstFrame` 开始，含首帧。每组 5 至 65536 个样本，禁止携带预热帧、非正值或非有限值。
- `image` 只允许同目录下以英文字母、数字、下划线或连字符开头的 PNG 或 PPM 文件名。单图上限 96 MiB、16777216 像素。测量和策略文件各限 2 MiB UTF-8 JSON。拒绝符号链接和未知字段。
- 支持非隔行 8 位 RGB / RGBA PNG 和二进制 RGB PPM（P6，最大值 255，头部以单个空白字节结束）。两图的编码类型、尺寸、通道数和 PNG 颜色元数据须一致。直接比较编码通道值，包括 alpha。暂不支持 HDR、调色板、动画或跨色域转换。

## 验收策略

下面的阈值只作格式示例。采集器和候选不得声明、替换或放宽这些条件。

```json
{
  "minSamples": 5,
  "minGpuGainPct": 10,
  "maxP95RegressionPct": 0,
  "maxNoisePct": 5,
  "maxRmse": 0.01,
  "maxAbs": 0.05,
  "roi": {
    "x": 100,
    "y": 200,
    "width": 160,
    "height": 80,
    "maxRmse": 0.002,
    "maxAbs": 0.02
  }
}
```

| 字段 | 计算方法 |
| --- | --- |
| `minSamples` | 各组连续帧最小数量 |
| `minGpuGainPct` | 基线 P50 减候选 P50，除以基线 P50，换算为百分比。P50 取中位数 |
| `maxP95RegressionPct` | 候选 P95 减基线 P95，除以基线 P95，换算为百分比。P95、P99 使用向上取整的排序序号，P99 仅报告 |
| `maxNoisePct` | 各组相对中位数的绝对偏差中位数（MAD）除以本组 P50，换算为百分比 |
| `maxRmse`、`maxAbs` | 所有通道分量在 [0,1] 区间内的均方根误差和最大绝对误差上限 |
| `roi` | 可选的额外区域检查，原点在左上角，不能取代全图检查 |

`pass` 仅在全部门槛通过时为真。未达标项列在 `failures` 中，`quality.worst` 标出绝对误差最大的第一个像素位置、通道和两侧原始字节值。证据损坏、环境不符、格式不支持或数据不足会直接报错。报告的 `hashes` 分别记录两份测量文件、两张图和策略实际读取字节的 SHA-256，供外部核对。

## 复验和限制

执行 `npm run build` 和 `node --test tests/visual-metrics.test.mjs` 可以离线复验。测试使用合成样本，只检查验证器行为。构建后也可从 `dist/verification/metrics.js` 导入同步函数 `compareFiles(baselinePath, candidatePath, policyPath)`、`loadBaseline(baselinePath, policyPath)` 或 `compareMeasurements(baseline, candidate, policy)`。内存接口中的 `image` 传入编码文件的 `Uint8Array`，不会产生文件摘要。

哈希只能绑定数据内容。设备身份、构建来源、温控、样本真实性和截图帧号由外部采集器负责。MAD 和分位数无法证明统计显著性，单帧误差也无法覆盖时序闪烁。正式验收还需独立重跑、保留原始数据并检查场景覆盖。
