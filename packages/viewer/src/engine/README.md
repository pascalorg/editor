# ViewerEngine (`@pascal-app/viewer/engine`)

Plain TypeScript runtime engine built directly on Three.js (no React, R3F, Zustand, or editor imports). It owns the `WebGPURenderer` lifecycle, scene roots (`compiledRoot`, `islandRoot`), camera projection and DPR sizing, phased frame loop (`pre → update → build → compile → render → post`), on-demand rest/wake scheduling, cached shadow invalidation, performance counters, and snapshot capture.

## Hosting the React Three Fiber legacy island

`<Viewer>` mounts through the engine (`components/viewer/viewer-canvas.tsx` and `viewer-island.tsx`; decision E-020). What the host does, and the invariants any other host must keep:

- **One engine and renderer per canvas.** The engine is created on the canvas's first layout effect and released only on final removal (an insertion-effect cleanup, which StrictMode does not replay), after R3F's root has torn down. `engine.renderer` is passed to `createRoot(canvas).configure({ gl, scene: engine.scene, frameloop: 'never', ... })`, so R3F treats it as caller-owned. The engine starts paused and runs once the island is mounted, so no frame draws before the island's render pass exists.
- **One render per frame.** The island advances in the `update` phase with `advance(now, false)`; R3F's global before/after effects run in `pre` and `post`, around the whole frame. A positive-priority no-op subscriber suppresses R3F's own render. Post-processing prepares in the `render` phase (backdrop easing, uniforms, isolation), draws through `engine.setRenderPass(...)`, and restores the scene in `post`.
- **Exactly one `renderWithSceneMatrices` and one GPU timing producer.** `drawScene()` wraps the render pass in `renderWithSceneMatrices` and times it (`render-encode`, `gpu-queue`, `gpu-render`, per-pass); a render pass does neither.
- **After-frame work** (`afterNextViewerFrame`, e.g. disposing a cleared material cache) runs at the end of a frame, after its render.
- **Demand bridges.** R3F `invalidate()` → `engine.requestFrame('invalidate')`; the R3F store's `controls` → `attachCameraControls` (swapped on change); the store's camera → `setCamera`; the scene, viewer and interaction stores are wake sources; pointer wakes listen on the canvas container, which also receives R3F's events.
- **Sizing and caps.** Container resizes (debounced 100 ms) → `engine.resize()` and R3F's `size`; quality-tier `maxDpr` → `setMaxDpr()` and R3F's `dpr`; the software-renderer FPS cap → `setMaxFps()`; field telemetry → `setTelemetry()`. Resize and FPS changes keep the clock's wall-time baseline (the old limiter reset it).
- **`?disable=draw`.** The scheduler steps on a timer and `drawScene()` draws nothing; the viewer's render phase still clears an empty 64×64 scene, as before, for headless bake parity.
- **External loop (WebXR).** An immersive session mounts with `externalLoop` and the WebGL backend: the engine owns the renderer only, and the session drives frames through R3F as before.
