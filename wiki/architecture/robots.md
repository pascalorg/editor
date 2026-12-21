# Robots

*The `robot` kind: a robot standing in the building, as a person placed and posed it.*

Applies to: `packages/core/src/schema/nodes/robot.ts`, `packages/nodes/src/robot/`.

A robot is a node kind like any other (proposed E-021): placed, saved, undone and drawn in the plan through the registry. The node stores only what a person authors; joint state over time, velocities, telemetry, battery and task belong to the runtime (proposed E-020) and are dropped when parsed.

## The node

| Field | Meaning |
| --- | --- |
| `position` | Level-local metres. Y is the height of the robot's root link above the floor under it, and moving it keeps that height: 0 for a robot whose root is at its base, the height its trunk stands at for a legged one, higher for a parked drone. |
| `rotation` | Yaw about +Y in radians ([frames](frames.md)). The robot's forward is its frame's +X. |
| `embodiment` | What the robot is: a namespaced id (`maker:model`), default `pascal:sample-arm`. |
| `description` | What draws and articulates it: `{ source, id, format: 'urdf', url?, packages? }`. |
| `jointValues` | The rest or docking pose: URDF joint name → radians (revolute, continuous) or metres (prismatic). Absent joints rest at 0. |
| `supportSlabId` | The slab it stands on, as on the other floor-placed kinds. |

## Where a description comes from

The description is a catalog reference, as an item's asset is. `source: 'pascal'` is a description the kind ships (today `sample-arm`, a small arm of primitives, read with no network); any other source names a catalog the host knows, or `file` for a file a person brought. `url` is the URDF file when the reference carries it, and `packages` maps ROS package names to their roots.

`resolveRobotDescription(ref)` (`@pascal-app/nodes`) answers in this order:

1. The host's resolver, when one is configured, the reference's `source` is among the catalogs it named (or it named none), and it answers. It answers first even for a reference that carries a URL, so a host can sign or move its files.
2. The reference's own `url`, as `{ format, url, packages? }`.
3. For `source: 'pascal'`, the shipped URDF of that `id`.
4. Otherwise null: the robot is drawn as a box.

A reference that is not a valid one resolves to null without asking the host or fetching anything: opening a scene does not parse built-in nodes, so a stored robot can carry anything (see *Stored robots* below). The renderer and the inspector hold one load per reference (`holdRobotDescription`; the key ignores field and package order), so the model on screen and the joints in the panel come from the same answer. A load nobody holds any more is aborted, its reads with it; a loaded description nobody holds is kept among the last eight; a failed load is forgotten so the next one retries. Configuring a new host resolver forgets every load, and the robots and inspectors on screen hear it (`subscribeRobotDescriptions`) and resolve again. A robot past its load deadline (below) stops holding its description, so a host lookup or a read nobody else waits for stops too.

A host registers its catalogs once at boot, as it configures its artifact store. The public editor names no hosted catalog:

```ts
import { configureRobotDescriptions } from '@pascal-app/nodes' // or '@pascal-app/nodes/render'

configureRobotDescriptions(
  async ({ id }) => {
    const entry = await fetchCatalogEntry(id)
    return { format: 'urdf', url: entry.urdfUrl, packages: { [entry.package]: entry.meshRoot } }
  },
  { sources: ['my-catalog'] },
)
```

A resolver may hand the URDF itself (`text`) instead of a URL. `sources` names the catalogs the host answers for: a reference from any other is never put to it. Without `sources` the host is asked about every reference, the shipped ones included. A catalog entry placed by an agent or a host carries both `embodiment` and `description`; neither is resolved by core.

## One URDF reader

`parseUrdf`, `robotLinkFrames` and `robotExtent` (`@pascal-app/nodes`) are pure: no DOM, three.js or React, so the MCP, the CLI and tests read the same description the editor draws.

