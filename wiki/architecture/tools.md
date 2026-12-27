# Tools

*Editor tools, the five placement families, and registry-owned interactions.*

Applies to: `packages/editor/src/components/tools/**`, `packages/editor/src/lib/{placement-family,drawing-family,run-gesture,gesture-lifecycle}.ts` and `packages/nodes/src/*/{tool,floorplan-tool,move-tool}.tsx`.

Tools are React components that capture user input (pointer, keyboard) and translate it into scene edits. Most kinds ship no tool at all: they declare a **placement family** on their `NodeDefinition` and the editor provides the tool in 2D and 3D. Cross-kind and application-level tools (selection, paint, terrain, site boundary, zones) live in `packages/editor/src/components/tools/`. A kind that still needs bespoke glue colocates its 3D `def.tool`, its floor-plan tool extension and its mover in `packages/nodes/src/<kind>/`, so the complete kind registration stays removable and discoverable as one unit. These components may consume the public editor interaction APIs, but must not add app-specific state or import from `apps/editor`.

## Lifecycle

`ToolManager` (`packages/editor/src/components/tools/tool-manager.tsx`) reads `useEditor` (phase + mode + tool) and mounts the active tool component. A kind with `def.placement` mounts `PlacementFamilyTool` (`components/tools/families/placement-family-tool.tsx`), which picks the family's controller; otherwise the kind's `def.tool` mounts. Moving a node follows the same split: a kind with `def.placement` moves through its family (`PlacementFamilyTool` for surface and opening kinds, `DrawingFamilyMoveTool` for drawn kinds), and the `MoveTool` dispatcher (`components/tools/item/move-tool.tsx`) routes everything else to the kind's `def.affordanceTools.move` or, for a kind that only declares `capabilities.movable`, to `MoveRegistryNodeTool`. When the tool changes, the old component unmounts, cleaning up any transient state.

> **What the user is doing right now** is owned by the interaction state machine, not by tool-local flags. A tool that starts a placement / move / handle / reshape / box-select / paint interaction enters it through `useInteractionScope.begin(...)` and leaves through `end()` — see [interaction-scope](interaction-scope.md). Do not add a new `useEditor` flag for a new interaction.

## One edit gesture

Every migrated edit input — a family placement or move, a descriptor handle drag, the move-and-rotate gizmo, a `SliderControl` drag or a typed value — runs through `runGesture` (`packages/editor/src/lib/run-gesture.ts`), layered on `beginGesture` (`lib/gesture-lifecycle.ts`). A kind or family supplies an `EditGesture` (`@pascal-app/core`, `registry/edit-gesture.ts`):

```ts
type EditGesture<I> = {
  begin(ctx: GestureContext): void                       // capture authored state
  preview(input: I, snap: SnapResult | null): GesturePreview // transient channel only
  commit(tx: DocumentTx): void                           // creates, deletes, reparents, updates
  cancel(): void
}
```

- **Previews never write the store.** `preview` returns a transient preview that the runner publishes on the document's transient channel (`document.transient.publish(owner, preview, { transfer: true })`). Nothing is marked dirty per frame and no compiled stand-in is materialised; frames and bounds come from the document, and lookups during a drag go through indexes, never a scan of every node.
- **Commit is one undo step.** `commit` runs inside one document transaction under the shared history boundary (`beginSceneHistoryPauseSession` → `commitStep`), so a placement that splits a run, reparents a child and writes a binding is still one step. Family kinds, descriptor handles and numeric inputs never call history helpers themselves; the retained bespoke tools still do (the wall mover opens a pause session, the cabinet tool pauses history for each leg of a stretched run) until they migrate. Split views of the same edit pass the same `gesture` key and share the boundary.
- **Escape cancels the live gesture.** `beginGesture` owns cancellation: Escape, undo or redo, a mode, level or selection change, or the owner unmounting calls `cancel`, which restores authored state and clears the transient preview.
- **One snap call.** A `SnapResult` says whether it carries a datum: alignment, grid and angle snaps carry none; level, axis, surface and port snaps do, and committing writes the binding or link.

## Tool families

A kind declares `placement` (`{ goesOn }` when it is put down, `{ family, options }` when it is drawn; `PlacementDefinition`, `packages/core/src/registry/placement.ts`); the framework provides the tool in 2D and 3D from one controller per family, all on `runGesture`. A migrated kind ships no `def.tool`, floor-plan tool or move tool.

| Family | Gesture | Controller | Options |
| --- | --- | --- | --- |
| Placed (no `family`) | A ghost follows what is pointed at; click places. An opening slides along its host and can change host. | `lib/placement-family.ts`, `components/tools/families/placement-family-tool.tsx` | `goesOn`, `pose?` (`normal`, `vertical`), `snapTo?` (`axis`, `port`, `back`), `parent?` (`level`, `building`, `site`) |
| `draw-along-path` | Click, click, chaining; double-click or Enter finishes; Escape drops the pending segment or corner (legs already committed in a chain stay); typed length; Tab cycles angle rays. | `lib/drawing-family.ts`, `components/tools/families/drawing-family-tool.tsx` | `ends` (`free`, `ports`), `vertical`, `closable`, `single` |
| `draw-area` | Click corners; close on the first point, double-click or Enter; the corners then edit as `point` handles. | same as above | `holes`, `elevation` (`level`, `ceiling`, `ground`) |
| Move and rotate | The gizmo and R/T on any selected movable node. | the registry mover and the gizmo (`lib/gizmo-handles.ts`) | none (not declared) |

**Shared input.** The families read the canvas through one input path (`hooks/use-grid-events.ts` and the family tools). A click whose press travelled more than 5 px, started a camera drag, or carried Shift (Shift is the snapping-mode tap) never places or adds a point. A double-click finishes a drawing without adding the second click's point. The ghost and the placement grid clear when the pointer aims at the sky (`grid:leave`), leaves the canvas, the camera moves or the view changes; a press-drag released off the canvas still commits at its last valid spot. Kinds placed on the Site's ground (`placesOnSiteGround`, `lib/site-ground-tools.ts`) query terrain from the Site datum and draw the grid on the Site's axes, its finite patch recentred in whole sections near where the ghost lands.

**Placed kinds.** A host says what each of its surfaces takes (`offers`: `takes`, `facing`, `dim`, `carries`), a kind says what it asks for (`goesOn`), and the two meet by those words alone (`surfaceMeets`, `@pascal-app/core`): a window goes wherever a surface takes `light`, a gate wherever a line takes a `gap`. Every kind goes through the same steps, in both views:

