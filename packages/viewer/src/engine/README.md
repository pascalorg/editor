# ViewerEngine (`@pascal-app/viewer/engine`)

Plain TypeScript runtime engine built directly on Three.js (no React, R3F, Zustand, or editor imports). It owns the `WebGPURenderer` lifecycle, scene roots (`compiledRoot`, `islandRoot`), camera projection and DPR sizing, phased frame loop (`pre → update → build → compile → render → post`), on-demand rest/wake scheduling, cached shadow invalidation, performance counters, and snapshot capture.

## Hosting the React Three Fiber legacy island

When the engine hosts the existing R3F scene tree as a compatibility island, the host adapter must preserve these invariants:

### Rendering, shadows, and after-effects

- **Single render per frame.** Mount the R3F root with `frameloop: 'never'` to suppress R3F's automatic render, and disable the positive-priority `useFrame(..., 1)` draw inside `PostProcessingPasses`. Route the post-processing / direct render pass through `engine.setRenderPass(...)` so the engine performs the only GPU draw of each frame.
- **Exactly one `renderWithSceneMatrices` wrapper.** `ViewerEngine.drawScene()` already wraps the active render pass in `renderWithSceneMatrices(scene, ...)`. A hosted `renderPass` must **not** call `renderWithSceneMatrices` again: nesting clears its module-level `hidden` restoration set, which can leave set-aside subtrees permanently hidden and consume `SHADOW_SETTLE_FRAMES` twice per frame.
- **After-effects run after the engine render.** Move material-cache and similar after-effects (currently driven by R3F's `addAfterEffect`) to the engine's `'post'` phase so they execute after `drawScene()` rather than immediately after R3F's suppressed `advance()`.
- **Single GPU timing producer.** `ViewerEngine.drawScene()` already resolves WebGPU timestamps, records `gpu-queue` completion, and publishes per-pass `gpu-*` samples when timestamp tracking is enabled; hosted post-processing must not run a duplicate `recordFrameGpuTiming` pass.

### Demand, wake bridges, clocks, and external loops

- **Explicit R3F and store wake bridges.** `FrameScheduler` already matches `FrameLimiter` for settle windows (1.5 s), nested holds, the 3 s stalled-work cutoff, rest polling, camera-controls interception, pointer/keyboard/asset/visibility wakes, rAF remainder pacing, and post-rest single-interval `dt` (and `requestFrame()` inside a frame callback does not recurse). The island host must explicitly wire:
  - R3F `invalidate()` → `engine.requestFrame('invalidate')`;
  - dynamic `controls` changes from the R3F store → swap `engine.attachCameraControls(...)` cleanly on change;
  - viewer and interaction stores (`useViewer`, `useInteractive`, plus `useScene` when not already passed via `document`) as `wakeSources`;
  - R3F's connected event container (`state.events.connected`) as `inputTarget` when it differs from the canvas.
- **Clock baseline on resize and FPS changes.** The previous `FrameLimiter` effect recreated its frame clock (resetting the wall-time baseline) whenever `size`, `dpr`, or `fps` changed; `ViewerEngine.resize()` and `setMaxFps()` currently keep the existing clock baseline. Preserve clock-baseline resets across resize and FPS cap changes when hosting if frame pacing or first-post-resize `dt` parity requires it.
- **External loop (WebXR).** External steps (`externalLoop: true` / `engine.step()`) bypass on-demand rest and FPS capping. When handing the loop to an XR session, preserve monotonic synthetic seconds and `XRFrame` delivery to island callbacks.

### Renderer ownership, sizing, and `?disable=draw`

- **Single renderer owner per canvas.** Pass `engine.renderer` directly to R3F's `createRoot(canvas).configure({ gl, scene, camera, frameloop: 'never', ... })` so R3F treats the renderer as caller-owned and does not re-initialize or dispose it. Retain one engine/renderer owner per canvas across async React StrictMode remounts.
- **Live sizing and quality caps.** Propagate container resizes, live DPR changes, quality-tier `maxDpr`, and software-renderer FPS caps (`SOFTWARE_MAX_FPS`) into `engine.resize()`, `engine.setMaxDpr()`, and `engine.setMaxFps()`.
- **`?disable=draw` parity.** `FrameScheduler` preserves plain-timer stepping under `?disable=draw` (avoiding Chromium's 1 Hz no-damage rAF throttle), while `ViewerEngine.drawScene()` skips rendering completely rather than submitting today's empty-scene `renderer.render(emptyScene, camera)` clear. Verify headless bake parity before retiring the empty-scene clear.
