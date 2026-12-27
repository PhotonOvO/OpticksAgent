# SPIR-V 离线指令诊断

在 Node.js 24 上构建控制器。从受信的 PATH 使用 Vulkan SDK 的 `spirv-val` 和 `spirv-dis`。不会运行 Shader、访问 GPU 或调用模型。以下示例在独立工作目录编译业主提供的 GLSL，保留调试信息。实际调查要使用与抓帧对应的编译产物及相同的编译选项。

~~~powershell
npm run build
glslc -g -O0 compute.comp -o compute.spv
node dist/shader/cli.js --module compute.spv
node dist/shader/cli.js --module compute.spv --entry main --stage GLCompute --file compute.comp --line 8
~~~

输入必须是本地可信的小端 SPIR-V 二进制文件，最大 8 MiB 和 250000 条指令。工具从标准输入接收同一份二进制内容。先做通用 SPIR-V 验证，再将反汇编偏移与二进制字长逐条比对。通用验证成功不能证明特定 GPU、驱动或 Vulkan 目标环境支持该模块。当前仅支持 SPIR-V。

## 定位代码与依赖

- 通过 `--entry` 和 `--stage` 指定入口和执行模型。存在多个候选时需选出唯一入口。报告含模块 SHA-256、工具版本、静态可达函数、资源、指令数量和 OpLine 覆盖范围。
- 选择 `--offset 0x77c` 按 SPIR-V 字节偏移定位，或 `--result %44` 按原始结果 ID 定位，也可使用 `--line 8` 配合 `--file compute.comp`。数字仅演示格式，请替换为实际报告中的值。相同文件名可用 `files` 中的 `%ID` 消歧。缺少 OpLine 时按结果或偏移定位。
- `hits` 最多展示 128 条，`matches` 表示总数。`dependencySlice` 逆向追溯最多 256 条指令，覆盖直接 ID、相同指针的存储、函数实参与返回值。多分支、多调用点和相同指针的写入都会合并，未解析指针别名、内存顺序或实际执行路径。
- `statistics.counts` 给出所选入口及静态可达函数中操作码的出现次数。排除标签、行号、函数起止和形参。没有执行次数、寄存器压力、缓存命中或耗时结论。

## 对照 CPU 绑定

~~~powershell
node dist/shader/cli.js --module compute.spv --layout cpu.json
~~~

~~~json
{
  "entry": "main",
  "stage": "GLCompute",
  "bindings": [
    { "set": 0, "binding": 2, "type": "storage-buffer", "name": "src" },
    { "set": 0, "binding": 3, "type": "storage-buffer" }
  ]
}
~~~

由业主提供 CPU 布局，名字可选。类型支持 `sampler`、`combined-image-sampler`、`input-attachment`、`sampled-texel-buffer`、`storage-texel-buffer`、`sampled-image`、`storage-image`、`storage-buffer` 和 `uniform-buffer`。对比当前入口及被调用函数直接引用的全局描述符。同槽多个声明、CPU 缺少对应项、类型或显式名称不符时列出问题并返回 2。未使用的 CPU 槽位单列，不直接判错。未提供布局时，`collisions` 和 `missing` 仅提供诊断线索。同一槽位的合法别名也需要人工复核。此检查没有验证数组长度、结构体成员、实际绑定资源或图形 API 生命周期。

## 对照外部调试记录

`--trace trace.json` 接受可信调试器另行提供的观测值。记录格式为 `{ "sha256": "完整模块指纹", "entry": "main", "stage": "GLCompute", "samples": [{ "offset": 1916, "invocation": "global:7,0,0", "value": "0.25" }] }`。限制 4096 条观测，必须与模块和入口匹配，偏移必须对应静态可达指令。指定定位条件时只列出命中指令的观测。程序不会自动采集、验证动态取值或设置设备断点。

运行 `node --test tests/shader.test.mjs` 复验。无需 SDK 的夹具覆盖多入口、行号、重复槽位、布局、依赖切片和失败路径。若安装了 glslc 或 glslangValidator 以及两个 SPIR-V 工具，会另外编译临时 Compute Shader，核对真实二进制、跨函数依赖、绑定和轨迹错配。没有工具时该项明确跳过。