1. **Pick** (`lib/placement-pick.ts`): the host and the surface the pointer means. In plan the tops of tables, shelves and countertops come first, with what is under them for a thing that has no room there.
2. **Snap** (`lib/placement-snap.ts`): the grid, alignment, axes, ports.
3. **Land** (`lib/placement-land.ts`): on the surface, on the ground, or in the host.
4. **Room** (`lib/placement-room.ts`, a host's own `room`): whether it fits there.
5. The kind's own functions, all optional and pure, shared by preview and commit: `seed` (what a new one starts as), `fit` (what it makes of the place, or why not), `plan` (what comes with it, or why it cannot be there), and `arrive` (the storey a new one goes to). A refusal marked `alt` is one Alt passes.

**Taken by its grip** (`lib/placement-grip.ts`). A thing that stands somewhere goes from there, in its host's own coordinates, as far as the pointer goes on that surface. No movement writes nothing. It keeps its host and side until the pointer clearly leaves that face for another that can take it.

A drawn kind may supply `create`, `validate` (a refusal reason) and `placedFields`. What the O and L keys go through (`toolChoices`: a list of patches per key, optionally gated by `when`) and whether the tool can start (`toolReady`) are data of the tool, beside `toolOptions`. The options, their values and the functions are counted by the uniformity gate; a new one is a deliberate change, not a per-kind convenience.

`fit` may name `changes` to other nodes that fit themselves with the placed one (a stair at a deck's edge and its flight). The parts a plan creates under the placed node are drawn, aligned and landed with it.

A kind that declares its own move point (`ownMoveHandle`: a `point` with a `commit`, for the whole node) moves by it from the grip, from Move and from a body drag alike: a roof and its planes catch the walls below that way.

**Outlines.** A `draw-area` kind can take other outlines than the point by point polygon. It declares them as data in the `pascal:editor/drawing-outline` extension (`DrawingOutlineExtension`: `outlines`, `below`, `turns`, `continues`) and shows the choice with `drawingOutlineOption`: a two-corner `rectangle`, the `room` under the pointer, or the `arc` of a curved wall. The family owns every pick, snap and refusal; `create` receives the drawn outline as its third argument (`DrawnOutline`, transient, never saved), and a kind that saves the polygon itself needs no `create`. With `below`, the outline snaps to and picks from the level underneath too. With `continues`, the tool stays armed with what was drawn selected, so the next outline can join it (a roof's planes). An outline's `otherwise` is what the cursor says over what that outline follows while another one is being started. Slab and roof use it.

**Member surfaces.** Some surfaces are read as the bigger one they sit on: a pointer on a gutter is on its roof. A kind that asks for what the member's own line takes goes on the member itself: a downspout on a gutter's `run`, at the run coordinate pointed at, wherever the run goes. `plan` reads the member and the coordinate from the draft's `surfaceBinding`.

Example (the window):

```ts
placement: { goesOn: [{ facing: 'side', takes: 'light' }] },
toolChoices: [
  { key: 'O', field: 'windowType', patches: [/* one patch per type */] },
  { key: 'L', patches: [/* one patch per style */], when: { windowType: 'fixed' } },
],
```

Grep `goesOn:` and `family: '` under `packages/nodes/src` for the kinds on each.

### Kinds that keep their own tools

Kinds that need more glue than a data move keep a bespoke `def.tool` (and often a floor-plan tool and mover) until they migrate: wall, cabinet, fence, lean-to extension, dormer, measurement, construction dimension, pipe and duct segments and fittings, lawn and downspout. Their tools follow the rules on this page. The cabinet tool keeps only what the families lack (a run stretched in legs, typed places and sizes, cabinet or island): one cabinet put down, or let into a run, is a placed definition it hands to `createPlacementFamilyGesture` (`nodes/src/cabinet/placement.ts`), so its preview, checks and one-step commit are the family's. It is not registered as `def.placement`, which would send the whole kind to the shared tool. Editor-owned tools that are not a kind's placement stay in `components/tools/`: box select, paint region, site boundary editor, terrain sculpt and the zone tool.

### Family behaviour every kind gets

- **The first surface under the pointer decides the landing.** The controller takes the first surface on the pointer ray; it does not cycle or prefer a host behind it. What hangs on a wall hides the wall behind it; what stands on the floor lets the wall through. Kinds hosted only by the Site (the garden kinds and lawn, `placesOnSiteGround`) land on the Site ground under each event's own ray (`familySurfacePoint`, `lib/family-surface-point.ts`; one resolver for placement and drawing), whatever level is selected, and the Build panel's "Placing on" banner (`BuildPanelPlacementSection`, for hosts that mount it) reads **Ground** while one is armed.
- **Floor items against walls.** A floor item snaps back-flush against a wall it nears but stays a floor item, parented to its level, with free rotation; deleting the wall leaves it where it stands. Items also land on shelves and on top of wall-mounted items.
- **Refused placements show why.** A proposal that cannot commit (`valid: false`) keeps the ghost at the cursor, tinted red, and carries a `reason` ("Point at a wall to place this.", "Place the object inside the supporting surface.", "This position overlaps another object. Hold Alt to place freely.", or the kind's own `validate` text). The reason is drawn beside the ghost in 3D (`PlacementReason3DLayer`) and in the plan, through `usePlacementPreview.setValidity`. A refused click does nothing.
- **Alt places freely within limits.** Held Alt drops the family's grid quantisation, wall and alignment snaps, opening clamps, surface-region and overlap checks. It does not satisfy a required host (a wall or ceiling item off its surface is still refused, Alt never adds a surface), and structural validity survives it: only a refusal its kind marks `alt` is passed, and the drawing families always run `validate`.
- **R and T.** One key, one meaning per object (`resolveRotationKey`, `isFreeRotatable` in `lib/node-rotation.ts`). Free objects turn in 45° steps, R one way and T the other, through one gesture-owned turn count. A kind whose `keyboardActions.r` carries a `verb` never turns freely: `flip` sends doors, windows, gates and wall-mounted items to the host's other face, `open` opens or closes an existing operable skylight (T closes it; a fixed skylight does nothing, and a fresh skylight placement takes neither key); T does nothing on a flipped kind. Hosted openings and ridge- or eave-snapped accessories never rotate freely. The same rule drives the selected node, the armed placement and the gizmo, and each key plays its sound while placing.
- **O and L** cycle the kind's `toolChoices` while placing (doors' and windows' type and style; L only while a window is Fixed).
- **Continuation.** A placement that ends with "Place multiple" (`continuationByContext.point === 'repeat'`, cycled by C) re-arms a fresh draft after each click; otherwise the placed node is selected and the tool finishes.
- **Opening ghosts and the wall plane.** Doors and windows sit at the cursor on their host, snap along the wall in grid mode with a live cutout, and window sills land on the grid. Refused openings rest on the surface too (doors on their base, windows at sill height).

## The grid during placement

The 3D grid patch (`components/editor/grid.tsx`) shows whenever a build tool is armed, a placement or move is in flight, or a drawing scope is active, in every snapping mode (snapping Off included); outside those it shows only while grid snapping is the active mode. The plane follows what is being placed (`resolvePlacementGridSurface`, `lib/placement-grid-surface.ts`): for doors, windows, gates and wall-mounted items it lies on the hovered wall's plane and is drawn through the wall so the far side reads too; on a roof it follows the slope's chart; for floor items, including one snapped against a wall, it stays horizontal at the support height; for Site-ground kinds it sits at the ground under the pointer, on the Site's axes, its patch recentred near the landing. It clears with the ghost when the pointer aims at the sky or leaves the canvas, and while the camera moves or the view changes. The step is `gridSnapStep`.

## Picking a selected object up

A second, unmodified click on the sole selected movable object picks it up — in 3D and in the plan alike — within that click (Alt, Shift or Cmd/Ctrl clicks, multi-selections and delete mode do not pick up): it follows the pointer through its family or mover, and the next click drops it; Escape puts it back. Dragging still moves directly. The floating action bar offers the same verbs for every object: Move, Duplicate, Delete and Select parent, the last only when the parent is itself selectable.

## Tool shortcuts by phase

Arming a building tool keeps the active phase and Scene tab. The `1` and `2`
shortcuts switch Site and Building; a canvas hit on a house enters Building
from Site. `F` arms the item tool and opens the catalog, and `B`, `P`, `M`, and
`Z` arm their tools. Outline editing (slab and ceiling corners as `point`
handles, the zone boundary editor) follows the selection in select mode,
whatever was armed before.

## Rules

- **Tools mutate `useScene` for committed changes and `useLiveTransforms` for ephemeral drag state.** A tool's end-of-interaction write (click-to-commit, release-to-commit) goes to `useScene` and is captured in undo history. Per-mouse-move previews go to `useLiveTransforms` so history and subscribers aren't spammed.
- **Editable controls own their keys, including during an armed or active gesture.** Global capture and bubble listeners must reject `isTypingTarget(event.target)` (`packages/viewer/src/lib/typing-target.ts`) before rotation, cancellation, clipboard or history actions. A guarded editor-shell listener cannot protect an independent tool's earlier capture listener; do not stop all bubbling from a text field instead. Keyup must still clear held modifiers and clean-tap candidates after focus enters a field. Keep the explicit run-length input snapping/draft-history exception and the global save shortcut.
- **Live-drag exception for direct mesh transforms.** During an active drag a tool may apply a transform offset directly to `sceneRegistry.nodes.get(id).position`/`rotation`/`scale` *when and only when* the same offset is mirrored into `useLiveTransforms` for that node. This exception exists because the 3D renderers don't reconcile `useLiveTransforms` onto `mesh.position` yet; once a `LiveTransformSystem` does that, this exception goes away. Conditions:
  - The mesh offset must mirror the `useLiveTransforms` entry (**same exact value**, not "same conceptual translation"), so anything reading `useLiveTransforms` sees the same preview as the 3D view. `ParametricNodeRenderer` (used for every kind that ships `def.geometry`) binds `<group position={liveTransform.position}>` via React — every Zustand notification re-renders and reconciles the group's position back to whatever value `useLiveTransforms` holds. If `mesh.position.set(delta)` and `useLiveTransforms.set({ position: someOtherValue })` disagree, the two writes fight every frame and the user sees jitter during the drag.
  - **For position-based kinds (spawn / item / column)**: the `position` field on the node IS the group's local-frame position, so `useLiveTransforms.position` should hold the live world position of the node (matches the eventual `scene.update`).
  - **For polygon-based kinds (slab / fence / ceiling / wall)**: the node has no `position` field — the canonical group position is `[0,0,0]` with geometry built in level-local coords. `useLiveTransforms.position` must hold the **delta** the tool wants to translate by (`[deltaX, 0, deltaZ]`), not the world location of the polygon's center. The cursor sphere position (which IS the translated polygon center) is tracked separately via React `useState`, not `useLiveTransforms`.
  - The offset must be cleared on tool unmount, cancel, *and* commit — both `mesh.position.set(0, 0, 0)` and `useLiveTransforms.clear(id)`.
  - The tool must not generate or mutate geometry in this path — only transform writes. Geometry generation still belongs in a core system.
- **No business logic in tools** — delegate geometry/constraint rules to core systems.
- **Snapping is mode-driven, not a held-Shift bypass.** Placement, move, rotate, resize,
  endpoint drag, and handle drag are guided building — grid/object snapping, canonical angle
  increments, alignment guides, distance feedback — but the active behaviour is an explicit,
  always-visible, **per-context** mode (the contextual HUD chip), not a hidden held key:
  - **Shift (tap)** cycles the snapping mode for the active context (`wall` grid/lines/angles/off ·
    `item` lines/grid/off · `polygon` grid/lines/off — one persisted mode per context).
  - **Alt (hold)** is force / free: commit the raw cursor past snap *and* past an ordinary invalid /
    colliding drop (not past a missing host or structural validation, see "Family behaviour every
    kind gets"). It is the only momentary "bypass" key. The retained pipe and duct run tool keeps
    held Alt for a vertical riser (`distribution-run-tool.tsx`); the family-drawn linesets and liquid
    lines toggle vertical runs with **V** instead.
  - **Ctrl (tap)** cycles the grid step.
  - Read snapping through the single path — `isGridSnapActive()` / `isMagneticSnapActive()` /
    `isAngleSnapActive()` (`store/use-editor`), which resolve the active mode from the interaction
    scope via `getActiveSnapContext()`. **Never** read `event.shiftKey` / `event.nativeEvent.shiftKey` /
    `modifiers.shiftKey` to bypass snapping, and never apply a grid step that isn't gated on
    `isGridSnapActive()` (`const step = isGridSnapActive() ? gridSnapStep : 0`). A snappable kind declares
    `NodeDefinition.snapProfile` (`'item' | 'structural'`) so its context, mode-set, and chip fall out
    with no per-kind switch. The contextual HUD renders the snapping chip for **any** tool that resolves
    to a snap context — `helper-manager` gates the generic `RegisteredToolHelper` on `snapContext` (or
    `continuationContext`), not on the presence of hand-written `def.toolHints`, so a snappable draft tool
    with no bespoke hints (e.g. `zone`) still advertises the Shift = cycle control it already honors. See
    [interaction-scope](interaction-scope.md) § "Snapping mode & modifiers" and `lib/snapping-mode.ts`.
  - **Sanctioned exception — wall connect snap.** Wall drafting keeps a tight, mode-independent
    "connect" snap so a room can still close in the non-magnetic modes (`grid` / `angles` / `off`):
    within `TUNING.wall.touch` (0.05 m, `core/src/tuning.ts`, the one table of what tools catch on) of an
    existing wall's endpoint / midpoint / crossing / body, the drafted point sticks onto it (and the
    beacon shows). This is *connectivity*, not alignment — the snap runs from the already
    mode-positioned point, so grid quantise / angle lock / free placement are respected right up to
    the wall and only the last few cm stick. It is **not** a Shift bypass and must not be gated on
    modifiers. See `snapWallDraftPointDetailed` in `components/tools/wall/wall-drafting.ts`.
  - **Sanctioned exception — lean-to structural connection snap.** Moving or resizing a
    `lean-to-extension` keeps a tight, mode-independent edge/height catch to a neighboring
    extension. This is connectivity: the joined roofs become one structural run with shared
    gutter ends and a single joint post. It runs after the active grid/free proposal and is
    bypassed only by held Alt. The same rule applies in 2D and 3D.
- **Constraints and guides can be decoupled.** When a stronger constraint owns the proposal —
  a wall segment's 45° lock while in `angles` mode — the tool may still publish passive dashed
  alignment/proximity guides as long as it does not apply the guide snap delta. Use this for chained
  wall segments: users keep the fast constrained draft but still see proximity feedback for later points.
- **Vertical structural datums use their own ephemeral guide channel.** Slab, ceiling, wall-base,
  and fence-base elevation handles resolve same-level structural Y targets through scalar snap
  callbacks, then publish a short horizontal datum + elevation readout only while exactly aligned.
  The payload is owner-scoped and cleared through the handle descriptor's `onDragEnd`; it is editor
  feedback, never a scene node. Do not encode Y datums into the floor-plane XZ alignment store or
  the wall-opening guide store — their coordinate and lifecycle contracts differ.
- **Help mirrors the model.** The shortcut dialog and the contextual HUD are part of the interaction
  contract: they describe the always-visible mode chip + `Alt` = force, **not** a hidden Shift bypass.
  The HUD is driven by the active interaction scope, so it shows only the current context's controls.
- **Tool keys are listed once.** `lib/tool-shortcuts.ts` holds the keys that arm a tool and the
  tooltip text built from them (`withToolShortcut`: "Door (Shift+D)"), which the Build panel tiles of
  both hosts and the shortcut dialog use. Where a tool's own letter is already a key (W/A/S/D pan, R
  rotates or flips), the tool takes Shift with that letter: Shift+D door, Shift+W window, Shift+S
  stairs, Shift+R roof. Pan stands down for those chords (`claimsKeyboardPan`); during a gesture that
  holds Shift (moving, placing, a handle drag, mesh editing…) the chords are off and Shift+WASD pans
  as before, and an armed placement keeps Shift+R as its own R. A family's own keys (R/T, O/L, C,
  Alt) and their HUD wording belong to the family, one wording each; a migrated kind declares none. `B` arms the wall tool on the Rooms
  shape picked last (see *Wall lifecycle*).
- **Preview geometry is local** — transient meshes shown while a tool is active live in the tool component, not in the scene store.
- **Clean up on unmount** — remove any pending/incomplete nodes *and* any live transforms/mesh offsets when the tool unmounts.
- **Prefer the scene store and core hooks over viewer internals.** Editor tools may use the viewer's public APIs (the family tool reads `useViewer` and the viewer engine; the dependency direction is core → viewer → editor), but never reach into viewer internals. `sceneRegistry` is exported from `@pascal-app/core` and is the allowed door into the Three.js graph for the narrow purposes above.
- Each bespoke tool should handle a single, well-scoped interaction. Split complex tools (e.g. "draw + move") into separate components selected by `useEditor`.
- **Run edits through `runGesture`.** A bespoke tool's commit goes through one gesture (one undo step, Escape restores). The older session shapes (`useLiveTransforms` previews, pause sessions opened by hand) survive only in the kinds that keep their own tools; do not add new callers.


## Adding a new kind's placement or a new tool

1. **Declare a family first.** A new kind declares `placement: { family, options }` with the hooks it needs; it gets its tool, plan tool, mover, hints, refusals and R/T behaviour for free. Do not write a `def.tool` for something a family expresses.
2. **A bespoke tool is the exception.** If no family fits, write `def.tool` (and `extensions['pascal:editor/floorplan'].tool` for the plan) in `packages/nodes/src/<kind>/`, run its edits through `runGesture`, and follow the rules above. The uniformity gate counts kinds with their own placement tool and input handling; raising that count needs a reason in the PR.
3. **Editor-owned tools** (not a kind's placement) go in `packages/editor/src/components/tools/<name>/` and register in `ToolManager` under their tool id, with the id added to the `useEditor` tool union.
4. If the tool requires new node types, add schema + renderer + system first.

## 2D ↔ 3D behavioral parity (default expectation)

The 2D floor-plan view and the 3D view are two presentations of the **same** edit. Whenever a behavior is applicable to both, it must exist in both — the *mechanism* may differ (a 3D raycast hover vs a plan-space nearest-wall query; a real mesh ghost vs an SVG symbol), but the *felt behavior* should match. When you add or change an interaction in one view, port it to the other in the same change, or write down why it genuinely doesn't apply.

For the family kinds parity is structural: one controller per family receives both the canvas hits and the plan's pointer events (the plan's `grid:move` / `grid:click` carry plan coordinates through the level frame), so a door or window behaves the same in either view by construction. Keep it that way — a view-specific branch in a family controller is a parity bug waiting to happen. Doors and windows keep these in both views:

- **Snap target**: the nearest wall to the true cursor (a wall raycast in 3D, the plan distance to the wall's centreline in 2D, inside the wall's snap band), free-follow off-wall with a red ghost and its reason, commit only on a host.
- **Move SFX**: one `createMovementSfxTick` (`lib/sfx/movement-tick.ts`) per gesture plays a soft `sfx:grid-snap` per grid step while sliding, quantised and deduped, and `sfx:item-place` on commit.
- **Swing from the cursor side** while placing a door with its tool: the leaf swings into the side of the wall the cursor is on (`placementSwing` in `nodes/src/door/swing.ts`), in 3D from the hovered face's normal and in 2D from the side of the wall the plan point is on (`wallSideOfPlanPoint`, which gives the plan's synthesized `wall:*` events their normal). A door on an outside wall still faces out (`placedDoorFace`); only its `swingDirection` follows the cursor. R flips facing and swing together. A selected door's action bar carries *Swap hinge side* (hinges and handle trade jambs) and *Swap swing side* (`nodes/src/door/actions.tsx`), so neither needs the panel's Swing section.
- **R-flip** facing mid-placement (the door's and window's `keyboardActions.r` with `verb: 'flip'`), **Alt (hold)** to place freely past snapping, clamps and collisions (guides stay visible) and **Shift (tap)** to cycle the snapping mode — the rule above, never a held-Shift bypass — faithful ghost/symbol, one undo step per gesture.
- **Corner windows.** A window that ends at a corner has a **Corner** section in its panel: *Wrap the corner* adds the matching window on the other wall (the same width, height, sill, type and frame), *This side* and *Other side* set each side's width with its corner end pinned, *Fused glass* or *Corner post* sets the corner (only a fixed window's glass fuses: the other types keep their frames and meet at the corner as at a post, so the choice shows only for fixed windows), and *Unwrap* leaves two plain windows. The agent's `add_corner_window` builds the same pair (core `planCornerWindow`, `wrapCorner`, `unwrapCorner`); the wall cut runs past the wall's end so the corner opens between the sides at any angle, and in the plan each side runs to the walls' mitre, so the corner reads as glass there too. A pair holds only while each side reaches its corner end, both walls end at that corner on one level and the angle stays between 10° and 170° (`cornerPair`, which the viewer, the plan and every tool read). Deleting one side, dragging it off its corner (3D or plan) or onto a roof or dormer leaves the other a plain window, framed at the corner; a window whose frame was built for a pair that has since broken (a wall moved away) is rebuilt. A copy of one side is plain; a level duplicated, or both walls copied and pasted, keeps the copies joined to each other. **Merge windows** (core `mergeWindows`, the agent's `merge_windows`, one operation for both surfaces): select two windows and use *Merge windows* in the multi-selection panel (the panel gives the reason when it will not merge, in the editor's units, from the refusal's code: the refusal's own message is the agents'); two windows that already wrap their corner get *Unwrap the corner* there instead. Two windows on walls that meet at a corner, each within `CORNER_REACH_M` (0.30 m) of it, become one corner window: each slides to the corner keeping its width, the glass is fused, and both take the first selected window's height, sill and type. Two windows side by side on one wall, at most `MERGE_GAP_M` (0.30 m) apart with nothing between (or overlapping), become one window spanning both, from the lower sill to the higher head. *Wrap the corner* uses the same operation, so a window already waiting at the other wall's corner end is adopted rather than doubled. Placing or dragging a window never snaps it to a corner: corners are joined from the panel (*Wrap the corner*), with *Merge windows*, or by the agent.
- **R** turns what an outline builds by a quarter, for a kind whose outline `turns` (`useDrawingOutline`, `lib/drawing-outline.ts`): a drawn or room-picked gable runs its ridge along the footprint's long side unless the chip says *Short side*. The ghost, the plan symbol and the commit are one plan, and each arming starts on *Long side*.
- **Typed entry** (`store/use-placement-typing.ts`): one convention for the bespoke tools that take typed coordinates (the drawing families differ, below) — a digit or `.` opens a session, Tab or comma switches field, Enter commits, the first cancel (Escape, ⌘Z mid-draft or a toolbar cancel) clears what was typed and is consumed, and the next cancels the draft. `routePlacementTypingKey` is that convention; a tool decides only when a session may open and what its two fields mean. A wall draft types its length and angle (`resolveTypedWallEnd`; Tab with no session opens the angle), a cabinet its distance along the wall and offset from it. The drawing families type only a segment's length: Enter accepts the typed length and adds that point (Enter with nothing typed finishes), Tab cycles the angle ray rather than switching field, and a cancel clears the typing and the pending draft together. A typed wall angle is an absolute heading in the building's plan frame, measured the way the 15° angle snap builds its rays: `atan2(dz, dx)` from +X towards +Z, in [0°, 360°), so on an unrotated plan 0° points right and 90° points down. The angle field's placeholder is the draft's live heading in that same convention (`formatWallDraftHeading`), so typing over it starts from what is on screen; the draft's own angle labels stay relative (to the nearest axis or the connected wall). The HUD (`PlacementCoordinateInput`) only displays the store, in 3D through `LocalizedHtml` and in the plan through `FloorplanPlacementTypingHud`, so split view shows it in both panes. While typing, the plan forwards its snapped pointer on `grid:move`, never the typed end, and each side re-projects that pointer onto what was typed. In 2D-only view the plan takes these keys in a window capture listener (`installFloorplanWallTypingKeys`), so they never reach the global shortcuts.
- **O / L** cycle the door's and window's Type and Style while placing (`placement.choices` with `key: 'O' | 'L'`, shown as HUD chips): the choices of the panel's Type and Style rows, written from the same core fields (`doorTypeFields`, `DOOR_TYPE_SIZES` and `doorStyleLook` for a door; `windowTypeFields` and the window style presets for a window), so a door placed by hand matches one changed in the panel. A window placed as Bay or Bow has no sill; every other type has one. A window style shapes a Fixed window's panes, which only a Fixed window draws, so the panel's Style row and the tool's L chip show for a Fixed window only (cycling O away from Fixed hides L), and `add_window` refuses a style on another type (`style_needs_fixed_window`). The Style row and the L chip offer one entry per look (`WINDOW_STYLE_CHOICES`); `picture`, which draws what `single` draws, stays an accepted alias for agents.