- `parseUrdf(text)` is strict and throws a `UrdfError` rather than read part of a document. The XML must be well formed by XML 1.0's rules: one `<robot>` document element with a name, every tag closed by its own name, every `&` a known reference or a character reference to an XML character (not a surrogate, `&#0;` or U+FFFE), only XML characters in the document, names of XML's name characters (combining marks included), no `--` inside a comment, the XML declaration only at the very start, no `]]>` in text, no text outside the document element, and no DOCTYPE or entity declaration (rejected, not ignored); an error names the line and column, so a truncated download fails instead of drawing its first links. The joints must hold the links in one tree: unique link and joint names, known joint types (an unknown one is an error, not `fixed`), joints between declared links, every link held by at most one joint, one root that reaches every link (no cycle, no second tree), a `<limit>` on every revolute and prismatic joint (URDF requires it), and mimic joints that follow existing joints without a cycle. A link or joint named `__proto__` is refused: a scene's records cannot hold a value under that name. It keeps the links, the joints in document order (type, parent, child, axis, origin, limits for revolute and prismatic joints, mimic), every mesh path as written, each link's visuals (box, cylinder, sphere or mesh with its scale, origin and URDF colour) and collision shapes.
- Numbers are read as urdfdom reads them (C `strtod`): decimals with an exponent (`3.270E-03`), and `inf`, `+inf`, `-inf`, `infinity` in any case. A joint limit may be infinite: unbounded on that side. Every other number must be finite. An attribute that is not a number (`NaN` included), a list of the wrong length, or a required attribute left out (a box's `size`, a cylinder's `radius` and `length`, a sphere's `radius`, a colour's `rgba`, an `<axis>` without `xyz`) is an error naming the element and attribute. Only what URDF itself defaults is defaulted: no `<origin>` (or no `xyz` / `rpy`) is zero, no `<axis>` is (1, 0, 0), a `<limit>` without `lower` or `upper` is 0 there, a mimic's `multiplier` is 1 and `offset` 0, a mesh's `scale` is 1 (one number is a uniform scale).
- `robotLinkFrames(description, jointValues)` gives every link's `Frame` in the robot node's frame, evaluating links parents first and mimic joints after their leaders, iteratively (a long chain has no depth limit). Only a joint value that is the record's own finite number counts, so a joint named `toString` with no value rests at 0. A joint's origin applies first (xyz, then rpy = Rz(yaw) · Ry(pitch) · Rx(roll)), then its turn about or slide along its unit axis. Revolute and prismatic values clamp to their limits (an infinite limit never clamps, so a wheel declared revolute from `-inf` to `inf` turns freely and stays finite), continuous ones do not, a missing value is 0 and a value for no joint is ignored. A mimic joint follows its leader's applied value × multiplier + offset, then its own limits; a value stored for it is ignored. URDF (x, y, z) is the node's (x, z, −y): the URDF's up is the node's +Y.
- `robotExtent(description, jointValues)` is the axis-aligned box, in the node frame, of every primitive visual at that pose; null when a visual is a mesh (its size is unknown until the file is read).

## Meshes and the fetch boundary

`resolveRobotMeshUrl(path, location)` turns a mesh path into a URL: `package://<pkg>/<rel>` under that package's root, and only under it once normalised (null when the package has no root: never guessed, or when the path climbs out of it); a URL with a scheme as written; a relative path against the URDF's URL, on the URDF's own origin (`../meshes` within the description works, `//elsewhere/x` does not; null for a URDF handed as text, which has no folder).

**One transport.** Every read a robot makes, its URDF and each mesh file, goes through `readRobotAsset`, and nothing else in the kind fetches, sets an image source or hands a URL to a loader:

1. The URL must pass the policy the scene's own asset fields are validated with (`AssetUrl` in core: `https:`, app paths, `asset://`, `artifact://`, `blob:`, `data:image/`, `http://localhost`, and only the origins `PASCAL_ALLOWED_ASSET_ORIGINS` lists when it is set).
2. It is resolved like an item asset (`resolveAssetUrl`: `asset://`, `artifact://`, app paths against the CDN base; `blob:` and `data:` as they are), and the answer must pass the policy again: a resolver that answers with another origin is refused.
3. The answer is fetched with redirects refused (`redirect: 'error'`): a redirect is a failure and its target is never requested.
4. The body is read as it streams in and refused as soon as it passes its file's limit (below); a body that announces a larger size is refused before it is read, and an error status's body is not downloaded.
5. The read ends when its `AbortSignal` does: the robot's load deadline, or the robot replaced or taken down.

