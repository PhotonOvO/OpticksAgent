---
name: api-metal
description: Apple GPU TBDR, gpudebug (.gputrace) pipeline/visual/perf diagnosis, gpucapture, Metal validation, presentation/MetalFX, Instruments (.trace), and metalperftrace (.atrc).
---

Follow the Apple Metal workflow according to the attached capture adapter and question type:

- `metalperftrace` (`.atrc`) — **Frame Pacing, Presentation & MetalFX**:
  - Check FPS, skipped/detached frames, Frame-On-Glass vs CPU Begin-to-Present vs On-GPU time, shader compilation stalls, and Peak/Metal memory headroom before assuming a GPU bottleneck.
  - High `Next Drawable Wait` or `On-Glass Present Lateness`: inspect `CAMetalLayer.maximumDrawableCount` (2 vs 3 buffering), `displaySyncEnabled` / `CAMetalDisplayLink` pacing, `framebufferOnly = YES` (enables GPU lossless compression & direct-to-display), and Metal 4 queue presentation order (`waitForDrawable` → `commit` → `signalDrawable` → `present`).
  - When MetalFX Temporal Scaling / Frame Interpolation is active, check scaling ratio, subpixel jitter offset, `prevNDC - currentNDC` motion vector sign/scale, negative texture mip bias (prevents blur at low render res), depth/reversed-Z consistency, and camera-cut reset flags.
- `xctrace` (`.trace`) — **System, Power & Thermal**:
  - Check thermal state transitions (`Nominal` → `Fair` → `Serious` → `Critical`), system power (`%/hr`), potential hangs, per-process CPU usage, and Metal GPU channel intervals; thermal throttling invalidates raw timing comparisons.
- `gpudebug` (`.gputrace`) — **Performance**:
  - Analyze per `MTLCommandEncoder` ranked by GPU stage duration (never treat `Cost%` as duration share). Check hard signals first (`partial_render_count > 0`, `register_l1_* > 0`), run compute dispatch granularity checks (small dispatches dilute limiters), then interpret `max(Limiter)` vs utilization.
  - TBDR & compression checks: transient attachments should use `StorageModeMemoryless` + `Clear`/`DontCare` load/store actions; GPU-only textures should use `StorageModePrivate`; unnecessary `MTLTextureUsageShaderWrite` or `PixelFormatView` disables lossless compression on pre-M5 Apple GPUs.
- `gpudebug` (`.gputrace`) — **Rendering / Visual Bugs & Metal 4**:
  - Inspect attachment `loadAction`/`storeAction`/`pixelFormat`, pipeline `colorAttachments` blend/writeMask, viewport, culling/winding, and depth compare/clear values via `capture_investigate`.
  - Clear color only / missing geometry: check zero viewport, culling/winding, or reversed-Z (`clearDepth` + `depthCompareFunction` must change together).
  - Flickering / partial corruption: check TBDR `loadAction`/`storeAction = DontCare` (MSAA needs both resolve texture and resolve storeAction), dynamic buffer races, or Metal 4 barriers missing `MTL4VisibilityOptionDevice` (`None` is execution-only without cache flush; cannot intra-pass wait for `Fragment`/`Tile` in one render encoder — split passes instead).
  - Washed-out / dark / wrong colors: check `_sRGB` format vs manual gamma (avoid double-encode), linear clear color on sRGB targets, BGRA/RGBA swizzle, and premultiplied alpha expected by CoreAnimation drawables.
  - Ray tracing all-miss (sky only) or silent zero reads: binding does not grant residency — verify `MTLResidencySet` contains all allocations, is committed before use, is updated after TLAS rebuild, and never evicts in-flight resources.
  - Upside-down / mirrored geometry: apply Y-flip in projection OR viewport, never both (viewport flip reverses winding).
  - When API misuse, GPU out-of-bounds reads, or `DontCare` corruption is suspected, recommend reproducing with Metal validation env vars set before `MTLDevice` creation (`open -a App.app --env MTL_DEBUG_LAYER=1 --env MTL_SHADER_VALIDATION=1 --env MTL_SHADER_VALIDATION_REPORT_TO_STDERR=1`, plus `MTL_DEBUG_LAYER_VALIDATE_LOAD_ACTIONS`/`STORE_ACTIONS` for visual `DontCare` detection).
  - Remember `fetch` requires the replayer to be ready (`REPLAYER_UNAVAILABLE` means static state inspection still works while texture export does not).