Tells that you've broken parity: a sound/guide/snap that fires in 3D but is silent in 2D (or vice-versa), or, for a kind that still owns a 3D tool and a plan tool, a fix landed in one file but not its sibling.

**Navigation is part of parity.** Movement learned in one view works in the other (WASD, Space + drag, middle drag, wheel, orbit), and split view keeps both in sync through the navigation pose store (`navigationSyncPoseStore`, `@pascal-app/viewer/ui`). In 2D-only view the 3D canvas is paused (`renderPaused`), so nothing driven from its frame loop reaches the plan: the plan owns WASD and the orbit buttons there itself (`components/editor/floorplan-panel.tsx`, sharing `lib/keyboard-pan.ts` with `custom-camera-controls.tsx` — physical keys, same guards and speed) and publishes the pose to 3D when the move ends, while the camera stands down. A navigation input that only exists on the camera side is a 2D regression waiting to happen. A SpaceMouse reaches both the same way: `useSpaceMouseNavigation` opens one session with the 3Dconnexion driver (`lib/spacemouse-session.ts`) for whichever view navigates, and that view reads and moves itself; the plan pans and zooms but does not turn.

**Drafting has one owner per view.** In split and 3D view a kind's 3D tool drafts and commits, fed in split view by the grid events the plan forwards. In 2D-only view the 3D tool never mounts if 3D was never shown (the hidden canvas has no size, so nothing under it renders) and keeps hearing the plan's events if it was, so the kind's plan tool (`extensions['pascal:editor/floorplan'].tool`, mounted by `FloorplanRegisteredToolLayer`) commits there instead. Three rules keep the two from fighting: the 3D tool returns early from every input handler while `visibleScene(...) === '2d'`, or each click makes the node twice; whoever loses the input drops its half-drawn draft when the view changes (the 3D tool on entering 2D-only, the plan tool as it takes over), or the next draft closes against corners nothing shows; and the tool that owns the input writes the shared draft (`useFloorplanDraftPreview`) from the point it commits, so the plan only draws it. Anything that drives a tool's HUD, such as a hint's `visible`, reads state both tools share (the armed `toolDefaults`), not a flag one of them sets on mount. Reference: the roof (`nodes/src/roof/tool.tsx` and `floorplan-tool.tsx`). These rules apply to kinds that keep a 3D tool and a plan tool; the drawing families have a single controller (`DrawingFamilyTool`) fed by both views, so there is one draft and nothing to hand over.

