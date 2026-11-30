# Frames and poses

*Where a node stands: each kind's `frame`, and `worldPose`, which composes them into a pose in the site frame.*

Applies to: `packages/core/src/procedural-items/{node-frames,world-pose,spatial}.ts`, `NodeDefinition.frame` in `packages/core/src/registry/types.ts`, each built-in `definition.render.ts`, and the MCP's `measure` (`packages/mcp/src/tools/node-world-point.ts`).

## Conventions

- Right-handed, +Y up, metres. The site frame is three.js world space: x east, z south (as the site schema states), so plan north is −Z; the site's `northRotation` turns true north away from it. Levels stack along +Y. Y = 0 is the site datum (`SITE_DATUM_Y`), the local plane terrain heights are measured from; its absolute surveyed elevation is not stated.
- A `Frame` (`@pascal-app/core/procedural-items`) is `{ position, axes }`: the origin in its parent's coordinates and the node's own unit X, Y and Z there (the columns of its rotation). `transformPoint(f, p)`, `composeFrames(a, b)` and `direction(f, v)` work on it; a quaternion is derivable from `axes`.
- A single-number `rotation` is a yaw about +Y, as three.js `rotation-y` applies it: a positive yaw turns +X toward −Z (counter-clockwise seen from above, east toward north). Block, box vent, cabinet, cabinet module, chimney, column, cupola, dormer, duct terminal, elevator, eyebrow vent, gutter, HVAC equipment, pipe trap, ridge vent, robot, roof, roof segment, skylight, solar panel, spawn, stair, stair segment and turbine vent store one.
- A 3-tuple `rotation` is a three.js Euler in order `'XYZ'`: the matrix Rx(a) · Ry(b) · Rz(c). Building, door, duct fitting, guide, imported mesh, item, lean-to extension, pipe fitting, procedural item, scan, shelf and window store one. Other kinds store no rotation.
- A wall's yaw is derived from its chord: −atan2(end.z − start.z, end.x − start.x).

## Composition

```ts
worldPose(id, nodes): Frame | null           // @pascal-app/core
worldPoses(nodes): { pose(id), nodes }       // many poses of one unchanged record
worldPose(id) = worldPose(parent) ∘ frame(node)
```

- The parent is the node's `parentId`, or, when that is empty, the node whose `children` lists it: a scene linked only through `children` resolves. A root node's frame is already in the site frame.
- `worldPose` and `worldPoses` resolve on one view of the scene: the record given with every parent link that exists only in a `children` array written into the child's `parentId`. When no link is missing (a loaded scene), the view is the given record itself, the same object. `worldPoses` builds the view once and resolves each host's frame once for every pose asked of it, for as long as the record does not change; `worldPose` is its one-off form. Each pose it hands out is a copy. Its `nodes` is the view, for other hooks that read `parentId` (the MCP hands it to measurement features).
- A node whose frame is `null` has no pose (`worldPose` returns `null`), and its children are placed in its parent's frame.
- `nodes` is the scene to read, a store's, a detached scene's `reader().nodes` or a plain record: `worldPose` never reads a store (E-018). Enumerating it to heal `children` links and to stack levels records a query over every node on a detached reader.
- `null` for a missing node (own keys of `nodes` only); a cyclic or over-deep hosting chain (more than 33 nodes from the node to the root, whatever order a batch is asked in), or a `parentId` naming a missing node, throws.
- `nodeLevelFrame(id, nodes)` (`@pascal-app/core/procedural-items`) composes the same frames with the node's level at the origin, on the record as given, following explicit `parentId` only. A wall or a ceiling is already in its level's coordinates: the walk ends at it without reading its parent. Its `planOnly` option has core's frames take heights that need the scene (a support, a ceiling height, a floor lift) as 0.
- Since frames are shared, `nodeLevelFrame` places a stair segment on its stair's attachment chain and seats a chimney, solar panel or skylight on its roof segment, as `worldPose` does; it used to read their stored `position` (every segment at the stair's origin, the accessories at their stored height).
- Both now place walls, doors and windows where the viewer draws them. A wall's base counts its `supportOffset` once (it was added twice: walls with an offset stood that much too high or low, and so did everything they host). A door or window stands where its wall cuts it, on the floor under it, on the wall body's mid-plane and on the arc of a curved wall (it used to stand at its stored `position` in the chord frame).

## The `frame` contribution

`NodeDefinition.frame?: (node, ctx: FrameContext) => Frame | null` is the node's frame in its parent's frame. Every frame, core's and contributed alike, gets the node and `ctx.nodes` from the view the walk resolves on (above), and `ctx.parent`, the node's parent in it; so a frame and the services it calls read `parentId` and `nodes` directly, and wrapping a frame in another changes nothing. It is optional (E-014, E-017). `worldPose` takes, in order: the registered definition's `frame`; for a kind of core's node union, core's frame for that kind (so a headless host such as the MCP, with no definitions registered, gets the same answer); otherwise `storedPlacementFrame`. Every built-in definition's render facet sets `frame` to core's function for its kind (`@pascal-app/core/procedural-items`; `storedPlacementFrame` is also on the root).

