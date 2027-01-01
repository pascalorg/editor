# Node definitions

*The registry-driven composition model for node kinds.*

Applies to: `packages/core/src/registry/`, `packages/nodes/src/<kind>/`, `packages/viewer/src/components/viewer/{registered-systems.tsx,node-renderer.tsx}`.

A *node kind* — shelf, wall, door, item, spawn, zone — is described by a `NodeDefinition` registered with `nodeRegistry`. The definition is plain data + lazy module references. Three optional fields decide how the kind appears in the scene at runtime; pick whichever combination matches the kind's needs.

This page covers those three fields. For the broader registry contract (schemas, capabilities, parametrics, MCP), see the public [registry type definitions](../../packages/core/src/registry/types.ts).

## The three-checkbox model

| Field | Purpose | Pick it when |
|---|---|---|
| `geometry?: (node, ctx, shading, textures, colorPreset, sceneTheme) => Object3D` | Pure builder. Returns the meshes for this node. The appearance args (after `ctx`) are optional — take them only if the builder picks its own materials. | The kind has parametric meshes that should rebuild when `updateNode` runs. |
| `renderer?: () => Promise<{ default: ComponentType<{ node }> }>` | Optional custom React component. Owns mesh creation. | The kind needs JSX-only features: `<Html>`, `useGLTF`, drei helpers, instancing, TSL shader materials, R3F portals. |
| `system?: () => Promise<{ default: ComponentType }>` | Optional per-frame component (`useFrame` returning `null`). | The kind needs imperative work per frame: animations, opacity transitions, named-mesh material poking, cross-kind dirty cascades. |

The three fields are **independent**. There is no discriminator tag — presence is participation:

```ts
// shelf — pure geometry, no React, no per-frame work
export const shelfDefinition: NodeDefinition<typeof ShelfNode> = {
  // ...
  geometry: buildShelfGeometry,         // pure function in geometry.ts
}

// zone — built once via React (uses <Html>), animated per-frame via system
export const zoneDefinition: NodeDefinition<typeof ZoneNode> = {
  // ...
  renderer: () => import('./renderer'),  // composes <Html> + TSL materials
  system: { module: () => import('./system') },  // pokes uniforms per frame
}

// door — pure geometry + animation system
export const doorDefinition: NodeDefinition<typeof DoorNode> = {
  // ...
  geometry: buildDoorGeometry,
  system: { module: () => import('./animation') },  // advances operationState
}
```

## Runtime: how the three fields are wired

Two framework components live in `packages/viewer/src/components/viewer/`:

- **`<NodeRenderer>`** chooses what React mounts for a node:
  1. If `def.renderer` is set → mount the custom renderer.
  2. Otherwise → mount `<ParametricNodeRenderer>` — a thin empty `<group>` that registers with `sceneRegistry`, attaches pointer handlers via `useNodeEvents`, reads `useLiveTransforms` for drag overrides, and calls `useScene.getState().markDirty(node.id)` on mount.
- **`<GeometrySystem>`** runs every frame:
  1. Read `dirtyNodes` from `useScene`.
  2. For each dirty node whose kind has `def.geometry`, look up the registered `Group` from `sceneRegistry`, build a `GeometryContext`, call `def.geometry(node, ctx, shading, textures, colorPreset, sceneTheme)`, dispose old children, attach the new ones, call `clearDirty(id)`. It re-runs whenever any of those appearance values change.
  3. After building, if `textures` is off and the kind declares `def.surfaceRole`, `GeometrySystem` overrides the built meshes' materials with the themed role colour (`applyDefaultSurfaceRole`).
  4. Kinds with no `def.geometry` are skipped — their custom `def.renderer` handles geometry on its own.

### Hosting declarations

`rendersChildren` describes whether a custom parametric renderer mounts arbitrary child
nodes. It defaults to true for custom renderers; a renderer that filters children or
only draws its own meshes declares `rendersChildren: false`. Geometry-only definitions
inherit child mounting from the generic renderer. Hosting also requires the host schema
to retain the actual child ID in `children`; renderability alone is insufficient.

`capabilities.surfaces.hosting: false` disables surface hosting for a kind.
`capabilities.surfacePlacement: 'floor-only'` prevents that kind from becoming a
hosted child; it does not prevent the kind from hosting other objects. Cabinets,
columns, stairs, elevators and fences use this child-placement restriction.

`capabilities.surfaces.top` opts a kind into support-height sampling. The viewer
samples its registered mesh by default. A top surface with a data-defined footprint
can supply `supportHeight(node, x, z, { nodes })`; return its height where it
supports a point and `null` elsewhere. Keep footprint and hole rules in the
kind's definition so viewer code can discover support through the registry.

`capabilities.surfaces.renderOpeningContent(node)` can return false when a host
renders a door as a gap, without its leaf, frame or threshold. It defaults to true;
railing walls resolve it per node so ordinary walls keep their door content.

### `surfaceRole`

A kind may declare `surfaceRole?: SurfaceRole` on its definition. It is a colour token only (`core` stores no material), used to resolve the per-role clay/theme colour for untextured surfaces. See [materials-and-themes](materials-and-themes.md).

Per-kind `def.system` components mount alongside via `<RegisteredSystems>`. They run their own `useFrame` and can mark nodes dirty, address meshes by `getObjectByName`, advance animation state, etc. They run **in addition** to `GeometrySystem`, not instead of it.

### `dirtyTracking`

`dirtyNodes` is the per-frame rebuild queue consumed by `<GeometrySystem>` (`def.geometry`), `<FloorElevationSystem>` (`capabilities.floorPlaced`), and the legacy per-kind viewer systems. Kinds none of those consume — structural/organizational kinds like site, building, level, zone, guide — declare `dirtyTracking: false`. The store's set is a `GuardedDirtySet`: `add()` itself refuses marks for flagged kinds, so both `markDirty` and direct `dirtyNodes.add(...)` calls are covered (blindly marking `node.parentId` is safe — a wall's parent is a level, and the guard drops it). A mark without a consumer would otherwise sit for the whole session, defeat every consumer's empty-set early exit each frame, and pollute the perf overlay's DIRTY readout. If such a kind later gains `def.geometry` (or any other dirty consumer), delete the flag.

## `GeometryContext`

The second arg to `geometry()` is scene read access for builders that reference other nodes by ID. Most kinds ignore it.

```ts
type GeometryContext = {
  resolve: <N = AnyNode>(id: AnyNodeId) => N | undefined
  children: AnyNode[]    // resolved children of this node
  siblings: AnyNode[]    // same kind, same parent (drives wall mitering)
  parent: AnyNode | null
}
```

