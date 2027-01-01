# ViewerEngine (`@pascal-app/viewer/engine`)

Plain TypeScript runtime engine built directly on Three.js (no React, R3F, Zustand, or editor imports). It owns the `WebGPURenderer` lifecycle, scene roots (`compiledRoot`, `islandRoot`), camera projection and DPR sizing, phased frame loop (`pre → update → build → compile → render → post`), on-demand rest/wake scheduling, cached shadow invalidation, performance counters, and snapshot capture.

## Hosting the React Three Fiber legacy island

`<Viewer>` mounts through the engine (`components/viewer/viewer-canvas.tsx` and `viewer-island.tsx`; decision E-020). What the host does, and the invariants any other host must keep:

- **One engine and renderer per canvas.** The engine is created on the canvas's first layout effect and released only on final removal (an insertion-effect cleanup, which StrictMode does not replay), after R3F's root has torn down. `engine.renderer` is passed to `createRoot(canvas).configure({ gl, scene: engine.scene, frameloop: 'never', ... })`, so R3F treats it as caller-owned. The engine starts paused and runs once the island is mounted, so no frame draws before the island's render pass exists.
- **Renderer loss.** The host replaces a lost canvas without replacing the document. See [Renderer recovery](#renderer-recovery).
- **One render per frame.** The island advances in the `update` phase with `advance(now, false)`; R3F's global before/after effects run in `pre` and `post`, around the whole frame. A positive-priority no-op subscriber suppresses R3F's own render. Post-processing prepares in the `render` phase (backdrop easing, uniforms, isolation), draws through `engine.setRenderPass(...)`, and restores the scene in `post`.
- **Exactly one `renderWithSceneMatrices` and one GPU timing producer.** `drawScene()` wraps the render pass in `renderWithSceneMatrices` and times it (`render-encode`, `gpu-queue`, `gpu-render`, per-pass); a render pass does neither.
- **After-frame work** (`afterNextViewerFrame`, e.g. disposing a cleared material cache) runs at the end of a frame, after its render.
- **Demand bridges.** R3F `invalidate()` → `engine.requestFrame('invalidate')`; the R3F store's `controls` → `attachCameraControls` (swapped on change); the store's camera → `setCamera`; the scene, viewer and interaction stores are wake sources; pointer wakes listen on the canvas container, which also receives R3F's events.
- **Sizing and caps.** Container resizes (debounced 100 ms) → `engine.resize()` and R3F's `size`; quality-tier `maxDpr` → `setMaxDpr()` and R3F's `dpr`; the software-renderer FPS cap → `setMaxFps()`; field telemetry → `setTelemetry()`. Resize and FPS changes keep the clock's wall-time baseline (the old limiter reset it).
- **`?disable=draw`.** The scheduler steps on a timer and `drawScene()` draws nothing; the viewer's render phase still clears an empty 64×64 scene, as before, for headless bake parity.
- **External loop (WebXR).** An immersive session mounts with `externalLoop` and the WebGL backend: the engine owns the renderer only, and the session drives frames through R3F as before.

## Renderer recovery

After `engine.ready`, use `engine.backend` to identify the active renderer. A browser can expose
`navigator.gpu` and still negotiate WebGL2. The viewer draws directly on WebGL2, including when
Three.js switches backends during initialization. Only WebGPU runs the post-processing pipeline.

WebGPU device loss or a WebGL2 `webglcontextlost` event stops drawing and calls `onDeviceLost`.
A standalone engine host must replace the canvas and engine. The React viewer replaces them while
keeping the document and viewer stores mounted. The new camera follows the host's normal opening
view, so an unsaved orbit can reframe.

### Checking recovery

These sequences were observed in headless Chromium on Apple Metal. Each arrow marks a fresh canvas
after a loss. In automatic mode the first WebGPU loss repeats negotiation. If that retry lands on
WebGL2, the next loss ends recovery. A second WebGPU loss gets one final WebGL2 attempt.

| Canvas configuration                                                     | Observed backends        |
| ------------------------------------------------------------------------ | ------------------------ |
| Automatic, WebGPU available on both attempts                             | WebGPU → WebGPU → WebGL2 |
| Automatic, `navigator.gpu` present but `requestAdapter()` returns `null` | WebGL2 → WebGL2          |
| Forced WebGPU                                                            | WebGPU → WebGPU          |
| Forced WebGL2                                                            | WebGL2 → WebGL2          |

To repeat the check, mount a visible mesh and make an unsaved document edit. Call
`GPUDevice.destroy()` on the active device or `gl.getExtension('WEBGL_lose_context').loseContext()`
on a WebGL2 context with that extension. After each replacement, check that the edit survives and
the mesh draws. Losing the last canvas in each row should call `onRendererFailed` once. The viewer
then shows its unsupported-renderer screen. These checks did not exercise an immersive XR session.

Check visible pixels when testing a cold start. One render call can represent a single pass. In
one run, a screenshot taken 55 ms after the sixth render call showed only the background. The
mesh was visible at the 200 ms sample and remained visible 400 ms later. These times describe
one run and do not set a startup deadline.

## Render compiler

The engine owns `RenderCompiler` and its document subscription (`compileDocument`). The island
adapter supplies registered `compiledGeometry` builders, resolved dependencies and the existing
material policy; the compiler imports neither React nor stores. `NodeChildren` filters compiled
nodes before creating fibers, and `NodeRenderer` declines the same ownership. Static GLB assets
enter through `compiledAsset`; animation, skinning, morph targets and interactive assets retain
their island renderer. Transient/dragged items, live item overrides, hosted items, scenes with slab
lifts, and GLBs needing group repair or cutouts also remain on the island until the compiler can
represent their dependencies. The item loader shares the island’s Suspense cache and releases
sources after the last consumer. Walls keep their existing system.

A storey contains 128 m XZ cells; 32 m cells split spread-out rows into thousands of small pages,
each a draw and a pipeline build per pass. Opaque repeated hashes use bounded instanced
BatchedMesh pages; unique shapes merge into bounded material pages. Transparent/mutable primitives remain separate.
Addresses can own several primitive slots. `CompilerIdentityTable` provides both address-to-slot
and slot-to-address lookup; merged pages also carry a per-vertex entity attribute for ID readback.
Rays reject storeys/cells and instance bounds before querying a shared geometry BVH built in a worker when available.
The host connects `sceneRegistry` through `connectRegistry`; the engine never imports it. Each
compiled node has a registered stand-in frame with its semantic local pose and current world
matrix. Its source meshes are materialized on demand for handles, outlines, paint, bounds and
colliders, and stay on `BATCHED_LAYER`. Assigning a proxy material forwards a slot override to a
split-out draw; clearing it restores the page. Geometry sharing survives selection and preview.

`setVisibility` owns per-storey and per-node masks/visibility. The bridge carries level presentation
to storeys; family visibility and isolation use the same scene-visibility callbacks on stand-ins.
Captures wait for geometry readiness, then synchronize presentation before drawing and on
restore. Hosts can await `DocumentCompiler.settle()` when they need a complete compiled snapshot. `compiledSceneGeometry` supplies semantic, unbatched roots to export/bake and collider
consumers. Export owns its clones and keeps node/placement identity without exporting GPU pages.

Document row patches build only the affected rows. Large tables build in bounded row slices.
A full rebuild removes all previous addresses before slicing, and row indices acquire their new
addresses only when the corresponding upload commits.
Worker jobs carry node and revision identity; commits and transient invalidations reject superseded
results. All pages in an upload patch publish geometry and identity atomically for one revision.
Previews write matrices; transient nodes absent from the document build synchronously.
A unique shape starts a drag by masking its merged index range and allocating a one-instance
preview; subsequent drag frames update only that instance matrix. Ending the preview restores the
range. Commits rebuild bounded pages in the old/new cells. Floor presentation offsets are applied
to storey containers independently of semantic transforms. GPU matrices and merged positions are
relative to 128 m cell origins; semantic transforms and picking retain world precision.

Rendering rejects hidden storeys first, then cells whose world AABBs miss both the eye and every
shadow-casting light's frustum. This visibility lasts only for the render; picking, bounds and
shadow-cache signatures retain authored visibility. Page bounds and Three's BatchedMesh instance
tests use each pass's own camera, so an off-camera caster still reaches the shadow pass. Point
lights conservatively retain cells because their six shadow views are not collected here.
The island retains Three's native mesh culling.

Automatic directional shadows retain the whole-building fit, quantisation and cache signature.
The eye camera does not change shadow coverage. Custom pipelines (including multiple cameras)
skip cell visibility culling and retain each mesh's native per-pass frustum tests.

`bun scripts/perf/compiler-culling.bench.ts` counts camera and shadow submissions without a GPU
for mixed repeated/unique 50k-element scenes, including a kilometre footprint. It compares page and
instance submissions with the same whole-building shadow camera before and after culling.
Compiler occlusion remains deferred: these counts establish a frustum-culling benefit, but do not
establish that a depth rasterization pass would repay its CPU cost. GPU pass timings and visual
comparison are still required before claiming an occlusion benefit or a rendering-time budget pass.

The island connects patch-fed worker pools and material policy. Element and slab definitions
provide their worker factory. Door/window recipes and standard wall envelopes run in the viewer
worker alongside merged pages and per-shape BVHs. Terrain samplers and rendered-mesh cutters
retain the sliced island path. Upload preparation targets 4 ms tasks and 2 MB per frame, yielding
between page preparation tasks before one atomic publication; indivisible pages and subscriber/driver work must still be
measured. `?perf` exposes cumulative long-task count, duration and maximum through
`window.__pascalPerf.longTasks()`. GPU-free benchmarks are under `scripts/perf/`.
