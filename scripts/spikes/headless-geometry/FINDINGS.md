# Headless geometry spike: findings

This spike asked whether the viewer's real wall, slab, door and stair geometry can be produced with no browser, no React renderer and no editor store, and what it would take to make that a headless geometry kernel. It can. `run.ts` writes meshes by node id for both test scenes (`packages/core/src/lib/__fixtures__/plate-corpus/review/scene-26.json` and `scene-07.json`): every wall, slab, door and stair segment is built, nothing is refused, and the gate (`run.test.ts`) passes 26 of 26. On both scenes the output matches the viewer's own builders to within float32 rounding, triangle for triangle. Getting there meant copying 5,410 lines out of five React-bound modules and changing 80 of them.

    bun scripts/spikes/headless-geometry/run.ts <scene.json> --out <dir>   # from the repository root (packages built first)

| File | What it is |
| --- | --- |
| `run.ts` | Command: loads the document, builds every family node in id order inside a snapshot support grid, writes the output |
| `scene.ts` | Load path (`setScene` on a store of its own, then `reconcileDocument` on a detached scene), stair definition registration |
| `families.ts` | Per family: which builder, the placement rule, what is refused and why |
| `mesh.ts`, `output.ts`, `unsupported.ts` | Frames as matrices, drawn-triangle collection into the site frame, the binary and manifest writer |
| `wall-geometry.ts`, `door-geometry.ts`, `stair-geometry.ts`, `slab-geometry.ts`, `geometry-context.ts` | The copied builders. Each copied block is marked with its source file and line range, and each edit is marked `spike:` |

## Per family: what produced the triangles

Line counts come from diffing each marked block against its source range.

