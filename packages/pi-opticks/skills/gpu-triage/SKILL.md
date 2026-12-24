---
name: gpu-triage
description: Diagnose GPU failures using crash or frame evidence.
---
Locate the earliest divergent pass, draw or dispatch. For crashes, correlate breadcrumbs with last GPU use, fences, resource lifetime and descriptor reuse. For visual errors, compare bindings, subresources and barriers at the first divergence. Ask for the exact missing event or capture. Keep backend details behind the RHI. Mark memory estimates separately from measured allocations. Never infer GPU completion from a CPU frame index.