A refused URL is never requested and is listed in `unresolved` with its reason; a failed read is listed in `failed` with its reason.

**Limits.** One robot's cost is bounded, each limit a named constant in `robot/limits.ts`, and passing one is a failure that names it:

| Limit | Value |
| --- | --- |
| One robot's whole load (`ROBOT_LOAD_DEADLINE_MS`): host lookup, description, every mesh read, loader import and parse | 120 s |
| A URDF, read or handed inline by a host (`ROBOT_DESCRIPTION_MAX_BYTES`) | 4 MB |
| One mesh file, counted as it streams in (`ROBOT_MESH_MAX_BYTES`) | 64 MB |
| Links, joints (`ROBOT_MAX_LINKS`, `ROBOT_MAX_JOINTS`) | 1,000 each |
| Visual and collision elements, together (`ROBOT_MAX_VISUALS`) | 5,000 |
| Distinct mesh files (`ROBOT_MAX_MESH_FILES`) | 1,000 |

A humanoid's catalog entry (a URDF of a few hundred kilobytes, a few dozen links and mesh files, some 34 MB of meshes, up to about 20 MB in one) is well within them. Numbers are matched by a pattern that cannot backtrack, and a loaded mesh tree is walked without recursion. Diagnostics name URLs without their query string, fragment or credentials, so a signed URL's token stays out of logs.

STL, Collada (`.dae`), OBJ and glTF (`.glb`) are parsed by three's loaders from the bytes read (each loader imported on first use), six files at a time, under a loading manager that requests nothing: a file the mesh names is answered with nothing and never fetched. STL and OBJ carry no material of their own (an OBJ's MTL is not read) and take the visual's URDF material; an OBJ material the file shared between meshes is freed once, and one a line or points still draw with is kept. Collada keeps its materials without their textures. glTF keeps its own materials, maps and all: its images are decoded from its own bytes, through the object URLs three makes for them, revoked on every exit of the parse (done, failed or abandoned; one made after is revoked at once); a glTF that names a buffer or image by URI (a `.gltf` with external or `data:` files) is refused whole, so a catalog hands a self-contained `.glb`. Mesh vertices are taken in their link's frame as authored: a Collada file's up-axis turn is undone, as urdf-loader does.

## Drawing

`buildRobotObject(description, jointValues, { location, loadMesh, signal, onMesh })` (`@pascal-app/nodes/robot-object`) builds the three.js tree: one object per link, placed by `robotLinkFrames`, holding that link's visuals; primitives at once, each mesh visual asked of `loadMesh` and added when it arrives, then handed to `onMesh`. It reports the meshes it could not resolve (`unresolved`) and the loads that failed and why (`failed`, once `ready` settles), and `pose(values)` re-places the links without rebuilding anything. When `signal` aborts, reads under way are aborted, none starts, `ready` settles, and a file that still arrives is freed instead of added. Its default loader, `loadRobotMesh`, reads through `readRobotAsset` (so it holds a URL it is handed directly to the policy too) and imports the loader for a format on first use, even when the read fails. Nothing in `@pascal-app/nodes`, its render entry or a definition imports the builder: only the robot renderer's lazy module does, so a scene without robots, the plan and a headless host load neither it nor a mesh loader.