| Family | Builder | How | Lines copied (changed) | Stubbed or shimmed |
| --- | --- | --- | --- | --- |
| Wall | `generateExtrudedWall` and its private helpers, `packages/viewer/src/systems/wall/wall-system.tsx` | Copied: lines 91–647, 1345–2272, plus the input gathering of `updateWallGeometry` (1145–1202) | 1,543 (18) | A bare `THREE.Mesh` registered in core's `sceneRegistry` under the wall's id while it builds (see below). The support comes from `activeSpatialGrid()` over a snapshot grid, not the singleton. |
| Slab | `buildSlabGeometry`, `packages/nodes/src/slab/geometry.ts` (the slab definition's `geometry`), which calls `generateSlabGeometry` (`packages/viewer/src/systems/slab/slab-system.tsx`) | Copied: lines 178–277 and 313–616 verbatim; `generateSlabGeometry` called as is; the `GeometryContext` builder copied from `packages/viewer/src/systems/geometry/geometry-system.tsx:312–398` | 404 (0) + 87 (29) | The material half of `geometry.ts` (lines 60–176 and 279–311) is replaced by two stubs with the same signatures that return one placeholder material. The deck builder is replaced by a stub that refuses. |
| Door | `buildDoorPreviewMesh` → `updateDoorMesh` and every builder under it, `packages/viewer/src/systems/door/door-system.tsx` | Copied: lines 88, 93–103, 228–244, 299–3301 | 3,032 (33) | Materials: one placeholder per slot instead of lines 62–86 and 255–297. The document's nodes are passed in where the code read `useScene`. The runtime animation state (`useInteractive`) is taken as empty. The wall definition's `renderOpeningContent` is answered inline (see below). |
| Stair segment | `generateStairSegmentGeometry` and its UV, group and empty-geometry helpers, `packages/viewer/src/systems/stair/stair-system.tsx` | Copied: lines 25–28, 139–357, 521–641 | 344 (0) | None. The stair's and segment's render definitions are registered (`packages/nodes/src/stair/definition.render.ts`, `stair-segment/definition.render.ts`) so that `worldPose` lifts the stair onto its slab. |
| Stair | None: a straight stair is drawn as its segments | `status: "none"` on both scenes | — | — |

The spike also has 836 lines of its own (`run.ts`, `families.ts`, `scene.ts`, `mesh.ts`, `output.ts`, `unsupported.ts`) and about 340 lines of headers, imports, stubs and copy markers inside the copy files.

The changes, by kind:

- **Wall (18 lines).** Two defaults read the editor's store: `sceneNodes = useScene.getState().nodes` at `wall-system.tsx:1640` and `2036`. They became plain parameters, and the caller always passes the document. In the input gathering, the singleton `spatialGridManager` (line 1149) became `activeSpatialGrid()`. `wallGeometryChildren` (live transforms and reveal-pending openings, lines 1262–1275) became the saved children. The curtain and railing geometry adapter is left out, and walls of those types are refused instead. `getCachedLevelZones`, a module cache, became uncached `getWallLevelZones`.
- **Door (33 lines).** `updateDoorMesh`, `addDoorCasing`, `syncDoorCutout`, `resolveOpeningCutoutProxy` and `buildDoorPreviewMesh` take `nodes` as an argument, replacing the `useScene` reads at lines 2641, 2662, 3119 and 3276 and the `getEffectiveNode` live-override merges at 2643, 3125 and 3278. The `useInteractive.getState().doors[id]` read at 2729 became "no runtime state". The registry lookup at 2735 now answers `!isRailingWall(wall)` for a wall host, because the wall definition is not registered headless. The casing's per-slot material lookup became the frame placeholder.
- **Geometry context (29 lines).** The two `getEffectiveNode` merges were removed. So were `noteLevelBaseConsumer` (it enrols the kind in the editor's terrain invalidation) and the `surfaceHeightAt` and `supportHeightAt` samplers. Those samplers raycast rendered meshes in `sceneRegistry` (`packages/viewer/src/lib/node-top-surface-height.ts`), and no slab builder calls them.

**The `sceneRegistry` shim.** `collectCutoutBrushes` (`wall-system.tsx:2040`) returns no cutter at all unless the wall's own mesh is registered. It reads that mesh's world matrix to bring item cutters into the wall's frame. Without the shim, every wall comes out without its door and window holes. The spike registers a bare mesh placed as `updateWallGeometry` places it (`position = (start.x, support, start.z)`, `rotation.y = −angle`) and deletes it after the build. Door and window cuts themselves come from the document (`getOpeningWallCut` → `createOpeningCutoutBrush`), so they need nothing more. `nodeRegistry` is read but not written, apart from the two stair definitions.

## What could not be done without React or the viewer's runtime

On the two scenes, nothing. Each family needed a copy because its module imports React Three Fiber at the top:

| Module | Blocking import or read |
| --- | --- |
| `packages/viewer/src/systems/wall/wall-system.tsx` | `@react-three/fiber` and `react` (lines 53–54) |
| `packages/viewer/src/systems/door/door-system.tsx` | `@react-three/fiber` and `react` (26–27); `../../lib/materials` (React Three Fiber, `three/webgpu`, `three/tsl`), with materials created at module load (62–79) |
| `packages/viewer/src/systems/stair/stair-system.tsx` | `@react-three/fiber` (18); the generator is private |
| `packages/viewer/src/systems/geometry/geometry-system.tsx` | `@react-three/fiber` (17), `../../lib/materials` (21–26); `buildGeometryContext` is private |
| `packages/nodes/src/slab/geometry.ts` | the `@pascal-app/viewer` root (41–53), for `generateSlabGeometry`, `buildTerrainPerimeterFillGeometry` and the material factories |

The spike refuses the following with a reason (`status: "unsupported"`). None of them occurs in either scene, so none was exercised:

- A wall that hosts an item, or a scripted door or window. The cutter is the `cutout` mesh of a loaded model, read from `sceneRegistry` (`wall-system.tsx:2053`), and no model is loaded headless.
- A curtain or railing wall, and a door in one. The geometry adapters in `packages/nodes/src/wall/curtain-wall-adapter.ts` and `railing-wall-adapter.ts` import the viewer root (types only), and `curtain-wall-geometry.ts` imports it at runtime.
- A deck slab. `packages/nodes/src/slab/deck-geometry.ts` imports the viewer root.
- A scripted door. The viewer draws its compiled artifact.
- A door on a roof segment. It is placed by `RoofFaceHostFrame` (`packages/nodes/src/shared/roof-face-host.tsx`), a React component.
- A curved or spiral stair. Its body is `CurvedStairBody` in `packages/nodes/src/stair/renderer.tsx`, a React component.

**Stair railings (out of scope).** One stair of scene-07 has a left railing. The guard geometry modules are React-free: `baluster-geometry.ts`, `guard-path.ts` and the six `*-guard.ts` files in `packages/nodes/src/stair/`, about 1,150 lines. Their assembly is not. `StairRailings` (`renderer.tsx`, from line 453), `GuardMesh` and `ConnectorRails` are JSX. The rail paths (`buildStairRailPaths`, `renderer.tsx:1209–1507`) are pure functions, but they sit inside the React module. `ContinuousStairRailings` (`continuous-railings.tsx`) imports React and the viewer root, and its input comes from a hook (`use-stair-render-data.ts`, which reads `useScene`). Producing railings means moving about 300 lines of path code out of `renderer.tsx` and turning about 500 lines of JSX into functions that build `Object3D`s from the document.

## Where the output differs from the viewer, and how it was measured

**Method.** A separate, non-headless script ran the viewer's original code paths on the same document, the way the running editor does:

- the global `useScene` set to the document, and the singleton grid populated by `initSpatialGridSync`;
- the real `updateWallGeometry` on a wall mesh in its level group (placed at `worldPose(level)`);
- the real `buildDoorPreviewMesh`, mounted under that wall mesh;
- the real `buildSlabGeometry`, given the real `buildGeometryContext`;
- the real `syncStairGroupElevation` and `updateMergedStairGeometry` on a stair group placed as the renderer places it.

The three private functions were reached by a loader that appended an `export` line to their modules. Each node's drawn triangles in the site frame, as float32, were then compared with the spike's `.bin` files: triangle count first, then every triangle's vertices after a canonical sort. A stair's merged mesh was compared with the union of its segments' meshes.

| | Walls | Doors (frame and leaf parts) | Slabs | Stairs (merged mesh vs segments) |
| --- | --- | --- | --- | --- |
| scene-26 | 265: same triangle counts, 262 identical, 3 within 1.9e-6 m | 194 parts: identical | 12: identical | 2: same counts, max 2.4e-7 m |
| scene-07 | 120: identical | 30 parts: identical | 23: identical | 2: same counts, max 4.8e-7 m |

**The three scene-26 walls.** `wall_17w05hwf3arabc51`, `wall_uiehox3xso0k9fov` and `wall_z2v3et83odg65v4n` differ because the spike places walls with `worldPose`'s frame wherever it agrees with the viewer. On 138 walls of scene-26 that frame differs from three's `Object3D` composition by at most 3.1e-16, which flips a float32 rounding on these three walls. On the third, four of its 20 triangles no longer have a bit-identical twin, but its vertices are within 9.5e-7 m of the viewer's. The supports the two grids elect are identical for every wall. The stair differences have the same cause: the spike composes each segment's frame where the viewer applies a matrix to the merged geometry.

**Placement against `worldPose`.** The last rebuild of the core, viewer and nodes `dist` was at 18:04 on 2026-11-29, from the working tree, with `packages/core/src/procedural-items/world-pose.ts` last changed at 18:03. With the stair definitions registered, `worldPose` agrees with the viewer (within 1e-6 m) for every wall, slab, door, stair and segment of both scenes. The manifest's `worldPoseDisagreements` is `{}` for both. The three known disagreements, measured on the same documents:

| Disagreement | When the gate was written | Measured with that `dist` |
| --- | --- | --- |
| Wall `supportOffset` counted twice | 39 walls of scene-07, 0.03–0.05 m (the offset itself; scene-26 has none) | 0 |
| Door at its stored position instead of seated by `getOpeningWallPlacement` | 8 doors of scene-26 (0.10–0.15 m), 9 of scene-07 (0.03–0.16 m) | 0 |
| Stair and segments with no definitions registered (by design) | All 12 stair nodes of scene-26 (0.15 and 0.55 m) and all 6 of scene-07 (0.05 and 0.21 m) | 0 with the stair definitions registered, as the spike runs |

The first column was recomputed from the old rules on the same documents, and it matches what the gate's comments state. If any of these comes back, the spike follows the viewer and records the distance under `worldPoseDisagreements`.

**Door leaf posing.** Leaves are posed as the viewer shows them at rest, and the triangle comparison confirms it:

- Sliding doors at `operationState` 0.65 (37 in scene-26, 3 in scene-07) are slid 65 % by `poseDoorMovingParts`.
- The tilt-up garage door of scene-07, at 1, is posed fully open.
- Swing doors are drawn at their stored `swingAngle` (0 everywhere). So the 4 hinged doors of scene-26 whose `operationState` is 0.65 are drawn closed. This is not a spike limitation: at rest the viewer opens a swing leaf only through the runtime animation state (`useInteractive`), which is empty. A navigation consumer should not read `opening.operationState` as a drawn swing for hinged doors.

**Door parts.**
- `frame`: meshes added directly to the door's root. These are the jambs, head, stops, threshold, casing, tracks and rails, hinge jamb halves, and the closer shoe and arm.
- `leaf`: every group on the root (swing leaves, sliding, pocket, barn, folding, sectional and tilt-up panels, the roll-up curtain). Inside `door-fixed-lights`, the frame-slot boxes go to `frame` and the glass and panels to `leaf`.

Hardware is 82 % of all door triangles in both scenes (216,688 of 263,488 in scene-26), frame 2 %, panels 15 %. A navigation mesh will want to drop it, and the per-mesh `userData.slotId` the builder already sets is enough to do so.

**Dropped on purpose:**
- UVs and normals. The output has positions only. `applyWorldPlanarWallUVs` (`wall-system.tsx:1291–1343`) only re-projects UVs and de-indexes, so it changes no triangle, and it is not run.
- Materials.
- Wall treatments (skirting and similar, `WallTreatmentSubscription`) and wall face scripts (`WallFaceScriptModel`), both drawn by `packages/nodes/src/wall/renderer.tsx`.
- Stair railings, the walking line and the surface transition (`StairSurfaceTransition`).
- The wall's collision mesh, which is the wall without openings.

**Not exercised by either scene:**
- Non-plain wall finish layouts. Every wall has a plain layout, but a painted band splits the wall's triangles (`splitGeometryAtPlanes`).
- Underpinning, terrain fill on walls, curved walls, arched or rounded openings, sidelights and transoms.
- Floor plates and recessed slabs.
- Winder stairs, and stairs with a construction detail.

## React and the import closure

`react` loads, as a library, through `@pascal-app/core`'s root only. The core modules that import it are:
- `hooks/scene-registry/scene-registry.js`, `hooks/spatial-grid/use-spatial-query.js`
- `i18n/use-translate.js`, `registry/use-registry-version.js`
- `systems/{stair/stair-opening-system,elevator/elevator-opening-system,roof/roof-elevation-system}.js`
- `zustand/esm/react.mjs`, through `create`.

None of the spike's files imports React. No reconciler, React Three Fiber, DOM shim, canvas or three's WebGPU or TSL build loads. The editor's global store receives no write and holds no node at exit (the gate's preload reports 0 and 0).

A run on scene-26 under the gate's preload loads 806 modules:

| Source | Modules |
| --- | --- |
| core `dist` | 545 |
| `zod` | 95 |
| `three-mesh-bvh` | 55 |
| `three-bvh-csg` | 33 |
| i18n (`@pascal-app/lingo`, `@lingui/*`, `@messageformat/*`, `moo`), through core | 23 |
| viewer `src` | 15 |
| the spike's 11 files and the gate's preload | 12 |
| nodes `src` | 11 |
| `three` | 4 |
| `zustand` | 3 |
| `react` | 2 |
| small libraries (`zundo`, `idb-keyval`, `mitt`, `nanoid`, `polygon-clipping`, `splaytree`, `dedent`) | 8 |

The four `three` files are its core build (`three.module.js`, `three.core.js`), `BufferGeometryUtils` and `RoundedBoxGeometry`.

All 15 viewer files load headless as they are:
- `lib/`: `box-uv`, `csg-utils`, `geometry-groups`, `gpu-perf`, `hardware-geometry`, `perf-tracks`, `scripted-opening`, `terrain-perimeter-fill`
- `systems/`: `door/leaf-profile`, `slab/slab-system`, `surface-hole-geometry`, `wall/opening-casing-geometry`, `wall/opening-cutout-geometry`, `wall/wall-finish-data`, `wall/wall-t-junctions`

So do the 11 nodes files: `fence/geometry-parts`, `site/terrain-drape`, `slab/surface-split`, `shared/construction-length`, and the stair and stair-segment definitions with their `schema`, `floorplan`, `plan-entry` and `documentation`. The only helper that failed to load was `packages/nodes/src/slab/deck-geometry.ts`. The builders' dependencies are already headless; only the builder bodies sit in React modules.

The spike registers no Bun plugin and needs no preload.

## Time and memory

Measured on an Apple M4 Max with Bun 1.4.4, three runs per scene, each in a fresh process:

| | Load and reconcile | Walls | Doors | Slabs | Segments | In process | Process, wall clock | Peak RSS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| scene-26 (411 nodes) | 0.20 s | 0.17–0.18 s | 0.09 s | 0.01 s | < 0.01 s | 0.57–0.58 s | 0.72 s | 252–314 MB |
| scene-07 (202 nodes) | 0.26–0.28 s | 0.13–0.14 s | 0.03 s | 0.01 s | < 0.01 s | 0.49 s | 0.63–0.66 s | 246–250 MB |

The original builders, run the same way in the non-headless comparison, take:
- walls 0.33 s and 0.20 s (they also project UVs);
- doors 0.62 s and 0.14 s (they create real materials);
- slabs 0.01 s.

The output is 9.4 MB for scene-26 (384 meshes, 278,427 triangles) and 2.6 MB for scene-07 (162 meshes, 66,871 triangles). No `--only` option is needed.

## Sizing the kernel extraction

**What moves.** The extraction is mostly a move: 5,330 of the 5,410 copied lines run unchanged. Per source:

| Source | Moves to the kernel | Stays |
| --- | --- | --- |
| `wall-system.tsx` (2,272 lines) | Lines 91–647 and 1345–2272 (1,485 lines), plus the input gathering of `updateWallGeometry` | The frame loop, drain scheduling and zone-finish invalidation, about 700 lines |
| `door-system.tsx` (3,301 lines) | About 3,030 lines (299–3301 and the helpers above them) | Material resolution (62–86, 255–297) and `DoorSystem` (105–226) |
| `stair-system.tsx` (669 lines) | About 340 lines | — |
| `nodes/src/slab/geometry.ts` (616 lines) | The geometry half (about 400 lines) | The material half (about 150 lines) |
| `geometry-system.tsx` | `buildGeometryContext` (87 lines; it needs only core) | — |

Every helper they call is already React-free, so the kernel can be a React-free folder with its own export, either a viewer subpath or a package between core and viewer (E-001 keeps runtime three.js out of core). It would be held by a Biome `noRestrictedImports` rule against `react`, `@react-three/*`, `three/webgpu`, `three/tsl`, the viewer's `lib/materials` and the editor store.

**Reads that become parameters:**

| Builder | Reads | Lines | Becomes |
| --- | --- | --- | --- |
| Wall | Two `useScene` defaults | 1640, 2036 | Parameters |
| Wall | `spatialGridManager` | 1149 | `activeSpatialGrid()`, or a support index passed in |
| Wall | Live overrides and transforms | 1100, 1165–1166, 1272 | Parameters |
| Wall | `isRevealWaiting` | 1268 | Parameter |
| Wall | Level zone and miter caches | — | Parameters |
| Wall | `sceneRegistry` (the wall's own matrix and each child's `cutout` mesh) | 2040, 2053 | The wall frame, plus cutter geometry by child id as input |
| Door | `useScene` | 2641, 2662, 3119, 3276 | The document |
| Door | `getEffectiveNode` | 2643, 3125, 3278 | Dropped, or an overrides parameter |
| Door | `useInteractive` | 2729 | A runtime-state parameter |
| Door | `nodeRegistry` | 2735 | A host capability passed in |
| Stair | `useScene` | 363, 652 | The document |
| Stair | `sceneRegistry` | 59, 107, 124, 397 | Out of the system (not in the copied generator) |
| Slab context | Live overrides, terrain-consumer registration, two samplers that raycast rendered meshes | — | Parameters; the samplers are viewer-only |

Item cutouts are a design decision, not a move. Their geometry comes from loaded models, so a headless kernel needs model data (or a cutter summary stored with the node) before it can cut a wall that hosts an item.

**Where materials split from geometry.**
- **Slabs** already emit one mesh per slot (`userData.slotId`).
- **Doors** tag each mesh with `currentDoorSlot` (43 assignments). They pass module-level materials that `updateDoorMesh` swaps per build (lines 2685–2688; 71 references to the five material variables in the builders). The kernel can emit slot-tagged geometry and the viewer can apply its slot materials after the build. This is the riskiest part to keep identical, because paint previews read those tags.
- **Walls** compute material groups from the finish layout (`assignWallMaterialGroups`). A painted band also splits triangles (`splitGeometryAtPlanes`), so the finish layout is a geometry input, not only an appearance one. Neither scene exercises it.

**Entry and output.** The spike's shape suggests the following:
- Entry: `buildNodeGeometry(document, id, { support })`, with a per-level batch form, because wall miters are a level computation.
- Output: either `{ frame, meshes: [{ geometry, slot, part }] }` or `{ status, reason }`.
- Placement: `worldPose` gives the frame (it now agrees with the viewer everywhere here). The geometry stays in the node's frame, as every builder already emits it.
- The viewer keeps scheduling, materials, UV projection and batching as a consumer.

**Files and risk.**
- Viewer: about 4 system files trimmed, 5 kernel modules added, plus an export map entry, tsconfig and Biome changes.
- Nodes: `slab/geometry.ts`, `slab/deck-geometry.ts` and `wall/curtain-wall-geometry.ts`, re-pointed from the viewer root to the kernel.
- Total: about 12 to 15 files, about 5,500 lines moved and about 100 changed.
- Windows (`window/window-system.tsx`, 3,712 lines) have the shape of doors. They are cut through walls already, but their own geometry was not in this spike.
- Risk: stairs and slabs are low (verbatim). Walls are medium (`sceneRegistry` cutters and item cutouts). Doors are the highest (size, and the material swapping woven through 3,000 lines).

**Tests that would hold it:**
- This gate's checks (holes, extents, storeys, closed meshes, same bytes twice, import closure) as the kernel's own test on the fixture corpus.
- The triangle-identity comparison against today's viewer as refactor scaffolding, deleted when the viewer consumes the kernel (T-001).
- The Biome import rule above.

## Where the gate's assumptions were wrong

- **The disagreement table had gone stale.** It listed three `worldPose` disagreements. By the end of the spike the first two (wall `supportOffset`, door seating) were fixed in the working tree and measured 0. The third (stairs with no definitions) also affects scene-07 (0.05 and 0.21 m), not only scene-26.
- **Swapping React Three Fiber out under a module is possible.** The assumption was that it cannot be done, because Bun runs no runtime `onResolve` for bare specifiers. A runtime `onLoad` hook keyed on the module's own path does run: the comparison script used one to append exports to `wall-system.tsx`, `stair-system.tsx` and `geometry-system.tsx`. So a source-rewriting loader could strip those imports. The spike copies instead, so that the extraction can be counted, and it did not test stripping in a headless run.
- **`clearWidth` is wrong for doors with sidelights.** It is defined as `getDoorOpeningSize(door).width − 2 × frameThickness`. That width includes the sidelights, so for a door that has them the clear width between the jambs is `door.width − 2 × frameThickness`. The two are the same on both scenes, and the spike follows the gate's definition.
- **For hinged doors, `operationState` is not a drawn pose.** Only the runtime animation state opens a swing leaf. See the leaf posing paragraph above.
- **"Real builders take about 2 s per fixture."** The spike builds a scene in about 0.6 s in process, and the original builders take about 1 s for scene-26.
