# 离线比较多个渲染候选

先按[性能与画质验收](VisualMetrics.md)为同一个已批准的实验保存基线、固定策略和各候选的测量文件与图片。每个候选对应一个独立 Git 提交。比较过程只读取这些文件，不启动应用、调用模型或更新集成引用。

```sh
npm run build
node dist/cli.js rank --baseline baseline/run.json --policy policy.json --candidate a/run.json --candidate b/run.json
```

每个候选使用一次 `--candidate`，至少提供一项。脚本也可从构建产物 `dist/verification/experiments.js` 导入同步函数 `rankCandidates(baselinePath, candidatePaths, policyPath)`。

## 如何阅读结果

- `entries` 按输入顺序保留各项结果，`index` 从 0 开始。有效测量含提交、图像与测量文件的 SHA-256、性能及画质指标。所有未通过的条件列入 `failures`，即使速度最快也会因画质失败而出局。
- 缺失、损坏或不可比的测量记为 `invalidEvidence`，附 `reason` 分类，其他候选仍可参评。用 `compare` 单独检查该文件可获得具体错误。
- 可解析的基线同提交项记为 `baselineRevision`。多个可比较结果指向同一个提交时，所有重复项均记为 `duplicateRevision`。重复测量应由受信采集器按照预先冻结的采样规则整理为一个结果，避免挑选有利的运行。
- `ranking` 只含全部通过的提交。优先选择 GPU P50 更低的候选，同值时依次比较 P95、全图 RMSE、全图最大绝对误差，最后按完整提交号升序确定顺序。此规则只用于复现排序，微小耗时差异仍可能落在噪声范围内。
- `winner` 返回排名第一的完整提交号，全部出局时为 `null`。它是建议，不能代替独立复验或扩大授权。

## 防止混用基线

比较前先校验基线可读且噪声满足策略。每项测量必须使用同一份基线 JSON、基线图和策略的实际字节，任一已比较的数据出现摘要漂移都会中止本轮排名。共享摘要保存在报告的 `hashes` 中，交付前还应与已批准的外部记录核对。保留所有输入和报告，包括失败候选，以便重新比较。

离线回归使用 `node --test tests/experiments.test.mjs`。测试覆盖候选淘汰、重复提交、稳定排序、基线噪声与摘要变化，未包含真机性能验收。