The renderer builds a robot once per description, poses it when its `jointValues` (or the inspector's live preview) change, and follows the viewer's colour preset and theme: textures off shows the themed furnishing colour; textures on turns the colours the builder made from the URDF into the viewer's material for the shading and keeps a loaded file's own materials as authored. The viewer draws front sides only, so a loaded mesh whose material is double- or back-sided gets its back faces baked into its geometry, the triangles again wound the other way with negated normals, as authored objects do ([authored objects](authored-objects.md)); the material then turns front-sided. When the description changes or the robot unmounts it frees what the robot owns, each once: geometry, the materials it was built or loaded with and their textures (on meshes, lines and points), the images those textures decoded (an image shared by textures is closed once), an instanced mesh's instance buffers and a skinned mesh's skeleton, and the materials it made; never a viewer material it shared. While nothing is drawn (no mesh yet; a loaded file with no face, no line segment and no point within its draw range; or none at all once everything settled), or when the description cannot be resolved or read, a box of the robot's extent stands in for it and the reason is logged once. What a file draws is counted when it arrives, once it is in the tree.

**Readiness.** The renderer publishes `robotSettled` on its registered root, with a dirty mark each time: false from the moment the root exists, and again at the commit of every new description or host resolver, before its load starts, so no frame reads the last load's end; true once that load has ended: loaded, failed, refused, or past its deadline. The deadline is one for the whole load (`ROBOT_LOAD_DEADLINE_MS`): past it, the description wait, every mesh read under way, the queue, loader imports and parses still pending are abandoned through the load's signal, and the robot settles with what arrived and the reason logged. A load replaced or taken down aborts its reads and publishes nothing, even if it ends later. The kind's `batchable.settled` reads it, as an item's or a scripted column's does: the floor-elevation system holds the robot's dirty mark until then, so scene-ready waits for it as it waits for an item's model.

What waits on that mark, robots and items alike: the viewer's scene-ready counts the dirty marks of floor-placed kinds and gives up after 180 frames (or a host's `sceneReadyMaxWaitMs`); a bake that starts on scene-ready (`BakeExporter`) then waits two frames and exports; the interactive GLB export waits only for kinds that bake by replacement (`bake: 'replace'`), not for an item's model or a robot. A robot still loading past those bounds is exported as its stand-in box, as an item still loading is exported as its preview (see *Known limits*).

**Batching.** A settled robot joins the node batch like an item. A batch draws each mesh with one rigid matrix, so instanced, skinned and morph-target meshes (any kind's) stay on their own draw path, and only a robot's plain meshes batch. The robot leaves the batch before anything a batched copy draws with is freed: when its description changes, when it unmounts, and before its materials are replaced for a new appearance. A pose change (a committed `jointValues` edit marks the node dirty; a live preview is an override) releases it and the batch collects it again as posed.

## Footprint and plan

A robot is floor-placed: the slab under its footprint lifts it, and its stored Y stays its height above that floor. The footprint and the plan symbol both come from the robot's extent: for a shipped description, `robotExtent` of it at its authored pose; for any other (a host's, a URL's, one with meshes), whose extent is unknown without reading files, what the host's catalog measured for it standing (`configureRobotExtents`), else a 0.6 × 0.6 m box 1 m tall centred on the node, drawn dashed in the plan. While a host resolver that may answer for `pascal` is configured (one with no `sources`, or with `pascal` among them) the shipped sample's extent counts as unknown too. The plan shows that extent, a chevron toward the robot's forward and the point it stands on.

## By hand

The robot tool places the default robot on the floor (Y 0) where the cursor is, in 3D or in the plan, turned with R and T before the click, in one undo step; the 3D ghost stands on the selected storey. A host's Build panel lists it from its definition (a plan tool, `paletteSection: 'structure'`): the standalone editor's palette shows a Robot tile under Advanced; a host that keeps its own tile list adds it there. The inspector edits its position (Y included), its yaw in degrees, and one control per joint that moves on its own: revolute in degrees and prismatic in metres within their limits (an infinite limit leaves that side open), a continuous joint, or a revolute one unbounded both ways, edited as its stored turn without bounds and read out within ±180° (a step from 270° stores 271°, though it reads −89°); the yaw is read out within ±180° and edited without bounds; mimic and fixed joints are not shown. Changes preview live and are written once per gesture; Reset pose clears `jointValues`. Moving a robot (its 3D handle, the plan, the generic move tool through `movable.resolvePosition`) keeps its stored height, whatever surface the pointer crosses.

**Live state.** A robot that is moved without being edited (a preview, a run a host plays) is drawn from live state, never from a write: `useLiveTransforms` gives its position and yaw, and `useLiveNodeOverrides` its `jointValues` and a `tilt: [roll, pitch]` in radians, applied after the yaw (roll about its length, pitch nose up), for a body that leans on a staircase or has gone over. Clearing them puts it back as stored, upright. A robot with either is drawn on its own, out of the batch.

## A host's own robot surface

A host that gives robots a place of their own (a catalog, the robots in the project) shares four things with the kind, all from `@pascal-app/nodes` and none of them React or three.js:

- `setRobotToPlace({ embodiment, description, name?, jointValues?, height? })` chooses the robot the placement tool places; null goes back to the default one. The tool and its ghost follow the choice. `jointValues` is the pose it is placed in and `height` how high its root link stands above the floor in that pose: a quadruped's root is its trunk, so its catalog places it legs folded with its trunk that high and its feet meet the floor. `height` is where the click puts the node (its `position` Y), not a field of it.
- `robotLoadStatus(nodeId)` with `subscribeRobotLoadStatus` says how a placed robot's model stands, as its renderer reports it: `loading`, `loaded`, or `failed` with `deadline` (the load did not end in time), `empty` (nothing to draw) or `unreadable` (not resolved or not read). A robot nothing draws yet reads as loading; the tool's ghost reports nothing.
- `setRobotHostInspector(true)` says the host inspects a selected robot itself, and the kind's inspector stays out of the way until it is released.

- `configureRobotExtents(lookup)` states what a robot occupies in its own frame (`{ min, max }`, metres, standing) when the host's catalog measured it; null removes it. Set at boot, before a robot is drawn.

`useRobotDescription`, `posableRobotJoints`, `robotJointValues`, `robotPlacement` and `robotNodeExtent` are what the kind's inspector reads a robot with, exported so a host's surface shows the same joints, pose and floor space.

## Stored robots

Opening a scene keeps every built-in node as stored: the load fills missing fields but neither parses nor strips present ones, for every kind (a migration reads what a stored node carries). A file can therefore bring a robot with fields outside its record (runtime state) or an invalid `description`, and a save keeps them. The robot's readers are robust to that: an invalid reference is never fetched or handed to the host, the footprint and the plan fall back to the box, stored joint values count only as own finite numbers, and the placement is read through one reader (`robotPlacement`) that takes each position component and the yaw as a finite number or 0, so `position: null` draws the robot at the origin in the plan, the footprint, the 3D view and the inspector instead of failing. `verify_scene` names a robot carrying fields outside its record (`robot_unrecorded_fields`, a warning listing them): the check reads the nodes as stored (a registered check that says `reads: 'stored'`), so a robot beside a node its schema rejects is still read, a field a schema only defaults is not named, and the record compared against is the one in effect (a host's robot schema where it lends one); `children`, the graph link the store keeps, is not named. An invalid field is a `schema_invalid` as for any kind. Validating documents when they are read is the format-version work's (proposed E-022).

