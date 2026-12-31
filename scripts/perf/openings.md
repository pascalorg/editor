# Live opening benchmark

Build the public packages and bundle the production viewer, render plugin and both workers. From the repository root with Bun, Chrome or Playwright Chromium installed, run these commands. Set PLAYWRIGHT_CHROMIUM_EXECUTABLE to select a different executable. On shared machines reserve the browser for the full live run.

```sh
bunx turbo run build --filter=@pascal-app/nodes --filter=@pascal-app/viewer
bun scripts/perf/openings.bench.ts build /tmp/openings-after
bun scripts/perf/openings.bench.ts /tmp/openings-after fixtures/viewer-live/scene.json 30
bun scripts/perf/openings.bench.ts /tmp/openings-after repeated 30
```

For a control, copy the two benchmark scripts into a checkout of the earlier revision, build that revision into a different output directory and alternate the two bundles in fresh browsers on the same host. The repeated case adds 23 copies of the live fixture's walls and openings. A local scene file must have a building, level and at least one editable door. Only local fixture assets are served. Use an even edit count. OPENING_SCREENSHOT saves the final view.

Use `OPENING_SWEEP=1` to visit distinct positions over the same 100 mm and restore the start pose on the last edit. Compare this with the default two-position loop to separate first-time cutting from replay. Add `OPENING_GPU_TRACE=1` in a **separate** run on WebGPU to count render-pass draw calls (including indirect draws), queue submissions and writeBuffer calls. The wrappers affect timing. They do not measure bytes uploaded, commands recorded inside render bundles or GPU duration.

## What to compare

- **Cold** spans scene installation through the first post-render callback with no pending compiler work. It excludes page transfer, module evaluation and plugin registration.
- **Frame** intervals use 30 camera moves after six warmups. Compare medians and tails by run. Browser pacing and GPU scheduling affect these intervals.
- **Submission** samples in `orbitFrames` and `editFrames` cover the render phase through the post-render callback. Each sample includes CPU wall time in milliseconds, renderer draw and triangle counts and optional WebGPU counts. A single edit can span multiple sampled frames. Compare both per-frame work and the sum per edit.
- **Edit** latency starts immediately before alternating a door's local X by 100 mm and back. It ends at the post-render callback when the compiler has settled. Four warmups are discarded. This measures submission of a frame, without a GPU fence or physical display measurement.
- **Memory** includes unique backing buffers reachable through the compiled opening parts and a separate CDP main-isolate heap and backing store sample before and after forced collection. These overlap. Neither measures total browser, worker or GPU memory. The `rendererMemory` snapshot separately reports the renderer's resource accounting in bytes (`total` and its breakdown) alongside object counts. It excludes driver overhead and is not a measurement of physical VRAM. Check the number of renderer geometries, draw calls, and worker completions alongside timings.
- **Correctness** requires a populated compiler identity table for every opening, matching owners, a changed and restored door pose, matching opening signatures after the edits and real draw calls. Compare signatures across revisions. The separate mounted compiler test checks paint, wall cuts and resizes. The benchmark does not prove pixel parity.

The compiler keeps up to 64 native opening templates and 4 MiB of their typed arrays per mounted compiler. Distinct recipes can also share immutable vertex and index buffers after an exact byte comparison. A matching hash alone is insufficient. The same local recipe can serve multiple owners and moves. Every placement still resolves its own dependencies, world matrix, paint, pick volume and storey. Facing, depth, dimensions, operation state and resolved host inputs still participate in shape comparison. Scripted openings take their normal build path. The compiler census reports hits (including joins on pending builds), misses and current template bytes. Cached buffers may also be in live use.

Edited native walls with only door or window children use a separate cache for up to eight recent cuts and 1 MiB of result buffers. A hit requires matching wall, resolved worker inputs and band. Terrain, railing, curtain and scripted cuts bypass this cache. The bounds cover result buffers, excluding input snapshots and metadata. During uninterrupted edits to one door, stored slabs can replay up to four cuts within 512 KiB. This requires the same door state and slab, consecutive document revisions and no live cutter overrides. A change to another node invalidates the slab cache. Check `census.cuts`, `census.plates` and worker completions for both the sweep and the alternating loop.

A move within a batch can preserve its instance IDs and buffers while a different cut replaces the host geometry. Opaque imported triangles with compatible materials can share a compiled page. Include a local scene containing imports when testing that path. Inspect picking, transparency and final pixels as well as the opening signatures.

The benchmark runs the direct path with post-processing disabled. The viewer skips the depth clear and overlay pass when no overlay can draw. Adding a visible overlay or custom scene callback restores the pass. To isolate queue submissions from scene complexity, compare the optional trace on the same backend, camera path and layer visibility. Merged opaque wall ranges can still split for cutaway and paint previews.