- **Shelf, spawn, item, column, fence segment** — builder reads only `node`. `ctx` argument unused.
- **Wall** — `ctx.siblings` for corner mitering with adjacent walls. `ctx.children` for cutout footprints (doors / windows hosted on the wall).
- **Door / window** — `ctx.parent` for parent-wall thickness, so the frame depth lines up with the wall it's cut into.
- **Roof** — `ctx.children` (its segments) and `ctx.siblings` (the level's other roofs) for the merged outline and the ridges, hips and valleys. The editor plan outlines the eave and rake and runs those lines out to them, as the 3D shows the roof from above; a drafted sheet outlines the wall line and dashes the overhang. The roof projects its segments' and siblings' live overrides and transforms (`floorplanSiblingOverrides`), and a segment's live edit rebuilds every roof on its level (`floorplanAffectedIds`), so the plan follows a move, resize or turn as it happens. Selected or moved, the roof draws each segment's wall line too. Moving a roof or a segment, in the plan or in 3D, catches its wall line on the centre lines of its level's and the storey below's walls (`roof/wall-catch.ts`; a wall drawn by a face at its body's centre) in grid and lines, and a segment's side arrows catch the dragged side the same way, ahead of the grid; Alt and off move it freely. A segment drawn, moved or sized onto walls takes their thickness for its gable and heel walls (`bearingWallThickness`), so they stand flush with the walls below. A porch's, deck's or patio's invisible walls and railings are edges, not walls (`RoofEdgeLine`): drawing snaps to the invisible walls' lines and the railings' outside faces (`roofSnapEdges`), a move or side arrow catches the segment's outer face on them, a segment drawn or picked out to them is set in by half its wall thickness so its outer face stands there (`settleRoofOnEdges`), and Room over such a room roofs its outside edge (core's `outdoorRoomRoofOutline`); they give no wall thickness, and no roof sits on a railing's top. A segment's layers (`buildUp`, below) set its deck and covering thickness, so every reader of `deckThickness` and `shingleThickness` (the roof system, prints, sections) draws the build-up.

`GeometryContext` exists so builders stay pure (no `useScene` import, no store mutation) and trivially unit-testable. The generic `<GeometrySystem>` builds `ctx` from the current scene snapshot once per dirty node; the cost is a few `Map.get` calls.

For level-scoped batch data (wall mitering across an entire level), `ctx` can be extended with `ctx.levelData?.miters` in a future revision — decided alongside the wall migration (Phase 3 of the registry plan).

## Floor-plan scope

`def.floorplan` is a pure `FloorplanGeometry` builder over the same
`GeometryContext` shape. `def.floorplanScope` controls discovery:

| Scope | Persisted parent | Builder coordinates | `ctx.parent` |
|---|---|---|---|
| `'level'` (default) | active level subtree | building-local metres | semantic parent |
| `'building'` | active building | building-local metres | active level |
| `'site'` | active building's Site | site-local metres | real Site |

The floor-plan layer applies the inverse active-building transform to
site-scoped output and paints that output below level architecture. A plugin
therefore keeps one semantic Site child while the same representation appears
from every level of every building on that Site. Scope discovery is
registry-driven; editor code must not name plugin kinds.

`def.floorplanLinkedLevelIds(node)` names other levels whose plans also draw
the node (a stair climbing to an upper floor); the plan builds it there with
`ctx.parent` set to that level.

The read-only plan is part of a kind's render half. A built-in kind declares
`floorplan`, `computeFloorplanLevelData`, `floorplanScope` and
`floorplanLinkedLevelIds` in its `definition.render.ts`, and those builders
import only `core` and `viewer` — never the editor — so
`@pascal-app/nodes/render` draws the plan in a viewer without the editor (the
render bundle gate holds this). The shared plan contract they use
(`readFloorplanContext`, `floorplanGeometryMetadata`, the SVG path and plan
math helpers, the wall grip affordance ids) lives in `core`. A builder may emit
handles while `ctx.viewState.selected`; they are plain data, and a read-only
host never selects. Plan editing stays in `definition.edit.ts`:
`floorplanAffordances`, `floorplanMoveTarget`, `floorplanSiblingOverrides`,
`floorplanAffectedIds`, `floorplanDependencies`, `floorplanDependsOnSiblings`
and the editor's `pascal:editor/floorplan` extension (tools, contextual and
selection dimensions, action menus, schedules).

`FloorplanStyle.fillRule` is the winding rule for compound contours. Use
`'evenodd'` when nested rings represent holes; both the interactive SVG
renderer and PDFKit export preserve it. `FloorplanImage.url` may also be an
inline `data:` URL, which PDF export passes directly to PDFKit rather than
through the asset resolver.

## Bake policy

`def.bake` says how a kind is treated by the GLB bake and the baked `/viewer`.
The bake and the viewer read it through `bakePolicyOf(kind)` /
`kindsWithBakePolicy(policy)`; neither names kinds.

| `def.bake` | In the GLB | Pascal's baked viewer | For |
|---|---|---|---|
| `'static'` (default) | yes | shows the baked mesh | walls, doors, items |
| `'strip'` | no | rebuilds the node live from `scene_graph` with its registry renderer | heavy reference assets (scans, guides) |
| `'replace'` | yes, static | hides the baked meshes and re-renders the kind live | dynamic content (wind-animated plants, interactivity) |

Do not re-apply a runtime effect to baked meshes. The bake optimises geometry
(quantised positions with a per-node scale, instancing dropped, vertices
welded), so a shader written for the live coordinate space distorts on the
baked one. `'replace'` keeps a static snapshot for any glTF viewer and gives
Pascal's viewer the kind's own render path. Its `bakeReplaceRenderer` is
collective: it receives every node of the kind under one baked level and is
portaled into that level's `Object3D`, so it rides level stacking and can draw
instanced meshes in level-local space — per-instance phase for animated
content, and a few non-raycast meshes instead of one per node under the baked
scene's pointer handlers.

The baked viewer never loads the scene graph into `useScene`: the store is
empty there. A `bakeReplaceRenderer` that builds from other nodes — a ground
surface that needs its parent site's polygon and terrain, a water body that
needs its siblings — reads them through its `resolve` prop, which looks up
any node of the graph the artifact was baked from (same signature as
`GeometryContext.resolve`). A renderer that reads `useScene` for that context
draws nothing in the baked viewer. `GlbScene` builds `resolve` from its
`sceneNodes` prop; a host that omits `sceneNodes` leaves `resolve` undefined.

## Export-only geometry

`def.bakeGeometry(node, ctx)` replaces the registered node's cloned subtree
only inside `prepareSceneForExport()`. It exists for procedural runtime trees
whose live GPU representation is not a faithful portable artifact—for example,
an instanced maximum population masked by a TSL material.

The hook receives persisted scene data through `GeometryContext` and returns a
new detached, local-space `Object3D`. That return value is the complete static
snapshot for the node. It must use geometry and materials supported by
`GLTFExporter`; the exporter preserves the registered node's transform and
identity. The live editor tree is neither passed to the hook nor mutated.