**Group selection acts on the selection.** Group move / rotate / duplicate transform the selected participants only; connected walls outside the selection stretch at their shared ends (`LinkedNeighbor`). Their footprint comes from plan data, never from meshes: `groupPlanBounds` (`components/editor/group-transform-shared.ts`) reads wall outlines, polygon rings and fence runs in the level frame, and measures meshes only for placed objects (fresh bounds, `userData.placeholder` skipped, anchor as fallback). A world-space mesh box mapped into the level frame lands beside the meshes under a rotated building, and in 2D-only view meshes may be unbuilt. The 2D dashed box, the 3D rotate gizmo and keyboard R/T all pivot on that box's centre.

**Moving several walls pushes each one.** When every participant of a group move is a wall (doors and windows ride their wall and don't count), the move, dragged in either view or picked up, moves each wall as its own push arrow would rather than sliding the selection rigidly (`planWallGroupPush` in `lib/room-handle-drag.ts`, branched in by `beginGroupWallPush`): along its normal by the drag projected on it, so it stays parallel, its neighbours following through the junction planner. An end on another moved wall that is not in line with it (a corner or a T between them) moves by the whole drag, the one point on both moved lines, so they stay joined. The preview rides the push's overrides and ghosts; the dashed boxes hide and each wall's room widths show as its push shows them (`useRoomHandleDrag` kind `wall-group-push`); release commits one undo step. Grid snapping steps the drag; there is no box to align and R/T do nothing. A selection that mixes walls with anything else, and a pasted or duplicated carry, keeps the rigid slide.

**A room's slab and ceiling deselect together in the plan.** The floor plan draws the ceiling as an unfilled outline under the walls (`fill="none"` is click-through, see below), so a marquee can select it but a click can't reach it. Removing either surface from the selection removes its same-outline counterpart: slab and ceiling declare `extensions['pascal:editor/floorplan'].selectionCounterparts` (`packages/nodes/src/shared/surface-counterparts.ts`) and `applyEntrySelection` asks the registry, so the plan never names a kind. Adding stays single, and 3D keeps single toggles because each surface is clickable there.

Plan-view surface movement retains only the original host while the footprint centre
is supported. Exiting commits a level-frame floor pose with support re-elected and
attachment links removed atomically. Plan view never acquires a new host or cycles
surfaces; fresh placement stays on the floor. Generated designs enable body drag
through `extensions['pascal:editor/floorplan'].directDrag`, which does not enable
plain body drag in 3D.

## Move coexistence: 2D `FloorplanRegistryMoveOverlay` + legacy 3D mover

Family kinds have one controller fed by both views, so this section does not apply to them. A kind that keeps its own mover can still run its move through two paths at once: the registry-driven 2D `FloorplanRegistryMoveOverlay` (`def.floorplanMoveTarget`) and its 3D mover (`def.affordanceTools.move` or `MoveRegistryNodeTool`). Both react to `setMovingNode(node)`, both mount, both want to commit. These pitfalls surfaced and have stable fixes; replicate the patterns for any kind that still coexists.

### Pitfall: the 2D cleanup clobbering the 3D commit

`FloorplanRegistryMoveOverlay` registers the moving node as a carried history draft at mount and snapshots it; it pauses history only around its own writes (see "History during a gesture" below). If the user actually commits in 3D, the 3D path writes new state and clears `movingNode`. The 2D overlay then unmounts — and its cleanup `useEffect` would revert, overwriting the just-committed 3D state with the original.

Fix in `floorplan-registry-move-overlay.tsx`: gate the cleanup revert on a `hasMovedSinceStart` flag that is only set inside `onMove` **after** the `target.closest('[data-floorplan-scene]')` guard. If no 2D apply ever ran, the divergence in scene state must be an external committer's — skip the revert, just end the drafts. Symptom when missing: items snap back to their pre-drag position / rotation on 3D commit.

### Pitfall: `useDraftNode.destroy()` clobbering the 2D commit

Mirror problem in the other direction. A 3D mover whose cleanup calls `draftNode.destroy()` (the exported `useDraftNode`, `components/tools/item/use-draft-node.ts`) writes the original position back to the scene for adopted moves. If the 2D path committed first, the destroy reverts it.

Fix in `use-draft-node.ts`: in move-mode `destroy()`, compare the live scene position to the `adopt()`-time snapshot. If they diverge, an external committer has already written the new value — skip the restore (and the mesh reset). Cancellation paths (Escape) still revert, because they revert before unmount so live == snapshot at destroy time.

### Pitfall: pointermove fires globally; treat 3D-canvas events as out of scope

`FloorplanRegistryMoveOverlay` listens to `window` pointermove. When the user drags in 3D the listener still fires — without a target check it converts 3D-canvas client coords through the floor-plan SVG's CTM, producing garbage plan coordinates that fight the 3D mover's mesh updates.

Always gate `onMove` (and `onPointerUp`) with `target.closest('[data-floorplan-scene]')` so the 2D path only acts when the pointer is actually over the floor plan scene.

## `useLiveTransforms` contract is per-kind, not generic

The store name suggests a uniform contract; the writes in practice are not. Document the frame on the writer side; consumers must either know the kind or be narrowed.

| Writer | `position` frame | `rotation` frame |
|---|---|---|
| `slab` / `ceiling` / `fence` / polygon-based movers | position **delta** (`[Δx, 0, Δz]`) | unused / 0 |
| `roof` / single-position kinds on a bespoke or registry mover | world plan | world Y |
| a handle's rigid preview (`hostLocal`) | the node's own frame | node-local |

The placement families never write `useLiveTransforms`: family previews are published on the document's transient channel by `runGesture`. Anything that subscribes to `useLiveTransforms` to inform 2D rendering needs to handle the frames above explicitly. The `FloorplanRegistryLayer` override applies a host-local transform in place, treats floor-placed and building/site-scoped positioned kinds as world-plan, translates drawn (`draw-area` / `draw-along-path`) kinds by `live.position`, and still treats `slab` / `ceiling` / `zone` polygons as a **delta**. The preferred long-term fix is to standardise the frame at the writer so the consumer stops branching.

## Data-driven live drag: `useLiveNodeOverrides`, never per-tick `useScene`

`useLiveTransforms` (above) carries a rigid position/rotation offset — right when the renderer can preview the move by transforming the node's group. It's **wrong** when the geometry is *recomputed from data fields* (a wall re-miters from its `start`/`end`, an opening re-cuts its host wall, an endpoint drag reshapes the segment and cascades to linked walls): the shape itself changes, so there's no rigid offset to apply. Those preview via **`useLiveNodeOverrides`** (`@pascal-app/core`) — the tool publishes the changed fields per tick (`set(id, patch)` / `setMany(...)`) and the geometry systems merge them (`getEffectiveWall` in 3D, the floor-plan sibling-override merge in 2D, `getEffectiveNode` in panels). The scene store stays untouched during the drag; on commit the tool clears overrides and writes it **once** through a pause session's `commitStep`, so the gesture is a single undo step. Esc/unmount just clears overrides — cancel is free.

**Writing `useScene.updateNodes`/`updateNode` per `grid:move` tick is a blocker:** it replaces the `nodes` map ref, so every `useScene(s => s.nodes)` subscriber app-wide (panels, HUD, tooltips, floor plan, catalog) re-renders each frame → FPS collapse. (`markDirty` per tick is fine for a bounded gesture — it never calls `set()` and the marks drain every frame; an animation loop that marks dirty for as long as it runs is not, see `node-definitions.md` § "`geometry` + `system`".) Reference: `packages/nodes/src/wall/{move-tool,move-endpoint-tool}.tsx`.

**Room detection is a commit-time job, not a per-tick one.** A wall gesture that reshapes rooms previews the automatic slabs/ceilings it bounds with `createWallBoundSurfaceFollower` (boundary membership read once at arm time: each vertex follows the walls carrying its two edges, or its place on a curved wall's arc). On drop it writes the walls, including any support-slab change, in one `applyNodeChanges`; the live space-detection sync reconciles sides, zones, slabs and ceilings inside that write, once and incrementally, and its writes join the step. Reference: the wall's move handle (`nodes/src/wall/move.ts`), which previews through `createLevelStructurePreview`.

**History during a gesture (R2).** A move or placement never pauses history for the whole gesture. The nodes it carries are history drafts (`beginSceneHistoryDraft`): a created draft stays out of every snapshot, and each field of an adopted node that the gesture itself wrote (`runSceneHistoryDraftWrite`, which also pauses around that one write) is recorded as it was before, for as long as it still holds the gesture's value. Anything others write meanwhile (a collaborator, an agent, a wall edit), including over a field the gesture wrote, records as its own step at once and space detection reconciles it; an undo of such a step mid-gesture puts back only the gesture's own fields. Cancel reverts only those fields (`sceneHistoryDraftRevertUpdates`), never a parent that no longer exists. The drop ends the drafts and writes once through `beginSceneHistoryPauseSession(useScene, { gesture: movingNodeId })` → `commitStep` in a `finally`-guarded session, so whichever view drops (3D tool or 2D overlay, which share the gesture key and the draft) records exactly one step. References: `runGesture`, `FloorplanRegistryMoveOverlay`, `DrawingFamilyMoveTool`.

## Floorplan registry: per-node subscriptions, stable props

`FloorplanRegistryLayer` draws one `FloorplanRegistryEntry` per node. The perf invariant — a live drag must re-render only the changed node(s), not all ~150 entries — rests on three things, and breaking any of them is a re-render-flood regression that still type-checks and passes tests (see `floorplan-registry-layer.tsx`):

- Each entry subscribes to **its own slice** — `useLiveTransforms(s => s.transforms.get(id))` / `useLiveNodeOverrides(s => s.overrides.get(id))`, never the whole Map. This works because the live stores write a fresh value only for the changed node (the Map is cloned but unchanged value refs are reused), so an unchanged node's selector stays identity-stable and Zustand skips it. The parent subscribes only to the stable id list.
- `FloorplanRegistryEntry` and `InteractiveGeometry` are `memo`'d, so the parent must pass **referentially stable props** (hoisted styles, `useCallback` handlers, memoized descriptors) — a fresh inline object/handler per entry defeats the memo.
- Sibling-dependent geometry (wall miters, opening cuts) invalidates via a **per-node sibling epoch** bumped from a store `subscribe` (`computeAffectedSiblingIds`), not a whole-layer re-render.

## Wall-attached node rotations must be wall-local

`door` / `window` / wall-attached `item` are children of the wall mesh in 3D. The wall's `mesh.rotation.y = -atan2(dy, dx)`. The child node's `rotation.y` therefore lives in the wall's local frame and composes with the wall's rotation at render time.

For a surface-bound child the binding owns this: the wall face (`a` / `b`) decides the side and the resolver writes the pose. For code that still writes the rotation itself, the 3D source of truth is `calculateItemRotation(normal)` in `packages/editor/src/components/tools/item/placement-math.ts`, which returns 0 (front face) or π (back face). Any 2D move helper that writes `node.rotation[1]` for wall-attached nodes must produce the same wall-local value. Writing a world-space rotation gets you orientation bugs that vary with wall direction — typically 90° on horizontal walls and 180° on vertical walls (which sometimes "looks OK" by symmetry, which is worse — silent corruption).

See `nodes/src/shared/wall-attach-target.ts`'s `WallHit.itemRotation`. Side determination there is calibrated to the same convention: in wall-local space the wall extends along +X, the front-face normal is +Z, and `perpRaw >= 0` is the front side.

## Move / placement: disable raycast on the moved mesh

A 3D move tool that follows the cursor by writing `mesh.position.set(x, 0, z)` runs into a feedback loop: as the mesh tracks the cursor it sits between the camera and the grid plane, so R3F's raycaster hits the moved mesh first → only `${kind}:move` fires → `grid:move` stops firing → the cursor snapshot (used as the commit position) freezes at its initial value. The user clicks at a new spot and the node commits at the starting one.

Fix in `MoveRegistryNodeTool` (and the same in `PlacementFamilyTool`): at drag-start, traverse the moved mesh and overwrite `child.raycast = () => {}` on every descendant; restore the originals in the effect's cleanup. The ray now passes through the moved mesh, hits the grid plane, and `grid:move` keeps firing.

`MoveRegistryNodeTool` uses the shared surface resolver for kinds whose `floorPlaced`
capability applies. Neither `hostable` nor `hostable.parents` gates the session. It
subscribes to registered physical host kinds and lets their surface providers accept
or reject the child; the protocol's non-physical denylist excludes containers and guides.
Kinds with `def.placement` never reach it: they move through their family. The shared surface resolver owns shelf row election and fit. Shelf
entry checks the upward normal; subsequent moves can switch rows over side faces.
Every shelf placement checks the board region, including movement and rotation; see
[Surface fit policy](#surface-fit-policy). Offset procedural bounds
keep the footprint centered under a new cursor hit and put its bottom on the board.

While hosted, grid dispatch waits until both DOM listeners have run and matches the
native pointer event to the host hit. Unhosted registry floor moves apply immediately;
a subsequent host hit in the same dispatch replaces the floor preview. Item-surface leaves
detach immediately. Existing hosted moves preserve their
grab offset until switching hosts or detaching; R/T rotates around the stored local
position. Attachment clears the child's slab support; detachment uses the existing
floor support election. Procedural queries compose shelf and nested cabinet transforms and apply slab
lift only at the level-parented ancestor.

The paragraph above and this one describe `RegistryMoveTool`, the mover for movable kinds
without a `goesOn`. `MoveRegistryNodeTool` hands placed kinds (items and procedural items
among them) to
`SurfacePlacementFamilyTool`, which previews on the transient channel and commits a
`SurfaceBinding`. In `RegistryMoveTool`, parent transitions and hosted poses preview in
`useScene` with history paused so React can reparent the renderer. Hosted previews use
that stored local pose (no world-plan live transform); the footprint box is converted to
the level frame. Commit restores the drag-start parent and pose before one tracked write.
Cleanup restores both fresh and existing nodes without history, resets pointer/grab state,
and leaves fresh drafts alive; explicit cancel deletes fresh drafts. Plan view does not
acquire a new host or cycle surfaces: the family refuses a host change there
(`placementMessages.otherSurface`, "Switch to 3D to move this onto another surface").

Shelf `relations.hosts` includes catalog and procedural children. Registry moves,
3D handle previews/cleanup, and shelf 2D move/resize/rotate previews cascade dirty
marks on each tick so children are re-marked after a renderer drains the set.
Shelf `geometryKey` excludes children, keeping the boards stable during attachment.
Cabinet geometry and neighbor keys include only structural cabinet/module child IDs.
`geometryChildTypes` also filters the viewer's live child override key: shelves declare
none, cabinets/modules declare only their structural child kinds.

The placement steps and the registry mover both route cabinet events through `resolveSurfacePlacement`. Counters retain
free XZ movement with grid snapping; they do not elect module or span centers. The
provider chooses the real span or bar height from the hit, while the optional `origin`
keeps a grabbed or off-origin child's pose separate from the contact that elected it.
Full rotated footprints are checked after snapping against the span and its holes.
A standalone cabinet module hosts catalog items only on its finished countertop,
not on internal shelves. Modules in a cabinet run still leave countertop hits to
that run.
Counter stickiness intersects the published surface regions, never the run's bounding
volume, so real gaps and sink openings remain exits. The hit run owns the child,
including a nested corner leg. Run inspector edits and registered resize handles stage
their structural changes, carry child Y by the old/new stable surface height, and reject
an edit that removes or invalidates an occupied surface. These are editing-path rules;
arbitrary raw scene writes do not invoke this reconciliation.


The same applies to placement previews — see `nodes/src/shelf/preview.tsx` for the `(obj as { raycast: () => void }).raycast = () => {}` pattern. A preview that captures rays starves the placement tool's own `grid:move` snapshot.

## Move / placement: commit handlers listen to `grid:click` and `node:click`

R3F's pointer raycaster dispatches the click event to whichever mesh is closest, even when the user thinks they're clicking the ground. A tool that only listens to `grid:click` misses commits whenever the click ray lands on a wall face, a shelf side, an item, or the still-being-placed cursor mesh itself. Symptom: clicks visibly hit "near" the cursor but the tool does nothing.

The fix is the pattern used by `PlacementFamilyTool` and `MoveRegistryNodeTool`: keep the latest `grid:move` snapshot in a ref, then register one shared commit handler against `grid:click` **and** the generic `node:click` event, which every node kind's click also emits:

```ts
emitter.on('grid:click', commitAtCursor)
emitter.on('node:click', commitAtCursor)
```

The commit reads `lastCursorRef.current` (set by `grid:move`), not the click event's position — clicks on vertical surfaces carry the hit point on that surface, which can be metres away from the cursor the user was visually targeting.

## Move tools must preserve the node's actual rotation in `useLiveTransforms`

A tool that writes `useLiveTransforms.set(id, { position: [x, 0, z], rotation: 0 })` during drag wipes the node's true Y-rotation for the duration of the drag. `ParametricNodeRenderer` reads `liveTransform.rotation` and applies `<group rotation={[0, liveTransform.rotation, 0]}>`, so the moved node visually un-rotates to 0 the moment the tool mounts, then snaps back to its real rotation on commit when the live transform clears. Users perceive that snap as "the node went to a weird position."

Capture the original `node.rotation[1]` at mount time and forward it on every `set`:

```ts
const originalRotationY = useMemo(() => {
  const r = (node as { rotation?: unknown }).rotation
  return typeof r === 'number' ? r : Array.isArray(r) ? (r[1] ?? 0) : 0
}, [node])

// in onMove:
useLiveTransforms.getState().set(node.id, {
  position: [x, 0, z],
  rotation: originalRotationY,
})
```

If the tool *also* rotates the node during the drag, it should drive `rotation` from the current tool state — not from 0, not from the stale node value.

## Wall lifecycle: draw, split, merge

Walls are drawn as a rectangle, a chain that closes into a room, or one wall per two clicks — the Build panel's Rooms tiles (Rectangle / Polygon / Walls). New walls are plain: no assembly or finish is given at draw time, room detection sides each wall exterior or interior, and a wall's type is set afterwards in its panel's Assembly section, whose Preset lists the cited presets and the project's own wall types (`SiteNode.wallTypes`), made, edited and duplicated beside it (`WallTypeMenu`, `lib/wall-type.ts`). A host-placed preset with its own thickness or assembly, and a foundation wall, keep their own. While Walls is armed the Rooms caption gives way to its kinds (`WALL_KINDS`, `selectWallKind`, session-only and dropped when the wall tool is left or reshaped): Standard draws plain walls, Invisible draws room separators (`createInvisibleWallOnCurrentLevel`), Railing draws railing walls (`railingWallDefaults`). A Walls segment snaps as the first point does, locked to 15° rays from its start, and the tool stops once it is placed; a Polygon side, and a run pulled from a wall end (`lib/wall-pull.ts`), hold square to the wall before (`lib/wall-run-snap.ts`) and chain on from its end (`wallDraftIsRun`). The choice is picked before drawing, never toggled mid-draw: it is stored as the wall's continuation mode (`rectangle` / `room` / `single`, persisted with the editor preferences, `CONTINUATION_PROFILES.wall.chosenInPanel`), read through `useWallDrawVariant` (`packages/editor/src/lib/wall-draw-variant.ts`), and the HUD header names it (`lib/hud-title.ts`); C and the continuation chip skip it. `B` arms the wall tool on the shape picked last (Rectangle until one is) and opens the Build panel (`P` opens Paint; `lib/sidebar-panel.ts` picks the first panel the host has). A Polygon room is draft state until it completes (`lib/wall-polygon-draft.ts`): its corners live in `useFloorplanDraftPreview.wallPolygonDraftPoints`, drawn as ghost sides by the 3D tool and the plan's draft layer and used as snap targets, and no wall is written. Closing on the first corner, sealing or teeing into existing walls, or a double-click plans every side against a scratch copy of the scene (`planWallInsertion`, as the chain used to) and writes them in one `applyNodeChanges` batch — one undo step, one scene commit, room detection derives the floor and ceiling from it. Esc, a tool / shape / level change or ⌘Z just drops the draft: the scene, history, autosave and collaboration never saw it. The 3D tool owns the draft; the plan owns it only in 2D-only view. Walls and Rectangle keep their per-command history. The cursor bubble (3D `CursorSphere`, 2D cursor indicator) shows the variant's tile icon. In 2D the rectangle tool only claims clicks and publishes its first corner to `useFloorplanDraftPreview`; the panel's linear draft layer draws the four mitered walls with the line draft's plates and guides, so cursor, snapping and alignment are the line wall's own (`packages/nodes/src/wall/floorplan-tool.tsx`).

Split is a HUD-driven loop cut that lives entirely in `packages/nodes/src/wall/`: `split-session.ts` opens the wall's own `reshaping` scope (`reshape: 'split'`, `driver: 'tool'`, which resolves to the `polygon` snap context — see `interaction-scope.md`) and owns every transition of the `split-store.ts` draft; scrolling sets 1–32 cuts, a single cut follows the pointer with the snapping modes, several divide the wall evenly, and a click commits them as one undo step through `planWallDivisions` (core). The editor mounts it through kind-agnostic seams only: `def.affordanceTools.split` (3D markers, `split-tool.tsx`), `extensions['pascal:editor/floorplan'].reshapeLayers.split` (the plan layer, `split-floorplan-layer.tsx`, mounted by `FloorplanRegisteredToolLayer` while the scope runs), `def.affordanceHints.split` (the HUD's cut-count chip and hints, rendered by `HelperManager` like `toolHints`), and `actionMenu.actions` (`actions.tsx`, the Split and Merge buttons `NodeActionMenu` renders for whichever kinds are selected). Any reshape name without a dedicated arm in `ToolManager` resolves the same way, so the next kind-owned reshape needs no editor change. Merge is the inverse (core `planWallMerge`): selected walls that continue each other join into the wall with the most attachments, openings keep their world position, rooms keep one boundary reference; refusals name the difference in the button's tooltip. The join rule (`systems/wall/wall-merge.ts`) is shared with the delete heal.

Modes and parameters of these tools live on keys, the wheel and the HUD (`ToolHint.chip`), not in sidebar option rows or floating panels — except what a tool draws, which is chosen in the Build panel before drawing (the wall's Rooms variants).

## SVG `fill="none"` is click-through

When emitting a `FloorplanGeometry` polygon that should remain interactive but visually invisible (e.g. an item with a thumbnail image carrying the visual weight), use `fill="transparent"`, not `fill="none"`. The default `pointer-events: visiblePainted` only hit-tests the interior when there's a paint server — `none` is not paint, `transparent` is. Without this the floor-plan layer's wrapping `<g>` never sees the `onPointerDown` and clicks don't select the node.

## Procedural ceiling placement

Procedural recipes declare `mounting: { attachTo: 'ceiling', reference }` with a named, non-repeated +Y top surface. The procedural item's `goesOn` reads the recipe's mounting: a ceiling-mounted recipe asks for a surface facing down and a wall one for a side. Its `plan` refuses what core's `validateProceduralRelations` refuses, so the shared steps handle previews, snapping, refusals, fresh subtree commits and single-step undo. Off a ceiling the ghost is red with "Point at a ceiling to place this." and cannot commit. The parent is the ceiling, stored Y is zero at the reference, and only yaw rotates (R/T); the rendered pose subtracts the rotated reference so the design hangs flush below the ceiling underside. A wall-mounted recipe's R flips it to the wall's other face (`keyboardActions.r`, `verb: 'flip'`). Glyphs resolve the ceiling frame, while parameter arrows portal through the ceiling frame and floor elevation never applies.


## Placement notices

A kind can tell the person why the node in hand doesn't fit where it stands. It declares `placementNotice(node, { nodes, live })` on its `NodeDefinition`: a pure function that returns `{ line, detail? }` or null, with `live` the in-flight drag pose, which the kind merges in its own frame.
- The editor reads it through one generic hook, `usePlacementNotice(nodeId)`. HelperManager shows `line` in the HUD's `!` row for the moving node or the active tool's transient draft. A panel shows `line` and `detail` for the selected node.
- The framework names no kind. HelperManager scans for a transient draft only while the active tool's kind declares a notice, and the hook subscribes to the scene only while it has a node.
- The notice itself is a warning, never a block. A kind may also refuse the drop: the item's `placement.validate` returns a reason when the same check fails, so while placing or moving an item the ghost turns red with that reason and only Alt places it. Once placed, the panel keeps showing the notice.

The item kind uses it for floor fit (`nodes/src/item/placement-notice.ts`): a floor item standing in a door's clearance ("Blocks the door to Bath"), or one its room cannot hold in any turn ("Too large for Bath", with both sizes in the panel).
- The check is core's `floorItemFit` (`@pascal-app/core/building`), the same one `place_items` refuses with (`blocks_door`, naming the door and a spot that clears every door; `too_large_for_room`). The person-facing wording lives in the kind.
- Only items standing on a level are checked: not an item on a table, a shelf or a wall. Items overlapping each other (a chair under its table) are not a misfit.

## Surface fit policy

`resolveSurfacePlacement` owns fit for the placement steps and the registry mover. The placement steps add one rule: what is both longer and wider than the top is refused there (`largerThanTop`), unless it stands on it already. Strictness follows what the
provider knows about the surface:

- **Declared:** a stable, non-null surface ID requires a `region`. The child's
  rotated hull must fit inside that region after snapping, excluding holes. The
  hull projects all eight corners when full XYZ rotation or offset bounds are
  supplied. Rectangle containment allows 1e-6 m per edge, so a centred, unrotated
  object exactly matching a board fits despite floating-point noise.
- **Hit-derived:** `id: null` has no region. An upward hit identifies support but
  cannot describe an armrest or cushion's outline. The best-effort test compares
  the rotated child's XZ spans to the host's available bounds, with a 1e-6 m
  tolerance. It does not constrain the hit position to a fictitious flat top.
  Hosts without measurable bounds remain permissive.

`HostSurface` is a union: a non-null ID requires `region`, while a null ID has none.
`SurfaceProvider.surfaces()` returns only `DeclaredHostSurface[]`. Untyped plugins
that resolve a declared surface without a region throw an explicit contract error;
they never silently enter the hit-derived fit path. The low-level
`checkFootprint: false` option is for unchecked pose proposals, not valid drops:
it still enforces declaration integrity and acceptance. The family and the registry mover check
fit on entry and movement and revalidate rotations before commit.

Provider audit:

| Provider | Published extent |
|---|---|
| Shelf rows | Centred board rectangles. Depth is `D - 0.002 m`. Wall shelves use width `W`; bookshelves with sides and cubbies use `W - 2 × thickness`; open racks and bookshelves without sides use `W - 0.002 m`. A bookshelf's optional bottom board without sides uses `W`, matching its mesh. The mesh and adapter share the board-dimension helper. |
| Cabinet countertops and bars | Each real countertop span and bar slab's rectangle, with its actual centre and half-extents. Counter holes cover sink bowls, faucets and hob footprints. Tall/wall/disabled spans publish nothing. |
| Procedural named surfaces | Evaluated recipe width/depth divided by two, in each surface's own frame. |
| Catalog item hit provider | No declared extent: authored `asset.surface.height` supplies only Y, not a usable XZ boundary. Retains ray-selected freeform placement and the rotated best-effort host-bounds check. |
| Generic hit-derived provider | No declared extent: the upward mesh hit supplies support, optionally bounded by `dragBounds` or `floorPlaced.footprint`. Legacy top-height/side metadata alone is not a region declaration. |

Row election, first-row ties, shelf-volume stickiness and the existing grid snap
functions remain unchanged. In 2D, current-host retention uses this same resolver
and board region; its previous extra whole-shelf rectangle check is gone. Plan view
does not acquire a new host or cycle surfaces. In `RegistryMoveTool` a 2D exit
chooses the level rather than refusing a host drop, so it does not publish a
surface-refusal label.

A refusal in 3D sets the existing footprint preview red and places a short status
label beside it. `onReject` reaches the registry mover (the family reports its own refusal `reason`, see "Family behaviour every kind gets"); the matching floor event cannot
erase the reason or commit the refused drop to the floor. A new floor move or a
valid surface clears it, as do cleanup/cancel. In `RegistryMoveTool`, Alt can bypass
collision checks but not a surface refusal; placed kinds skip the
surface-region and size checks under Alt, though a missing
required host still refuses. Rotation retries the attempted host when needed.

| Rejection | Preview wording |
|---|---|
| Footprint outside declared region or exceeding hit-derived host bounds | Doesn't fit this surface |
| Hit inside a hole, or contained footprint overlapping a hole | Over a sink or hob cutout |
| Host ineligible or child rejected by its acceptance predicate | This host doesn't accept this kind of object |
| No supporting surface or invalid hit | No supporting surface here |

The frozen fit table pins both acceptance and refusal for each adapter, with exact
per-verdict counts. Shelf acceptance sweeps every fixture board through interior,
near-edge, centred equality and rotated placements, including grid-on cases. Captured
expected poses stay static during tests; changing fit policy requires reviewing the
verdict changes and retaining coverage of both outcomes.


Registry placement notices also read the editor's transient `usePlacementPreview`
node, parent and context nodes. This supports tools whose ghosts never enter the
committed scene. The helper merges that preview only for the notice query; moving
nodes still use their kind's live-transform frame, and selected inspectors call
`usePlacementNotice(id)` without adopting a tool's preview.


## Duct and pipe build settings

Duct and DWV run definitions contribute `toolOptions` for system, profile/size,
material, routing and crossing intent. `ToolOption.input` lets a host render an
exact numeric field with the schema's limits instead of a fixed choice list.
The settings share `useEditor.toolDefaults` with keyboard shortcuts and survive
switching tools within the session. Continuation context is consumed separately;
returning to a tool must not resume an old endpoint.

Follow surface keeps the existing floor/wall/ceiling behavior. Horizontal starts
at a level-local centreline elevation; the pipe fall setting still applies.
Vertical keeps X/Z fixed and uses an exact target elevation, available in either
view. Alt retains the existing temporary vertical-drag behavior. Sidebar changes
refresh the draft without requiring another pointer move.

Connect retains automatic branch/cross fittings. Cross without joining disables
body snapping and automatic interior crosses while leaving endpoint connections
available. It creates no clearance or obstacle detour. Preview and commit consume
the same choice. Connection feedback includes text as well as color, with screen
coordinates for snapped-port labels in the plan view.

Duct routing adds supply-trunk, round-branch, flex and return-trunk starting
profiles. These are editable dimensional presets, not airflow sizing calculations.
Equipment and terminal inspectors can start a run from an unoccupied air collar,
carrying its section and system. Transition feedback includes both sections and
the planned fitting length.

Duct profile edits use the `duct_edit` operation in both the inspector and agent
hosts. Segment scope inserts transitions against fixed neighbours; branch scope
follows same-profile ducts through elbows, couplings, dampers and caps, stopping
at junctions, size changes and equipment. Changed fitting collars retarget the
joined run endpoints. Insufficient space refuses the entire edit. Face alignment
supports free straight runs; connected routes require center alignment because
current fittings do not represent eccentric transitions. There is no separate
node-lock contract for this operation.

The same operation adds a measured vertical obstacle offset to a straight
horizontal run: four elbows and intervening ducts preserve both original
endpoints. The inspector previews a side elevation before applying. This is a
manual routing aid, not collision detection or an automatic obstacle solver.
Rolled non-round runs are refused because the offset cannot express the required
twist. Both operations apply one scene change batch and invalidate stale offset
rewind metadata. The inspector is shared by 2D and 3D.

Pipe grade remains derived from path elevations; existing scenes need no new
fields. Drawing offers grade percentage and downhill direction, and reports
start/end centerline elevations above the level. Continuing at either end
inherits the source leg’s signed grade. Snapped connections that conflict with
the requested grade are refused, including fitting collar adjustments.

`pipe_grade` provides the inspector and agent operation for applying grade with
a fixed start/end elevation, translating elevation without changing grades,
and editing a path point while preserving each leg’s grade. Vertical legs keep
their rise; a stack cannot become a diagonal by dragging one endpoint. Flow
arrows describe downhill geometry, not hydraulic simulation; level runs have no
gravity-flow direction. Plan selection shows downhill chevrons and grade labels.

Plan point drags use live overrides and commit once. The 3D endpoint tools apply
the same grade constraint before their existing fitting planners. Connected
collars that cannot turn cleanly, or neighbours whose grade would change, refuse
the edit. Alt detaches a path-point edit while retaining the edited run’s grade.
Explicit grade edits may change the selected run’s grade; connected runs retain
theirs. Profile resizing is unchanged because diameter does not alter the stored
centerline path.

Pipe size edits use the `pipe_resize` operation from both the inspector (plan and
3D views) and agent tools. Segment scope carries end caps; branch scope traverses
same-size, same-material pipes through elbows, couplings and cleanouts. Junctions,
reducers, size/material changes and fixture or equipment collars form boundaries.
The operation inserts reducers into the selected run at fixed boundaries, moves
run endpoints to resized fitting collars, and checks every leg's direction and
signed grade before returning one atomic batch. Ambiguous collars, incompatible
angles and insufficient straight length refuse the entire edit. “Check resize”
reports affected runs, fittings and new reducers without changing the scene.

`pipe_offset` adds a user-controlled four-bend detour to a straight, non-vertical
pipe. The inspector exposes the same operation in plan and 3D with a side-profile
schematic. `from` and `to` measure horizontal distance from the start to the first
and last bend; `offset` is the signed vertical displacement. Each connector uses
`abs(offset)` horizontal travel. The three parallel sections retain the original
signed grade; the two connectors have their own grades. Boundary positions and
collar directions remain fixed. The original node becomes the first section and
four new runs plus four elbows form the rest, committed in one undo step. The far
automatic cap transfers ownership to the new tail without moving.

Insufficient fitting space, vertical or polyline source runs, hosted children and
custom hanger overrides refuse without partial edits. Ordinary automatic hangers
regenerate on the new sections. Waste offsets report uphill connectors explicitly;
the operation does not certify continuous downhill drainage or check obstacles.

Fixed waste/vent collars use `planPipeCollarConnection` in both drawing and the
`pipe_connect` agent operation. Trap and fitting inspectors offer “Draw from
collar”; plugins can reuse the exported `PipeCollarInspector` for fixtures with
registered ports. The seed inherits size, material, elevation and direction.
The first free section follows the collar axis; subsequent turns use ordinary
pipe continuation. Occupied collars are disabled and rechecked before commit.
Diameter changes preview and create a reducer entirely outside the fixed collar;
short, incompatible or stale connections refuse without moving the source.
`pipe_connect` extends to a free endpoint; interactive drawing can also join an
existing open collar. Decorative catalog fixtures without authored waste/vent
ports are not inferred from their mesh.