## Known limits

- Xacro is not read: catalogs hand expanded URDF.
- Collada and OBJ textures are not loaded (a Collada `.tga` texture logs three's parse error once), and a URDF `<material><texture>` is not applied.
- A `.gltf` that names a buffer or an image by URI does not load: a catalog hands a self-contained `.glb`. A `.glb` compressed with Draco, meshopt or KTX2 does not load either: robots set no decoder.
- A redirect fails a read. A host whose asset or artifact route answers with a redirect (a signed storage URL) must hand the final URL instead, through its resolver or its artifact store, or robots stored there do not load.
- Readiness is bounded where an item's is: scene-ready gives up after its cap and the interactive GLB export does not wait for loading models, so a robot still loading then is exported as its stand-in box, as an item is as its preview. A robot's own load always ends, by its 120 s deadline at the latest.
- What three's loaders allocate while decoding a file within its byte limit (an STL's declared face count, a glTF's accessors) is not bounded beyond that limit.
- A host resolver is called as given: work it does on its own (its own requests) is outside the robot's signal and limits; only its answer is held to them.
- Collision geometry is read but not drawn.
- Floating and planar joints rest at their origin: one number per joint cannot author them.
- A description that is neither shipped nor measured by its host has the fallback footprint; a measured one keeps its standing extent whatever pose it is saved in; and a reaching arm's footprint can elect a slab it only reaches over.
- No vertical drag handle: a robot's height is edited in the inspector.
- No byte or geometry budget for a single large mesh file.
- Cross-project paste copies the artifacts of scripted nodes only: a robot whose `description.url` is an `artifact://` URL keeps the URL but not its file.
- glTF's lazy loading is not observable on its own: items already load its loader.