Use `bake: 'replace'` with `bakeGeometry` when the generic GLB should retain the
portable static snapshot while Pascal's baked viewer hides it and mounts
`bakeReplaceRenderer` for the richer live result.

`def.bakeGeometryAsync(node, ctx)` is the asynchronous counterpart for material
baking and texture reads. Portable export awaits it once instead of invoking the
synchronous hook; synchronous geometry-only callers retain `bakeGeometry`.
Both return detached, local-space trees owned by the export artifact. Context
includes captured materials and level data as well as semantic node lookup.

Model exports accept `excludedNodeTypes?: readonly string[]`. Matching registered
subtrees are omitted before cloning or invoking either builder. Filtering affects
output, not the complete semantic context available to retained builders.

Settings → Export → **Include in file** discovers procedural kinds from
`bakeGeometry`, `bakeGeometryAsync`, or `bake: 'replace'`, including palette-hidden
kinds. Node filters apply to model downloads, not saved-viewer artifacts, print
profiles, scene JSON, or floor-plan PDFs. GLB and USDZ additionally accept
`includedPresentationIds` for explicitly selected static presentation builders;
live presentation subtrees remain outside `scene-renderer` and are never cloned.

Portable GLB/USDZ outputs freeze instancing and deformation and normalize
material textures, vertex colors, sidedness, and reflected geometry. Saved-viewer
artifacts retain their authored animation clips. Preparation captures the source
synchronously, restores viewer state before asynchronous work, and returns an
owned artifact that callers must dispose after serialization or failure.

## Selection presentation

`capabilities.selectionHighlight` controls only the Editor's material-based
selection and hover presentation. It defaults to `true`, including for legacy
and unregistered kinds. Set it to `false` when a node must stay semantically
selected while its rendered subtree keeps plugin-authored materials—for
example, a paint layer whose NodeMaterial carries the result being edited.

The selection manager and outliner query this capability through the registry,
including after late plugin registration. The capability does not change
selectability, inspector ownership, tool activation, keyboard behavior or
deletion policy. Host code must not special-case the opting-out kind.

## Opting out of a generic path

The registry lets a kind opt in to generic behaviour; it never forces it. Where
a generic path would over-generalise, the kind **omits** the capability or
**supplies its own** module, and its `definition.ts` says why:

