# ImGui 解耦案例（Pi 示例）

一次真实由 Pi 执行的仓库改动，作为 `tools/agent` 的可复用示例。

- 提交：`b9250d5`（`dev_agent`）
- 改动：`render/passes/GPUDrivenImguiPass.{h,cpp}` 改为依赖 `RenderDevice`，
  `render/GPUDrivenRenderer.cpp` 构造点改传 `&m_renderer`；3 个文件 +6/−6
- 效果：ImGui pass 不再知道具体的 `GPUDrivenRenderer`

## 流程

```text
owner 合同（authorized JSON）+ 受信任 policy
  -> 从 base 提交创建 detached worktree
  -> Pi（无工具）返回单个 unified diff
  -> Git 先解析路径 -> 字面 allowlist -> 候选提交
  -> 确定性 check -> 证据与哈希封存
  -> 独立 Pi 会话审查 base..candidate
  -> 严格 gate -> checkpoint ref -> 报告（不合并、不 push）
```

1. 合同由 owner 写：目标、精确 `allowed_paths`、`required_checks`、修复预算、`authorized: true`。
2. 隔离 worktree，不写主 checkout。
3. Pi 只返回 `{"patch": "..."}`，没有工具。
4. Git 解析补丁路径后才落盘；受保护路径（`tests/`、`tools/`、`validation/`、`roadmap/`）拒绝。
5. 每个 check 记录真实 argv、退出码、耗时、环境与产物哈希。
6. 独立审查只接受无 critical/high 结论。
7. 缺 check、过期 SHA、哈希不符都不会变成 PASS。

## 这次可复用的三点

- **上下文只有 19 KB**：两个 pass 文件全文 + 构造点 8 行摘录，不给 99 KB 的 `GPUDrivenRenderer.h`。
- 任务里直接写明方案（注入 `RenderDevice*`）并要求"hunk 计数、行位置准确、换行结尾"。
- `git apply` 失败时把 git 错误回灌给模型重试（≤3 次）；首次产出即可干净应用。

## 独立复核的证据

| 项 | 结果 |
|---|---|
| 候选 pass TU 编译 | MSVC 19.38，exit 0 |
| 候选 renderer TU 编译 | exit 0（基线两 TU 同参数同为 exit 0，排除环境差异） |
| RHI 边界 | `PASS [backend_include]` / `[vk_token]` / `[native_getter]` 0/0 |
| 解耦 | 候选 pass 头/源中 `GPUDrivenRenderer` 引用 0 处（主仓 3 处） |
| 行为与生命周期 | renderer 包装函数只是透传；`m_renderer` 先于 `m_imguiPass` 声明 |

## 没有验证的部分

完整链接、Vulkan runtime/validation、UI 与 no-UI 图像回归。对应 check 在 policy 里仍是
`BLOCKED`，所以 milestone gate 保持 `PENDING`——不能把这次改动当作 M09 验收。

## 直接走编排器的结果（缺口记录）

- 完整 pilot：6 项 required check 有 5 项 preflight 不可用（缺 `tests/rhi_public_contract_tests.cpp`、`cl`，3 项 `BLOCKED`），任务在调模型前就 BLOCKED。
- 缩到可执行 scope 后：`deepseek-flash` 两次补丁 hunk 计数非法，`deepseek-v4-pro` 上下文不匹配，三次都停在 `git apply`。
- 需要的改进：apply 失败回灌、把 diff 单元拆小（接口 / 继承 / 调用点分任务）、补齐测试源与 MSVC 环境、接入 GPU 与图像基线。

以上记录来自 dev_agent 的历史实验。当前合同、精确文本编辑协议、状态目录和验证范围见 [AGENT.md](../../../../AGENT.md)。