`storedPlacementFrame` is the default: `position` (absent: the origin) turned by `rotation`, raised by the floor lift when the node stands directly on a level and its `floorPlaced` capability applies (or it declares none), on its parent's attachment surface when a procedural item attaches it.

## What a frame is, kind by kind

| Kinds | Frame on the parent |
| --- | --- |
| site, building | The stored placement; the site is the root, at the identity. |
| level | Its building's frame raised to its stacked base Y (`getLevelElevations`, construction displacement included). |
| wall | Origin at `start` on its support (the slab or ground under it, `supportOffset` included), +X along the chord, +Y up, as the wall system places it. |
| ceiling | Its level raised to the ceiling height less 0.01 m (the renderer's underside inset). |
| slab | Its level's frame: the polygon and `elevation` are level data. |
| zone, floor opening, beam, structural grid, separator, fence, runs (duct, pipe, liquid line, line set), measurement, construction dimension, hedge, lawn, planting, rock | The stored position and rotation if any (most store none): their polygon, outline, path, endpoints or anchors are in their parent's frame. |
| door, window | In the wall frame, where the wall cuts it (`getOpeningWallPlacement`): along the wall body's mid-plane (offset by `position[2]`), on the arc of a curved wall and turned with it, seated on the floor under it (a door into a raised room stands on that room's floor). On a roof segment's wall, the stored placement. In plan-only mode, the stored height. |
| item, shelf, cabinet, cabinet module, procedural item | The stored pose (a procedural item's mounting pose on its wall or ceiling) on the host: in the wall frame on a wall; on the roof segment's wall face for an item with `roofFace`; on the block face for an item with `blockFaceId` (origin at the face centroid, x horizontal, z the outward normal); on a procedural item's attachment surface; lifted onto the floor on a level. |
| block, column, duct terminal, HVAC equipment, robot, spawn, stair | The stored placement, lifted through `floorPlaced` on a level. A robot's stored Y is its height above the floor under it (0 stands on it; a drone parks higher and keeps it when moved); its footprint is the extent of its shipped description at its rest pose, else a 0.6 × 0.6 m box 1 m tall until its embodiment states one (see [robots](robots.md)). With no definitions registered, their lift and a cabinet's cannot be resolved (it needs their footprints); the MCP flags them. |
| stair segment | The stair's attachment chain (`computeSegmentTransforms`), not the stored `position`. |
| chimney on a roof segment | The segment frame at [x, 0, z], turned by its yaw: the stored height is ignored. |
| solar panel, skylight on a roof segment | The segment frame at [x, `getRoofSegmentSurfaceY`(x, z), z], turned by its yaw. |
| imported mesh (its vertices are in its own frame), tree, roof, roof segment, other roof accessories, lean-to extension, elevator, fittings, pipe trap, guide, scan | The stored placement. |

### No pose

| Kind | Why |
| --- | --- |
| unit | A set of member zones, often on several levels, with no placement; nothing is placed in its frame. The MCP measures it at its members' centre. |

## Known limits

- Roof-surface accessories (box vent, cupola, eyebrow vent, turbine vent, solar panel, skylight): the renderer tilts them onto the roof surface (and a solar panel about X); the frame has the yaw only. Solar panels and skylights sit on the structural surface, not the finished one (deck and shingles).
- Gutters, downspouts and ridge vents: the renderer derives their pose (eave, outlet, ridge); the frame is the stored placement.
- Doors and windows on a roof segment's wall or a dormer: the face frame is not applied.
- Wall-side items: the renderer puts them on a wall face (± half the thickness); the frame is on the centreline.
- Wall items (`asset.attachTo: 'wall'`) on a justified wall: the item system moves them onto the wall body's mid-plane (`getWallBodyCenterOffset`), as openings are; the frame keeps the stored `position[2]` on the reference line.
- Fences and railings: rendered on their slab or the ground; the frame is on the level plane.
- Guide: its renderer applies only `rotation[1]`; the frame applies the whole tuple.
- Building: its renderer applies the whole tuple, but the site plan helpers (`siteFrame`, `levelFrame` in `lib/building-footprint.ts`) use only the yaw.
- Tree: `position[1]` is taken as stored; whether the renderer seats it on the terrain is not checked.
- The MCP measures hedges, lawns and plantings at their frame origin: its centre rules do not read their 2-D `path`, `outline` or `center`.
- The plan builders of items and procedural items resolve `nodeLevelFrame` over the node's ancestors alone, and an item's plan skips a host whose stored placement is zero, so a contributed host frame that reads other nodes, or differs from a zero stored placement, is not followed there; no built-in host has such a frame.

The MCP's `measure` keeps its own reference points on top of `worldPose` (a geometry's centre in the node's frame, a level's plan centre, a container's descendants, measurement anchors) and flags as `approximate` the nodes whose rendered pose it does not model.