- `def.placement` — declare a placement family (see [tools](tools.md#tool-families))
  and the kind needs no `tool`, floor-plan tool or mover: the family places and
  moves it in both views. A bespoke tool is the exception for kinds no family
  expresses, and the uniformity gate counts them.
- `capabilities.movable` — omit it when the move is bespoke (an endpoint drag
  with a linked-corner cascade, a polygon vertex edit) and supply
  `def.affordanceTools.move`. For a kind without `def.placement`, `MoveTool`
  routes to the generic `MoveRegistryNodeTool` only when `movable` is set,
  never merely because the kind is registered.
  A kind with a `def.placement` that stores where it is gets `movable` by
  default; `movable: false` opts it out (a ramp, whose ends are dragged instead).
- `def.renderer` — set it for JSX-only features (GLB via `useGLTF`, `<Html>`,
  TSL materials, React-mounted hosted children) and skip `def.geometry`.
- `def.system` — set it for per-frame imperative work beyond a geometry
  rebuild (door and window animation, zone uniforms).
- `parametrics.customPanel` — replace the generic inspector for a kind with
  non-numeric editors (see [the slider-drag pitfall](#custom-panels-keep-handlers-stable-during-slider-drags)).

A need that fits none of these becomes a new optional definition field
(additive, so existing kinds are untouched), never a `case '<kind>'` in the
framework (DECISIONS.md E-002).

## Choosing the right combination

### `geometry` only

Use this when the kind's meshes are a pure function of its node data. **Shelf, spawn, item, column, fence segment, wall, door (geometry side), window (geometry side).**

```ts
// packages/nodes/src/shelf/geometry.ts
export function buildShelfGeometry(node: ShelfNode): Group {
  const group = new Group()
  group.add(buildTopBoard(node))
  group.add(buildBracket(node, -1))
  group.add(buildBracket(node, +1))
  return group
}

// packages/nodes/src/shelf/definition.ts
export const shelfDefinition: NodeDefinition<typeof ShelfNode> = {
  // ...
  geometry: buildShelfGeometry,
}
```

No renderer.tsx, no system.tsx. The generic renderer mounts an empty group, the generic system fills it.

### `renderer` only (no `geometry`, no `system`)

Use this when the kind composes its scene via JSX-only features and never needs imperative per-frame work. **GLB-backed items, kinds that mount drei helpers.**

```tsx
// packages/nodes/src/<kind>/renderer.tsx
import { useGLTF } from '@react-three/drei'
import { useRegistry } from '@pascal-app/core'
import { useNodeEvents } from '@pascal-app/viewer'

const FurnitureRenderer = ({ node }: { node: FurnitureNode }) => {
  const ref = useRef<Group>(null!)
  const { scene } = useGLTF(node.asset.url)
  const handlers = useNodeEvents(node, 'furniture')
  useRegistry(node.id, 'furniture', ref)
  return <primitive object={scene.clone()} ref={ref} {...handlers} />
}
```

No `def.geometry` — geometry is the GLB. No `def.system` — there's nothing to animate.

### `renderer` + `system` (no `geometry`)

Use this when the kind's tree contains React-only primitives (e.g. `<Html>`) and needs per-frame imperative work that doesn't rebuild geometry. **Zone.**

The renderer composes the tree once. The system pokes uniforms / opacity / transforms by name:

```tsx
// renderer.tsx
<group ref={ref} {...handlers}>
  <Html name="label" position={centroid}>{node.name}</Html>
  <mesh name="floor" geometry={floorGeometry} material={floorMaterial} />
  <mesh name="walls" geometry={wallGeometry} material={wallMaterial} />
</group>

// system.tsx
useFrame(() => {
  sceneRegistry.byType.zone.forEach((id) => {
    const group = sceneRegistry.nodes.get(id) as Group
    const walls = group.getObjectByName('walls') as Mesh
    const material = walls.material as MeshBasicNodeMaterial
    material.userData.uOpacity.value = lerp(currentOpacity, targetOpacity, lerpSpeed)
  })
})
```

### `geometry` + `system`

Use this when the kind has parametric geometry **and** extra responsibilities. **Door, window.**

- `geometry` builds the visible meshes (frame, panels, hardware) as a pure function of node state + parent wall.
- `system` advances animation (`operationState`) in `useInteractive`. The animation *record itself* is the per-frame rebuild signal — the consumer system rebuilds any node with an active entry (doors) or poses named parts directly (windows). Do **not** `markDirty` per animation tick: a dirty mark is one-shot work that must drain to zero, and per-tick marks keep the scene from ever settling (breaks the `?perf` settle detector and any render-on-demand quiet gate). Mark once when the animation completes so the settled pose gets its rebuild.

This split keeps animation state outside the node schema (it's ephemeral — lives in `useInteractive`) while still re-using the generic rebuild path.

## Named meshes work in either pattern

Setting `mesh.name = 'walls'` is just a three.js property. A system targeting `getObjectByName('walls')` doesn't care whether the mesh was created in JSX (`<mesh name="walls" />`) or imperatively in a pure builder (`mesh.name = 'walls'; group.add(mesh)`). Use whichever fits the kind.

## Migrating from custom renderer+system files to `def.geometry`

If your kind's current system *only* rebuilds geometry on dirty (no animations, no cascades, no material poking), it can collapse to a single `def.geometry` function:

1. Extract the imperative `updateXMesh(node, group)` from the system into a pure `buildXGeometry(node): Group` in `packages/nodes/src/<kind>/geometry.ts`.
2. Replace `def.renderer` with nothing — the framework's `<ParametricNodeRenderer>` covers it.
3. Replace `def.system` with `def.geometry: buildXGeometry`.
4. Delete `renderer.tsx` and `system.tsx`.

If the system also handles cascades, animations, or material updates, keep `def.system` and *also* set `def.geometry` — they run side by side.

## Rules

- **Builders must be pure.** No `useScene` import inside a `def.geometry` function. Read scene state via `ctx`. Mutating the store from a builder breaks idempotence.
- **Builders emit local-space children.** The registered `<group>` is positioned/rotated by `<ParametricNodeRenderer>` via JSX (`position={liveTransform?.position ?? node.position}`). Builders return geometry as if the parent were at the origin — never bake the node's world position into vertex coords.
- **One mesh registered per node ID.** The generic renderer registers a single `<group>` per node. If a custom renderer mounts multiple meshes, register the parent group (or whichever object the system needs to address).
- **Custom systems run in addition to the generic system, not instead of it.** A kind with `def.geometry` + `def.system` will see the generic system rebuild children on dirty AND the per-kind system run its `useFrame`. Plan priorities accordingly: `GeometrySystem` and ceiling dirty consumption run at frame priority 2, after the node batch's priority-1 dirty snapshot. `def.system.priority` orders components, not frame callbacks.
- **Dispose on rebuild.** The generic system disposes the previous children's geometry + material before swapping. Custom systems that imperatively add children must dispose what they replace, or accept the GPU-memory cost.
- **`def.renderer` overrides the generic renderer.** Once you set it, you own the mount — `<ParametricNodeRenderer>` is not invoked. The generic geometry system still runs for the kind if `def.geometry` is set, so a custom renderer can register an empty group and let the system fill it.

## `toolHints`

`toolHints?: ToolHint[]` is the registry-owned source for the floating helper shown while
a registered placement or draw tool is active.

```ts
type ToolHint = {
  key: string
  label: string
}
```

Keep labels short and action-oriented. Prefer the default guided-building language:
snapping, angle increments, guides, and validation are active unless the user holds Shift
during the gesture. A `Shift` hint should describe the bypass in user terms, such as
`Free angle`, `Free place`, or `Bypass guided constraints`.

`HelperManager` renders `def.toolHints` through `RegisteredToolHelper`, and active Shift
state can update the row to show that guided constraints are currently bypassed.
`affordanceHints?: Record<string, ToolHint[]>` is the same contract for a kind's own
reshapes, keyed like `affordanceTools`: while a node of the kind is in that `reshaping`
scope the HUD shows those hints instead of the generic reshape rows (the wall split's
cut-count chip lives there). Select
mode is not owned by a node definition, so its helper is derived separately from
selection state, selected-node move/rotate capabilities, and held modifiers.

`placementNotice?(node, { nodes, live })` is a kind's warning about where the node stands, such as an item in a door's way, shown in the same HUD row and in the node's panel through the editor's generic `usePlacementNotice`. It is pure; `live` is the in-flight drag pose, merged in the kind's own frame. See `tools.md` § "Placement notices".

## `frame`

`frame?(node, { nodes, parent })` is the node's frame in its parent's frame, or null
when the node has no pose; `worldPose` composes it into a pose in the site frame. Optional: a kind
without one gets core's frame for its kind, or `storedPlacementFrame` for a kind core does not
know. Built-in kinds set it in `definition.render.ts` to core's function for the kind, which a
headless host resolves without the definition. See [frames](frames.md).

## Pitfalls

### `<GeometrySystem>` must not mutate `group.position` / `group.rotation`

`ParametricNodeRenderer` binds `<group position={liveTransform?.position ?? node.position}>` and the matching rotation via JSX. React only re-applies the prop when its underlying value changes. If the geometry system imperatively zeroes `group.position` after a rebuild — as legacy per-kind systems used to — R3F has no reason to re-render on the next tick and the group stays at the origin. Symptom: the node visually snaps to `(0, 0, 0)` whenever its geometry rebuilds (move commit, dimension change, paint).

The contract is the other way around now: builders produce local-space children; the renderer owns the transform; the system only swaps children.

### Tag geometry-built children with `userData.__fromGeometry`

A registered `<group>` can host **two** kinds of children: meshes the geometry builder created (boards, posts, dividers) and React-rendered hosted nodes (items reparented onto a shelf surface). When the system rebuilds, it must dispose only the previous geometry pass — disposing React-mounted children would tear out their meshes mid-mount, leaving the hosted node in scene state but invisible. Symptom: dragging an item onto a shelf makes the item disappear and never come back.

`<GeometrySystem>` tags every child returned by the builder with `userData.__fromGeometry = true` and `disposeChildren` only removes/disposes children carrying the marker. Custom systems that imperatively add children to a registered group must follow the same convention if hosted children are possible.

### Previews must clone materials before mutating them

`def.preview` typically calls the kind's geometry builder, then walks the resulting meshes and sets `material.transparent = true; material.opacity = 0.5` for a ghosted look. If the builder caches materials at module scope — and shelf, item, and most cache-friendly kinds do, keyed on `material` / `materialPreset` — every committed instance of the kind in the scene shares one material instance. Mutating it in the preview leaks the translucency into every real node that uses the default material; placed shelves render see-through, placed items lose their opacity, etc.

The fix is to clone in the preview, mutate the clone, and reassign `mesh.material` to the clone. On unmount, dispose only the clones — **never** the original returned by the builder, which other nodes still reference. `nodes/src/shelf/preview.tsx` is the reference implementation.

### Host kinds need a `children` field on the schema

If your kind declares `relations.hosts: [...]`, add `children: z.array(...).default([])` to the schema. `useScene.createNode(child, parentId)` writes `child.parentId = parentId` **and** appends `child.id` to `parent.children`. Without the field, the parent-side write is a no-op — `<ParametricNodeRenderer>`'s `n.children.map(...)` then has nothing to mount and the host renderer never sees the new child. Symptom: hosted node lives in `useScene.nodes` but no React mount fires, so the host's tree-node sidebar entry is empty and the 3D scene shows nothing where the host should pick it up.

Migrations matter: if your kind shipped before hosting was added, patch existing nodes in `migrateNodes` so `Array.isArray(node.children)` holds for every loaded scene before the renderer reads it.

### Custom panels: keep handlers stable during slider drags

A `parametrics.customPanel` that selects the whole node
(`useScene((s) => s.nodes[id])`) and lists it as a `useCallback` dependency gets
new handlers on every store tick of a slider drag. `SliderControl` then rebuilds
its pointer handlers while pointer capture is active, and the cascade ends in
React's "Maximum update depth exceeded". Make handlers depend on the selection
only and read the latest node from a ref:

```tsx
const nodeRef = useRef(node)
nodeRef.current = node

const handleUpdate = useCallback(
  (updates: Partial<DoorNode>) => {
    if (!selectedId) return
    useScene.getState().updateNode(selectedId, updates)
  },
  [selectedId],
)

// Keep the aspect ratio: derived from the latest node, not one captured at render.
const handleWidthChange = useCallback(
  (width: number) => {
    const current = nodeRef.current
    if (!current || width <= 0) return
    handleUpdate({ width, height: current.height * (width / current.width) })
  },
  [handleUpdate],
)
```

Handlers now change only when the selection does, never mid-drag.
`<ParametricInspector>` already works this way (per-field subscriptions,
`useScene.getState()` in handlers), so kinds without a custom panel need nothing.

## Capability reference

### `capabilities.roofAccessory`

Marks a kind as a roof-segment-mounted accessory (chimney, dormer, skylight, solar-panel, ridge-vent, box-vent). Presence tells the viewer's roof-merge loop two things:

1. **Dirty cascade.** When the accessory is dirtied (move / resize / reparent), the host segment's parent roof queues a re-merge so its merged shell re-CSGs with the updated cut. The merge loop clears the accessory's dirty bit and queues the parent roof.
2. **Optional CSG cut.** When `buildCut` is set, the merge loop subtracts the returned geometry from the host segment's shin / deck / wall brushes. Returned geometry must be **segment-local**; the viewer handles vertex welding, material group attachment, and `three-bvh-csg` brush wrapping so core stays free of three-bvh-csg deps.

```ts
type RoofAccessoryConfig = {
  buildCut?: (node: AnyNode, hostSegment: AnyNode) => BufferGeometry | null
}
```

Set `buildCut` for kinds that cut **through** the roof (skylight, dormer). Kinds that sit **on top** (vents, solar panels) declare the capability without `buildCut` — the cascade still fires but no CSG cut runs.

```ts
// skylight — cuts through the roof
capabilities: {
  roofAccessory: {
    buildCut: (node, hostSegment) => buildSkylightRoofCut(node, hostSegment),
  },
},

// box-vent — sits on top, no cut needed
capabilities: {
  roofAccessory: {},
},
```

---

### `capabilities.roofs`

A kind that roofs: a node of it is one face of the roof that holds it (a plugin's solved roof plane), as a segment is one of the roof's masses. A roof lists its faces in `children` beside its segments.

- **Holding.** `RoofNode.children` keeps any id, a plugin's own prefix (`roofplane_…`) included. The roof's `validateRelations` refuses a child a write adds whose kind is registered and is neither a segment nor roofs; what a roof already held stays, so an old scene still edits, and so does a kind this runtime has not registered.
- **Rendering.** The roof system merges only the segments into the shell. The roof's renderer mounts each face through the face's own renderer inside the roof's group, so the face stands in the roof's frame, and hiding, selecting, moving or deleting the roof carries it.
- **Reading.** The roof's readers count a face through `outline` and `heightAt`, which `roofFaceShapes(roof, nodes)` turns into the frame of what holds the roof: the storey a roof covers (`roofsOver`), where it bears and the walls it follows, the height of a roof level a seat makes, a view's frame, a floor plate's support, the site plan's roof outline and the level summary. A face is not read for the seat that moves a roof off its storey's walls (`isRoofOnStoreyWalls`): an outline and heights cannot tell a porch on posts from a roof on walls, so the face's writer seats it by the roof-level rule.

```ts
type RoofsCapability = {
  outline: (node: AnyNode) => readonly (readonly [x: number, z: number])[] // the roof's plan
  heightAt: (node: AnyNode, x: number, z: number) => number // over the roof's origin
}
```

The frame is the roof's. A roof standing unturned at its level's origin holds its faces in the level's metres, as a plugin's planes store them; a roof moved or turned takes them with it. A face carries its own heights, so a roof of faces stands where it is placed (`support: { kind: 'level' }`, the default). Readers take a face's lowest and highest points at its outline's corners. A face draws in the plan only if its kind declares `floorplan`, which reads the roof's transform from `ctx.parent`.

```ts
// a plugin's roof plane
capabilities: {
  roofs: {
    outline: (node) => (node as RoofPlaneNode).polygon,
    heightAt: (node, x, z) => roofPlaneHeightAt(node as RoofPlaneNode, x, z),
  },
},
```

---

### `capabilities.encloses`

What a node is in the shell of its storey, in the plan of its level: a `ceiling`, a `floor`, a `room`, a `boundary`, an `opening` or a `roof`. The viewer's interior culling adds the answers up to know which rooms can be seen from where the camera stands. It keeps the sums and every camera decision; a definition says nothing of cameras.

```ts
type EnclosesCapability = (node: AnyNode, nodes) => EnclosureContribution | null

// A plugin's vault closes the storey it stands in.
capabilities: {
  encloses: (vault) => ({ part: 'ceiling', polygon: vault.outline, holes: [], plate: null }),
}
```

- **Return `null`** when this node is no part of the shell, such as one without an outline.
- **Say open when in doubt.** `open: true` on a room, a boundary or an opening keeps drawing what is behind it. A side left out hides furniture that can be seen.
- **`plate`** is the slab or ceiling a part is built as, when nothing shows through it. It hides what is above a floor or below a ceiling, so a deck, a glass floor and a recessed slab give `null`. It is read only on a direct child of the level.
- **A roof's faces** declare `roofs` instead, and the readers take their `outline`. A roof with neither an outline nor such a face covers its whole building.
- **A room proves what it says and no more.** `enclosed`, `ceiled`, `walls`, `openPlan` and the other optional fields are read as "not known" when left out, and what stands in the room is then drawn more often. The viewer keeps the answer (`LevelRoom`) and never goes back to the node, so a kind may store its outline under any name.
- The answer is read by kind (`enclosureOf`), whatever builds the node: a wall of an open class still stands between a room and the outside.

### `capabilities.furnishes`

Says the kind stands in rooms and is no part of the building, so the viewer may leave it out while nothing of its room shows. A kind that does not declare it is always drawn. The viewer keeps no list of furniture kinds, nor of the names a catalog gives them.

```ts
type FurnishesCapability = true | ((node: AnyNode) => Furnishing)

// A plugin's chair: small, on the floor, never moving.
capabilities: {
  furnishes: (chair) => ({
    indoor: true,
    onFloor: true,
    still: true,
    prop: 'decor',
    size: [chair.width, chair.height, chair.depth],
  }),
}
```

- `true` says only that the piece belongs indoors (a shelf, a cabinet).
- A function gives facts: `size`, `extent`, `indoor`, `onFloor`, `still`, `prop`, `interactive`, `animated`, `hung`. The viewer holds the distances and sizes at which each may go. A fact left out is not assumed, and without a `size` a piece counts neither as a `prop` nor as `onFloor`.
- An item answers from its catalog category and its model (`nodes/src/item/furnishes.ts`). A procedural item claims nothing: a recipe can build a facade.

---

### `capabilities.cuts`

Frozen contract (F5b cut intents), not read by any host yet. A kind that removes material from a host publishes what it removes, and each host kernel intersects the intents with its own faces. It supersedes `cuttable`, which nothing ever read: that field stays as a deprecated, ignored alias until plugin API v2.

```ts
cuts?: (node: AnyNode, ctx: { nodes: Record<AnyNodeId, AnyNode> }) => CutIntent[]

type CutIntent = {                   // core/src/schema/cut.ts
  host: { nodeId: string; surfaceId: string; partKey?: PartKey } // a face of the host
  shape: { kind: 'polygon'; ring: [u, v][] } | { kind: 'circle'; center: [u, v]; radius: number }
  depth: 'through' | number          // metres along −normal from that face
  taper?: number                     // radians; positive narrows with depth
}
```

`shape` is in the face's surface chart ([u, v] metres, v = normal × u): a wall's `front` is wall-local (x, y); its `back` runs from `end` (u = length − x); a roof facet's `facet:<id>:covering` has u along the eave and v up the slope. Horizontal hosts are the one exception: a slab's `top` and a ceiling's `underside` take plan [x, z] in the host's local plan, like their `polygon` and stored `holes`, never the chart's mirrored [x, −z] for a top face. A numeric `depth` is a pocket that keeps the host's backing (walls keep at least 5 mm). Executable examples: `core/src/contracts/cut-intent.test.ts`.

How today's cut sources map onto it (their consumers switch in DT-03b and RL-02):

| Source today | Where it is consumed | Intent |
|---|---|---|
| Door and window on a wall | `collectCutoutBrushes` → `createOpeningCutoutBrush` (`packages/viewer/src/systems/wall/wall-system.tsx`), outline from `buildOpeningCutoutShape` | wall, `front` or `back`; the rectangle, arch or rounded outline; `through` (the 2 × thickness brush) |
| Item with a `cutout` mesh on a wall | same loop: the mesh's wall-local bounding rectangle | wall, the item's side; that rectangle; `through` today, a numeric depth for recessed cabinets and niches |
| `roofAccessory.buildCut` (skylight, dormer) | `roof-system.tsx` subtracts the segment-local geometry from the shin, deck and wall brushes | roof segment, `facet:<id>:covering`; the framed opening in slope metres; `through`, applied per segment |
| Door or window on a roof-segment wall face (`buildRoofWallOpeningCut`, `cutScope: 'wall'`) | same, wall brush only | roof segment, `face:<wall face>`; the opening outline; `through` |
| `ceilingCut.buildCeilingHole` (recessed fixtures) | `CeilingSystem` merges the rings as holes | ceiling, `underside`; the same ring; `through` |
| Stair and elevator openings | `stair-opening-sync` and `elevator-opening-sync` persist rings into `slab.holes` / `ceiling.holes` with `holeMetadata` | slab `top` or ceiling `underside`; `through`. The persisted holes stay as they are; intents are how a child cutter publishes |
| Authored `slab.holes` / `ceiling.holes` | the host's own polygon | not an intent: host data |

---

### `capabilities.paint`

Per-kind paint dispatch. Lets the editor's `selection-manager` route paint hover / click / preview through a generic dispatcher instead of adding an `if (node.type === '<kind>')` arm for every paintable kind.

The capability owns four decisions:

1. **`resolveRole`** — which logical surface the pointer clicked. Returns `null` when the face shouldn't be painted (interior slot, oblique normal, etc.).
2. **`buildPatch`** — the node-update partial to commit on click.
3. **`applyPreview`** — applies a preview material to the mesh subtree and returns a cleanup callback. Returns `null` when the mesh isn't mounted yet; the editor falls back to the not-allowed cursor.
4. **`getEffectiveMaterial`** *(optional)* — reads the currently-effective material for a role, walking any parent-fallback chain. Drives the color picker's current-value indicator.

```ts
type PaintCapability = {
  resolveRole: (args: PaintResolveArgs) => string | null
  buildPatch: (args: PaintPatchArgs) => Partial<AnyNode>
  applyPreview: (args: PaintPreviewArgs) => (() => void) | null
  getEffectiveMaterial?: (args: PaintEffectiveMaterialArgs) => {
    material: MaterialSchema | undefined
    materialPreset: string | undefined
  } | null
}
```

**`scopes`** *(optional)* replaces the derived scope set for one surface: `{ scopes, labels?, roleFor? }`, where `roleFor(scope)` names the role a click paints under that scope. The roof's merged shell uses it for a gable (`nodes/src/roof/paint.ts`): `single` paints `gable-left:<segmentId>` (that segment's gable alone), `matching` ("All gables") paints `gables:all` (the roof's edge, every segment's own gable cleared). A wider-scope role carries a `:` so the fan-out routes it through the kind's `commit`.

Implement the capability in a `paint.ts` file next to `definition.ts`. Keep it pure — no `useScene`, no store mutation. Reference implementations: `packages/nodes/src/chimney/paint.ts` (body/top split), `packages/nodes/src/wall/paint.ts` (interior/exterior + normal-based disambiguation).

```ts
capabilities: {
  paint: chimneyPaint,  // imported from ./paint.ts
},
```

---

### `capabilities.assembly`

F2 assembly layers are consumed by the wall readers and renderers; roofs declare the same optional contract. A kind that declares it stores an optional `assembly` field (`Assembly` in `core/src/schema/assembly.ts`): body `layers` from the reference face inward, each with a stable `id` (its `#layer:<id>` address), a `role`, a `thickness`, an optional `material` kind (`stucco`, `osb`, `wood`, …), `slot` and provenance `src`, one source reference `<ns>:<id>[::<sub>]` (`SourceRefString`: printable ASCII, ns ≤ 48 bytes, id ≤ 160 bytes, the `ProvenanceRef` caps). At most one body layer is the `core`, and only a structural role (`structure`, `deck`, `shell`) may be; a layer `slot` is a key into the host's own `slots` (roofs carry a `slots` record for it); `inset`, `bottom` and `lift` belong to `backing` layers only. Preset capture removes every `src` with `provenance` through `withoutSourceIdentity`.

**The stack sets the body.** A host's thickness is the sum of its layers; a writer that edits the layers writes the sum to the host's thickness in the same patch (the WS5 rule). `face: 'exterior'` lists the layers from the outside, resolved from `frontSide` / `backSide` with the front face as fallback.

```ts
type AssemblyHostConfig = {
  reference: 'front' | 'top' | 'underside' | 'covering'
  measure: 'normal' | 'vertical'
  body: (node: AnyNode) => number | null // the thickness the host stores; null = none (roofs)
  backing?: boolean                        // absent = assembly.backing refused
}
```

| Host | `reference` | `body` | Rule |
|---|---|---|---|
| `roof` (declared in `nodes/src/roof/definition.ts`) | `covering` top plane | `null` | One contiguous stack along the facet normal; `air` for gaps. |
| `wall` (declared in `nodes/src/wall/definition.ts`) | `front` (+n) or the exterior face (`face: 'exterior'`) | `thickness` | The layer sum; `wallAssemblyPatch` writes both. The Architect's WS5 helpers (`resolveWallAssembly`, `wallAssemblyFinishRef`, `wallAssemblyFraming`, the presets) read F2. Scenes saved with the WS5 `WallAssembly` shape are converted on load by `migrateLegacyWallAssemblies` (`wallAssemblyFromLegacy`: exterior → `finish`, sheathing → `sheathing`, framing → the `core` structure layer, interior → `lining`), and the inspector edits through `wallAssemblyToLegacy`, a WS5 view plugin readers can use too. |

Each kind declares its own host in its definition; core ships none. `resolveAssemblyStack(assembly, host)` returns each layer's depth and thickness exactly as declared, and, on a host that accepts backing, the backing layers with their depth from the body's far face (a ceiling with no body and insulation backing resolves), never throwing; a stored thickness that disagrees with the sum is reported as `assembly.thickness-mismatch`. `getWallLayerBands(wall, assembly, miters)` slices the mitred plan footprint into one band per layer (`back`/`front` offsets from the centreline along +n, and the footprint ∩ strip rings); it draws no bands on a mismatch.

**Typed build-ups: roof planes and ceilings.** A roof segment and a ceiling store their layers as product choices, not an F2 list: `buildUp` (`RoofBuildUp`, `CeilingBuildUp` in `core/src/schema/build-up.ts`), so a framing tool reads the structure it frames (system, lumber size, spacing on centre) and the inspector edits choices. Absent, a node draws as it always did.

| Node | Layers | Derived | Rule |
|---|---|---|---|
| `roof-segment` | outside in: roofing, underlayment, sheathing, structure (rafters or trusses: size, spacing), insulation, interior finish | `deckThickness` = finish + framing + rigid insulation + sheathing; `shingleThickness` = roofing + underlayment (`roofBuildUpDepths`) | Writers set both with the layers through `roofBuildUpPatch`; while layers are set, the panel shows the two as readouts. Batt and blown fill the cavity (deeper than the framing, they set it); rigid board adds. |
| `ceiling` | bottom up from `height`, the finished underside: finish, framing (joists or truss bottom chords), decking, insulation | the thickness (`ceilingBuildUpThickness`) | The underside stays at the height. With ceiling tops shown, the cap stands on the layers, stopped `CEILING_CLAMP_MARGIN` short of a floor slab above (`ceilingCapLift`). |

Presets (`ROOF_BUILD_UP_PRESETS`, `CEILING_BUILD_UP_PRESETS`) carry their `presetId`; editing a layer clears it. The first roof preset is a 0.100 m deck, the deck of a plane without layers. Both kinds' panel models offer the preset to a multi-selection, in one undo step; the plane panel also applies its layers to the other planes of its roof.

---

### `keyboardActions`

Registry-driven R / T / E key handlers. A kind that wants its own meaning for R (`rotate clockwise`), T (`rotate counter-clockwise`) or E (operate) sets this field on its `NodeDefinition`; the editor resolves the keys through `resolveRotationKey` (`lib/node-rotation.ts`) for the selection, the armed placement and the gizmo alike, never through a per-kind branch in `use-keyboard.ts`.

```ts
type KeyboardActions = {
  r?: KeyboardAction  // R / Shift+R primary action
  t?: KeyboardAction  // T / Shift+T secondary action
  e?: KeyboardAction  // E: operate the node (doors, drawers, appliances)
  axisCycling?: boolean // R/T turn about a user-cyclable axis (fittings)
}

type KeyboardAction = {
  /** Return false to fall through to the editor's default for this node. */
  appliesTo: (node: AnyNode) => boolean
  /** Execute the action. The editor handles preventDefault and the shared sfx. */
  run: (node: AnyNode) => void
  /**
   * Set when the key is not a turn: 'flip' (an opening or wall-mounted object
   * to its host's other face) or 'open' (a skylight). A node whose R applies
   * with a verb never turns freely: no R/T steps, rotate handle or Cmd-drag
   * rotate, and T without its own action does nothing. Unset means the action
   * is the node's turn (plugin API v1, fittings).
   */
  verb?: 'flip' | 'open'
}
```

One key has one meaning per object: free objects turn in 45° steps; doors, windows, gates and wall-mounted items flip (`verb: 'flip'`); skylights open and close (`verb: 'open'`).

```ts
// skylight — R opens or closes operable types; T forces close; a fixed one does nothing
keyboardActions: {
  r: {
    appliesTo: (node) => node.type === 'skylight',
    run: (node) => {
      if (isOperableSkylightNode(node)) toggleSkylightOpenState(node.id)
    },
    verb: 'open',
  },
  t: {
    appliesTo: (node) => node.type === 'skylight' && isOperableSkylightNode(node),
    run: (node) => closeSkylightOpenState(node.id),
    verb: 'open',
  },
},
```

---

### `capabilities.mechanism`

Moving parts people run (a fan's spin, a cabinet's doors, an articulated asset's joints). The action menu's Play/Stop button, E (after the kind's own `keyboardActions.e`), the walkthrough and the baked viewer read it instead of a kind name, so a plugin kind gets all of them by declaring it.

```ts
type MechanismCapability = {
  has: (node: AnyNode) => boolean                            // anything to run?
  isOn: (node: AnyNode, state: InteractiveState) => boolean  // any of it running?
  set: (node: AnyNode, on: boolean) => void                  // start or stop all of it
  verb?: 'open' | 'run'                                      // walkthrough wording, default 'run'
}
```

Operating state is transient: `set` writes `useInteractive`, never the node, so running a mechanism never enters undo, autosave or collaboration. A kind with one switch keeps it in `useInteractive.mechanisms`:

```ts
mechanism: {
  has: (node) => node.joints.some((joint) => joint.type !== 'fixed'),
  isOn: (node, state) => Boolean(state.mechanisms[node.id]),
  set: (node, on) => useInteractive.getState().setMechanism(node.id, on),
},
```

`item` and `procedural-item` declare it over their own interactive state (`nodes/src/shared/item-interactions.ts`). Its GLB clips come from `exportAnimation`: every node that bakes clips lists them in `extras.clips`, and the baked viewer runs `: loop` clips no other controller owns on click and E, stopped at start. Lights are not part of it yet.

---

### `capabilities.exterior`

Whether a change to a node is seen from outside the building. Hosts that follow a change with a camera (Follow Pascal) frame it from outdoors, with the walls up, instead of through a cutaway, and ask the registry; the editor names no kind.

```ts
exterior?: boolean | ((node: AnyNode, nodes: Readonly<Record<string, AnyNode>>) => boolean | undefined)
```

- `true` — the kind always stands outdoors: the roof, roof segments and everything mounted on them (dormer, skylight, chimney, vents, gutters, solar panels), a fence and its gates, the site.
- `false` — the kind never does and holds what is looked at through a cutaway (level, building, zone). The walk up a node's parents stops at it.
- a function — decided from the node's fields and its surroundings: a wall with an exterior face; a door or window in such a wall or in a roof segment (`nodes/src/wall/exterior.ts`). Return `undefined` to say nothing.
- omitted, or `undefined` — what holds the node decides: a node under a `true` kind is outdoors, and so is one that stands in no storey (outdoor furnishing, plants). A sofa in a room is not.

A plugin kind sets it in its own `definition.ts` and is treated as a built-in is (a pool deck sets `exterior: true`).

### `capabilities.revealLayout`

What a kind is in its floor's plan, so a build is revealed room by room instead of in one pulse (see [construction-animation](construction-animation.md)). Both fields are pure functions of the node, in metres on the level's plan.

```ts
revealLayout?: {
  room?: (node: AnyNode) => readonly [x: number, z: number][] | null                   // an outline of a room (zone)
  line?: (node: AnyNode) => readonly [[x: number, z: number], [x: number, z: number]] | null  // bounds rooms along a line (wall)
}
```

What stands in a `room` (walls along it, furniture in it) is revealed together around its centre, and the rooms of a floor sweep across it. A `line` stands at its middle: the room on either side of it is its room, and lines in no room run along the lines they meet end to end. The derived plates and ceilings of a level also go out, in a deletion, with the `room` and `line` nodes a commit takes off it. A kind that declares neither is still placed by its own `position`, `polygon` or `start`/`end`.

---

## See also

- [renderers.md](renderers.md) — `NodeRenderer` dispatch and the contract for a custom `def.renderer`.
- [systems.md](systems.md) — per-kind systems, frame-priority ordering, and core/viewer split.
- [scene-registry.md](scene-registry.md) — how `sceneRegistry` indexes nodes by ID and type.
- [Registry type definitions](../../packages/core/src/registry/types.ts) — schemas, capabilities, parametrics and MCP contracts for node kinds.

### Engine-compiled geometry

A definition may provide `compiledGeometry: { build, dependencies }`. `build` takes the plain
geometry input contract and returns owned typed buffers; it must remain worker-safe. `dependencies`
is the host-side resolver and returns serializable data. An edit of what a node depends on builds it
again; declare `pure: true` when `build` and `material` read nothing but the node, that data and the
materials of their slots, and it is built only if one of those changed. A `geometry` adapter remains useful for
export and hosts outside ViewerEngine. When the engine claims a definition, the island omits its
node fibers and source meshes; the compiler owns rendering, address identity and bounds.

A static asset adapter may provide `compiledAsset: { eligible, load, tiers?, loadSphere? }`. The loader resolves the
existing authored material/asset policy and returns `{ root, release }` for buffer extraction, or
null when animation or another unsupported feature requires the island renderer. The extracted
object is never added to the live scene. `release` relinquishes that load’s shared source ownership;
the bridge calls it on replacement, fallback, stale completion, scene load and disposal. Pending
assets retain their island renderer until compiled primitives are ready. See `packages/viewer/src/engine/README.md` for page and picking
ownership.

The adapter also says what levels of detail a model has, and the viewer picks among them:

- **`tiers(node)`** returns the model's `bounds`, the `mesh` of each level (its `key`, the `file` it is fetched from, and `load`, which gives the placement as the adapter's own `load` must receive it), and `standIns`, what may be shown until the mesh a place needs is there. `lods` carries the measured costs, when there are any. Return `null` for a model that is always drawn whole.
- **`loadSphere(node, parent)`** says where the node stands, to rank its load for the camera. A kind without it loads first.

Which level the camera needs, whose turn it is to load, what stays in memory and when a swap reaches the screen belong to the viewer (`visual-tiers.ts`, `visual-lod.ts`), which knows neither manifests nor catalogs. The item's own reading of both is in `packages/nodes/src/item/visual-tiers.ts`.

### Multi-level rendering capabilities

Element-base nodes with resolved vertical bindings use the render compiler across storeys.
When all crossed levels are visible and assembled, the node renders whole in its base level.
Solo and exploded views use capped slices in each crossed storey, with keys prefixed by
`address#slice:levelId`. Every slice picks the same node and participates in its highlight;
one semantic stand-in stays in the base storey. Hosted children follow the storey containing
their vertical centre. Only crossing elements and their hosted dependents rebuild on a level
presentation change. `compiledGeometry.supportsBand` opts a builder into closed slices via
`PlainGeometryInput.band`; other builders use `clipPlainGeometryToBand` from core geometry.

Walls are sliced the same way. A level that serves as the roof level (`servesAsRoofLevel`) is no
storey to slice a wall at: a gable stays whole with the storey under the roof. Other elements keep
their slice there.

Plans include the active level's children and physically crossed nodes. A wall or element's
optional top-level `showOnLevels` replaces that plan list only; it does not change ownership,
rooms, 3D or IFC. The plan projects openings intersecting the band from the floor to its
1.2 m cut, using the same opening floor datum as 3D. A crossed wall retains normal styling
through the cut and becomes lighter only when wholly below it. The editable registry layer,
read-only preview and plan exports share membership and cut context.


### Pure host and port declarations

Core's `node-behaviors/*-surfaces.ts` and `*-ports.ts` declare the built-in kinds' persistent
surface charts, opening hosts and distribution ports. `registry/surface-host.ts` and
`node-behaviors/ports.ts` dispatch those declarations without loading UI definitions, so
placement, intent settlement, ingress and headless operations use the same geometry.
The shared algorithms consume the declared capabilities; kind-specific charts and port
profiles belong in the kind's runtime declaration, outside the schema import graph.
