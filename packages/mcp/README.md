# @pascal-app/mcp

Also listed on [Smithery](https://smithery.ai/servers/pascalapp/editor).

Model Context Protocol server for the Pascal 3D editor. Drives the
`@pascal-app/core` scene graph from any MCP-compatible AI host.

For the hosted Pascal MCP endpoint and copy-ready setup for Claude Code, Codex,
Cursor, and OpenClaw, read [Connect an AI agent](https://editor.pascal.app/docs/developers/mcp).
The hosted endpoint edits projects in a Pascal account; this package is the
open-source, local server for custom hosts and local scene storage.

Listed in the official MCP Registry as
[`app.pascal/editor`](https://registry.modelcontextprotocol.io/v0/servers/app.pascal%2Feditor/versions/latest).

The server runs headlessly in Node.js (22.23.4+ on 22.x, 24.22.1+ on 24.x, or 26.12.1+) or Bun, with no browser,
WebGPU, React, or external database service. It exposes the same scene mutations used
by the editor UI (create walls, place items, cut openings, undo, etc.) as MCP tools,
resources, and prompts.

## Recommended local setup

For a local editor and MCP that share projects automatically, install the Pascal CLI:

```bash
npx @pascal-app/cli editor
pascal mcp setup codex
```

`pascal editor` starts the editor and an authenticated MCP service together.
`pascal mcp connect` is a stable stdio connector that discovers the dynamic loopback
port, so MCP client configuration contains neither a changing port nor a secret.

Use this package directly when embedding the MCP server, supplying a custom store, or
running MCP without the Pascal editor.

## Install the package directly

```bash
bun add @pascal-app/mcp
```

`@pascal-app/core` is a peer dependency. The local store uses Bun SQLite under Bun and
Node's built-in SQLite driver under Node.js.

## Quick start

Launch the server over stdio in one line:

```bash
bunx @pascal-app/mcp
# or
npm exec --package=@pascal-app/mcp -- pascal-mcp
```

Load an initial scene from disk:

```bash
bunx @pascal-app/mcp --stdio --scene ./my-scene.json
```

Expose it over loopback HTTP:

```bash
bunx @pascal-app/mcp --http --port 8787
```

Without a token the server answers only requests addressed to a loopback name such as
`localhost` or `127.0.0.1`. To reach it under another name (for example
`host.docker.internal` from a container), set a token or allow that name with
`--cors-origin http://host.docker.internal:8787`.

Binding a non-loopback host requires a bearer token:

```bash
PASCAL_MCP_HTTP_TOKEN="$(openssl rand -hex 32)" \
  bunx @pascal-app/mcp --http --host 0.0.0.0 --port 8787 --cors-origin https://editor.example
```

## Local scene storage

Scenes saved through MCP are stored in a local SQLite database:

```text
~/.pascal/data/pascal.db
```

Set `PASCAL_DATA_DIR` when you want the MCP server and the running editor to
share a different directory, or `PASCAL_DB_PATH` when you need an exact database
file path. The store uses WAL mode and transactional version checks so separate
local processes can save and open the same scene database.

During workspace development, run both sides with the same data directory:

```bash
# Terminal 1: run the editor
PASCAL_DATA_DIR="$HOME/.pascal/data" bun run dev

# Terminal 2 or an MCP host: run the server
PASCAL_DATA_DIR="$HOME/.pascal/data" bun packages/mcp/dist/bin/pascal-mcp.js
```

### Local geometry artifacts

Scripted objects keep their GLB and source in `<database-path>.artifacts/<sha256>` beside the
local SQLite scene database, where saved scenes live (also with `--scene`, which only seeds the
first scene); keep that directory with the database. Files are verified against their hash and
written once, so saved scenes and undo history keep their original geometry. The standalone
editor reads and writes the same database-side store.

Local MCP compilation is opt-in with `PASCAL_SERVER_SCRIPT_COMPILE=1`. It runs in a separate
process without inherited environment variables, with a deadline; this is not a sandbox for
untrusted code. Blender (`bpy`) modules run in the Blender binary `PASCAL_BLENDER` names
(`blender -b`), with the same caveat; [Blender geometry scripts](../../wiki/blender-geometry-scripts.md)
walks through one. `get_source` can read saved scripts without enabling compilation.

## Live editor updates

When the editor and MCP server share the same `PASCAL_DATA_DIR`, MCP mutations
against a loaded saved scene are persisted to SQLite and recorded in a local
`scene_events` stream. The editor page subscribes to that stream at
`/api/scenes/:id/events` with server-sent events, so an open browser tab can
apply scene graph snapshots as the agent edits the scene.

The flow is intentionally local and lightweight:

1. Open or create a scene in the editor so it is saved in the local database.
2. Load that scene through MCP with `load_scene`.
3. Run MCP mutation tools such as `create_room`, `add_door`, `furnish_room`,
   `add_wall`, `place_items`, or `set_zone`.

Each mutation version-checks the saved scene before writing. If the browser or
another MCP process saved a newer version first, the MCP tool returns
`live_sync_version_conflict`; reload the scene with `load_scene` before
continuing.

## Managed CLI client configuration

The recommended JSON configuration for Claude Desktop, Cursor, and compatible clients
is:

Edit `~/Library/Application Support/Claude/claude_desktop_config.json`
(macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "pascal": {
      "command": "pascal",
      "args": ["mcp", "connect"]
    }
  }
}
```

### Claude Code

Via the CLI:

```bash
pascal mcp setup claude
```

Or add to `.mcp.json` at the repo root:

```json
{
  "mcpServers": {
    "pascal": {
      "command": "pascal",
      "args": ["mcp", "connect"]
    }
  }
}
```

For package-development testing without the managed CLI, build first and point Claude
Code at the built binary:

```json
{
  "mcpServers": {
    "pascal": {
      "command": "node",
      "args": ["/absolute/path/to/editor/packages/mcp/dist/bin/pascal-mcp.js"],
      "env": {
        "PASCAL_DATA_DIR": "/Users/you/.pascal/data"
      }
    }
  }
}
```

### Codex CLI

Via the CLI:

```bash
pascal mcp setup codex
```

For local workspace testing before publish:

```bash
bun run --cwd packages/mcp build
codex mcp add pascal-dev \
  --env PASCAL_DATA_DIR="$HOME/.pascal/data" \
  -- node "$PWD/packages/mcp/dist/bin/pascal-mcp.js"
```

This writes an entry like this to `~/.codex/config.toml`:

```toml
[mcp_servers.pascal-dev]
command = "node"
args = ["/absolute/path/to/editor/packages/mcp/dist/bin/pascal-mcp.js"]

[mcp_servers.pascal-dev.env]
PASCAL_DATA_DIR = "/Users/you/.pascal/data"
```

### Cursor config

In Cursor settings (`settings.json`):

```json
{
  "mcp.servers": {
    "pascal": {
      "command": "pascal",
      "args": ["mcp", "connect"]
    }
  }
}
```

## Programmatic use

Embed the server in your own Node.js or Bun process using the in-memory transport. The
example below runs a full client/server pair inside a single script — useful
for agent frameworks and tests.

```ts
import { createPascalMcpServer, SceneBridge } from '@pascal-app/mcp'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'

const bridge = new SceneBridge()
// Or over a detached scene a host opened (`@pascal-app/core/runtime`): every tool then reads and
// writes that scene, with its ids, and the host turns it into a patch.
// const bridge = new SceneBridge({ runtime: openDetachedScene(snapshot, options) })
bridge.loadDefault()
const server = createPascalMcpServer({ bridge })

const [srvT, cliT] = InMemoryTransport.createLinkedPair()
const client = new Client({ name: 'my-agent', version: '0.1.0' })
await Promise.all([server.connect(srvT), client.connect(cliT)])

const tools = await client.listTools()
console.log('available tools:', tools.tools.map((t) => t.name))

const scene = await client.callTool({ name: 'get_scene', arguments: {} })
console.log(scene)
```

A host that passes its own `operations` (`createPascalMcpServer({ operations })`) may implement
`runInScene(run)`: every tool handler starts inside it, and tools re-enter it after their awaits,
so the ids a tool mints and the operations it plans run in the scene's synchronous scope. It is
optional; without it handlers run as they always have, with random ids. An implementation that
computes on a detached scene must provide it, delegating to `SceneBridge.runInScene`, or its tools'
ids will not be the scene's and a recomputed effect will not match.

See [`examples/embed-in-agent.ts`](./examples/embed-in-agent.ts) for a
compilable version.

### Plugin tools and the person's floor

A plugin's `'operation'` tools register with the same runner as the shared
tools: it parses the input, applies the outcome as one history step and answers
with `achieved` and the refusals. The annotations are the host's, never read
from the plugin's contract.

```ts
import { createSceneOperations } from '@pascal-app/mcp/operations'
import { registerOperationTool } from '@pascal-app/mcp/tools/shared-tools'
import { signageAgentTools } from 'acme-signage/agent-tools'
import { signageAgentOperations } from 'acme-signage/agent-operations'

const operations = createSceneOperations({
  bridge,
  // The floor the person is viewing: a tool call that names no level reads it.
  // Leave it out on a host with no view, and the lowest storey is read.
  activeLevelId: () => myHost.viewedLevelId(),
})

for (const contract of signageAgentTools.tools) {
  if (contract.runsIn !== 'operation') continue
  registerOperationTool(server, operations, {
    contract,
    operation: signageAgentOperations[contract.name],
    annotations: { readOnlyHint: false, destructiveHint: false },
  })
}
```

The contract shapes, versions and trust rules are in
[plugin authoring](../../wiki/architecture/plugin-authoring.md#agent-tools-and-chat-extensions).

### `author_scene`'s payload by reference (`payloadFile`)

`author_scene` converts a whole design written as free three.js into native
Pascal nodes; its conversion payload can be given inline (`payload`) or, for
one too large for a single call, by reference with `payloadFile` — the
`fileId` of a JSON project file holding it (a string, 1–128 characters).
`payload` and `payloadFile` are mutually exclusive (`payload_twice`).

With `createPascalMcpServer`, arguments that fail `author_scene`'s input
schema are refused with `invalid_input` before the tool handler runs; calling
`registerTools` directly doesn't install that wrapper, so schema errors
follow the host server's own behavior. Past that, both forms need a
`GeometryScriptHost` passed as `geometryScripts` and an active scene: without
a host, `author_scene` refuses with `scripts_unavailable` before looking at
either payload form; without an open scene, with `no_active_scene`. Reading a
`payloadFile` additionally requires the host to supply a `readFile` callback
(`ProjectFileReader` from `@pascal-app/core/agent-operations`) to
`createPascalMcpServer`/`registerTools`:

```ts
import { createPascalMcpServer } from '@pascal-app/mcp'

const server = createPascalMcpServer({
  bridge,
  // A `GeometryScriptHost` that compiles and stores `add_object`/
  // `author_scene` scripts; both payload forms refuse with
  // `scripts_unavailable` without it.
  geometryScripts,
  readFile: async ({ projectId, fileId, maxBytes, signal }) => {
    // Return the file's bytes, or throw/refuse if it's missing or too large.
    return myProjectFiles.read(projectId, fileId, { maxBytes, signal })
  },
})
```

Without a `readFile` host, `author_scene` refuses `payloadFile` with
`files_unavailable`; a plain `payload` still works. `author_scene` calls
`readFile` with the active scene's `projectId` (or `undefined`), the supplied
`fileId`, a 32 MiB `maxBytes` (`PAYLOAD_FILE_MAX_BYTES`) and the
`GeometryScriptHost`'s own optional `signal`; the host owns enforcing that cap
and must resolve with the file's bytes as a `Uint8Array` (or throw/refuse if
it's missing or too large). The bytes are then parsed as JSON: a `SyntaxError`
while reading or parsing, or a payload that fails `author_scene`'s schema, is
refused with `payload_invalid`; any other read error is refused with
`conversion_failed` (a structured refusal the host throws, such as
`files_unavailable`, keeps its own code instead). Passing nonempty `edits`
alongside a `payload` or `payloadFile` is refused with `edits_with_payload` —
edits change the supplied or stored module or adapter that produces a
payload, not a payload given directly. This package ships no project-file
storage of its own — a
host wires `readFile` to wherever it keeps uploaded files (the hosted Pascal
endpoint's `upload_project_file` tool is one such store; a local server
without hosted files omits `readFile` and only takes `payload` inline).
Shipped in [#1194](https://github.com/pascalorg/editor/pull/1194).

## Coordinate conventions

Pascal is a **right-handed** scene where **X and Z form the ground plane and Y
is up**. Lengths are in **metres**; rotations are **radians**, stored as Euler
`[x, y, z]` tuples.

**Plan → world.** Every 2-D point you pass is a level/building-local
ground-plane coordinate
`[x, z]` — this includes `wall.start` / `wall.end` and the `polygon` / `holes`
arrays of `slab`, `zone`, and `ceiling`. With the default identity building
transform, it appears in world space as:

```
[x, z]  →  (x, y, z)      // the 2nd component is world Z (depth), not "up"
```

There is no sign flip in the stored convention: tooling consumes the second
component as world Z directly. The vertical `y` starts from the owning level's
stacked height as computed by the level system from accumulated level heights,
plus the element's own height; slabs additionally carry an absolute
`elevation`.

**Heads-up when you compute coordinates outside the editor.** Pascal's
viewports apply their own rotations on top of the world axes: the 2-D plan
panel rotates its content by the user's view rotation (north-aligned = 0°,
`FLOORPLAN_VIEW_ROTATION_DEG` baseline, north = world −Z), and
the 3-D "top-down" snap preserves the camera's current azimuth, so when invoked
from the iso default position, world and screen axes are offset by ~45° until
you orbit to an axis-aligned view. So a layout authored as if
_"Y = north, viewed top-down"_ — common in land surveys, north-up site plans,
and 2-D plotting libraries — will arrive **rotated** relative to its source
when viewed in Pascal (and possibly further reflected, depending on which
viewport and camera state you're in). The editor's own 2-D and 3-D tools are
internally consistent with their stored coordinates, so this only affects
geometry authored programmatically. To verify orientation before trusting
externally-computed coordinates, place a scaled guide image at known anchor
points and check alignment; apply whatever rotation (or reflection) your
authoring side needs to match.

A worked demonstration of all of this — axis-aligned baseline, the rotated
30° example below, and a paired "page-intent vs world-result" L for the
external-coordinate gotcha — lives in
[`examples/coordinate-conventions-demo.md`](./examples/coordinate-conventions-demo.md)
and [`examples/coordinate-conventions-demo.json`](./examples/coordinate-conventions-demo.json).
Load the JSON with
`bunx @pascal-app/mcp --stdio --scene examples/coordinate-conventions-demo.json`.

**Example — a 6 × 4 m slab rotated 30° about its first corner** (coordinates
rounded to 3 dp; sides ≈ 6 m / 4 m; not axis-aligned, so the mapping is
actually exercised):

```json
{
  "op": "create",
  "parentId": "<levelId>",
  "node": {
    "type": "slab",
    "elevation": 0.0,
    "polygon": [[0, 0], [5.196, 3.0], [3.196, 6.464], [-2.0, 3.464]]
  }
}
```

This lands flat on the ground (Y = 0), about 6 m along a heading 30° off the +X
axis and 4 m along its perpendicular — i.e. occupying world (x, z) directly.

One separate gotcha: wall-attached coordinates are wall-local, not plan
coordinates. Stored door/window `position[0]` is metres along the wall, and
wall-attached rotations are wall-local too.

## Tools

All tools validate their inputs and outputs with Zod. Mutation tools are
captured by Zundo's temporal middleware as a single undoable step.

Arguments a tool's input schema rejects come back as a tool error whose JSON
text is `{ error, code: "invalid_input" }`, as every other refusal names its
code: the arguments are the wrong shape or type, so read `error`, fix them and
call again. It is the schema's refusal, before the tool ran; the codes a tool
raises itself (`apply_patch`'s `invalid_update` and `invalid_parent`, a room's
`cannot_enclose`) come back as `{ error, code, ...details }`, and `apply_patch`
adds `patchIndex` and `id`. A level an agent writes without a `height` (a
`create` in `apply_patch`, or an update that clears it) is given the height the
editor's own load would derive from what the level holds: the top of its
tallest wall or ceiling, and for an empty level the default storey height, 2.5 m.
`apply_patch` says so in `notes`, one line per level filled. `add_level` takes
an optional `height` and uses the same default.

Every length and angle a shared tool takes reads one notation: a bare number is
in the unit the field states (metres, degrees, radians), and text carries its
own unit, inches, feet and millimetres included. A roof pitch is degrees or rise
over run:

```json
{ "wallHeight": "9 ft", "overhang": "18 in", "pitch": "6:12" }
```

`"26.6"`, `"26.6°"`, `"0.46 rad"`, `"6/12"`, `"6 in 12"` and `"6 on 12"` are
read too. Minutes and seconds are refused (`'6"'` is a builder's inches), and so
is a "pitch" fraction like `"1/4 pitch"`, which is rise over span.

| Name | Purpose | Key input | Output |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_scene` | Return the full scene graph. | — | `{ nodes, rootNodeIds, collections }` |
| `get_node` | Fetch a node by id, whole, with what the scene decides for it beside its stored fields (a wall's or ceiling's `resolvedHeight` and `heightIsExplicit`, a wall's `resolvedThickness`, a door's or window's `resolvedOpening`, a level's or floor plate's `displayName`), its ancestors parent first, and the scene materials its finishes use; a node its schema rejects comes back as stored, nothing derived. | `{ id }` | `{ node, ancestorIds, missingChildIds?, materials? }`, or refusal `node_not_found` |
| `find_by_type` | Find everything of one type: nodes of a kind (any core or plugin kind), items of a category, lights, and typed parts inside authored objects, windows and doors; narrowed by level, parent, zone (on its level, by plan point, holes left out) or import source id (`provenance.refs[].id` or legacy `metadata.sourceIds`, exact or prefix); without a type, every node the filters match. Each result is the node's id, name, kind, level and parent, with its metadata and provenance (one over 1 KB named in `omitted`). | `{ type?, levelId?, parentId?, zoneId?, sourceId?, sourceIdPrefix?, limit? }` | `{ type?, count, nodes, parts, results[], truncated?, hint? }`, at most `limit` (200) results listed; refusals `unknown_type`, `level_not_found`, `node_not_found`, `zone_not_found`, `not_a_zone` |
| `list_levels` | List every building's levels in floor order with their role (storey, roof-only, support), their standing against the ground line (`gradeStanding`, `isGroundLevel`) and, per building, the level at grade. | — | `{ activeSceneId, activeLevelId, levelCount, occupiedStoryCount, supportLevelCount, roofLevelIds, groundLevels[], levels[] }` |
| `get_level_summary` | Compact summary of one level: role, counts, walls with openings, zones with areas, slabs, ceilings, items, stairs, roofs, and everything else by type. Omit `levelId` for the lowest storey. | `{ levelId?, level? }` | `{ levelId, role, counts, walls, zones, slabs, ceilings, items, stairs, roofs, other }` |
| `get_walls` | Walls on a level with length, stored and resolved height, and child doors/windows. Each wall reports type `{ id, label }` or null; wallTypes lists available preset and project types. wallType reads standard (when absent), railing or curtain. | `{ levelId?, level? }` | `{ levelId, walls[] }` |
| `review_openings` | Preview a common resize for 1–50 distinct rectangular doors or windows on straight walls on one level. Give one dimension in metres or unit notation. Only windows support `sill`. Review is read-only. In the editor, choose a level in Edit, switch to Select and open Data. Review the same IDs with explicit units such as 1600 mm before applying. | `{ levelId, openingIds, width?, height?, sill? }` | `{ levelId, unit: "m", ready, rows: [{ id, wallId, before, after, issue }], affectedWallIds, proposedIds }`. Each row reports proposed dimensions or a blocking issue. |
| `get_zones` | Room/zone polygons with holes, areas (holes taken out), bounds and floor choices. Reports roomType (room/porch/deck/patio), floor.drop in metres, porchFraming (auto, postSize, postSpacing in metres, beamSize, postCount, beamCount; null with no intent), and decking (boardSize, gap in metres, direction), matching set_zone_intent. | `{ levelId?, level? }` | `{ levelId, zones[] }` |
| `get_site` | The site a building stands on, in its level coordinates (a lot with no building yet, in site coordinates): the lot and its area with the footprint a house usually covers (30 to 45%), the buildable area inside the setbacks with its centre, area, each edge's frontage and depth and its front edge, the street side with the lot's frontage and depth, north, the ground (sloped, read flat or not read), address, parcel and zoning, whether the lot is the new-project placeholder, and the footprint's fit and yards. | `{ building?, site? }` | `{ siteId, buildingId, pose, lot, placeholder, buildable, street, ground, northDeg, address, parcel, zone, footprint, others, summary }`; refusals `no_site`, `building_required`, `site_not_found`, `not_a_site`, `building_not_on_site` |
| `lighting_facts` | How the lamps light each indoor room: how many (as authored, which the view draws, and as projected once the linked storeys are detached), wide and narrow beams, the share of floor, walls and ceiling they send light to, and what is wrong (no lamp, narrow beams alone, a dark ceiling or walls, a colour drawn otherwise than authored); the street lights on and off, and the words in a lamp's name that set its beam and colour temperature. With `room`, its fixtures one by one. |
| `place_building` | Stand a building on its site by moving the building node only (walls keep their level coordinates): its footprint, the outline about to be drawn or the walls standing, centred in the buildable area or at the yards given; a house standing keeps its rotation unless `rotationDeg` is given, one with no walls yet is squared to the street. | `{ building?, outline?, yards?: { front?, rear?, left?, right? }, rotationDeg? }` | `{ buildingId, position, rotationDeg, moved, footprint, yards, fit, overhang, movedWithIt?, message }`; refusals `no_site`, `needs_footprint`, `other_building_on_site`, `no_street`, `yards_conflict`, `yards_infeasible`, `building_required` |
| `measure` | Distance between two nodes' world-space reference points (hosted doors, windows and items resolved through their host; every node kind); area when applicable. | `{ fromId, toId }` | `{ distanceMeters, fromPoint?, toPoint?, areaSqMeters?, units: 'meters' }` |
| `view_scene` | Look at the finished building, every storey and the roof, from a viewpoint the agent picks (a compass side, a side as seen from the house's street, a street-height eye, a photo's camera, square-on, from above), in the scene's own light or a photo's, and get the picture back, with the photo's crop beside it when a region is given. `interior: { zoneId }` stands inside a room at eye height (1.6 m by default), a step in from a corner and looking across it; `interior: { levelId }` looks inside one floor: the other floors and its roofs and ceilings left out, everything on it (walls, openings, furniture) cut at 0.65 of the storey's height, for the picture only. Pictures are 1920 × 1200 unless `maxPx` (64 to 1920) asks for a smaller longest side. The server has no renderer: the host's `sceneViews` renders it, through an editor tab open on the project or a renderer of the host's own. Read-only. | `{ target?, interior?, from?, elevation?, eyeHeight?, position?, fov?, projection?, camera?, lighting?, maxPx?, photo? }` | image content plus `{ status, camera, size, tab, capturedAt }`; refusals `view_unavailable`, `no_project`, `which_building` (a street side, no target, buildings on several sites), `no_current_camera` (`camera: 'current'`: the server has no view of the person's), `camera_and_viewpoint` (a camera with a viewpoint of the agent's own), `photo_crop_unavailable`, `interior_level_invalid`, `interior_hidden`, `interior_transform_unsupported`, `interior_target_elsewhere`; on the hosted server `editor_tab_required`, `editor_tab_hidden`, `editor_tab_busy` (a tab open but busy or still loading, no link: wait a few seconds and call again, do not ask the user), `editor_tab_timeout` (a tab claimed the view and then stopped answering); what the refusal says about opening the editor follows the person's "Agents may open the editor for me" setting (ask first, allow, never) |
| `search_assets` | Search the host's item library (the built-in list on a standalone server), several queries in one call; a query matches name, id, category or tags. Each query lists its best matches first, at most `limit` (24 by default, up to 60); a cut query says how to narrow it, one that finds nothing gets a hint to build the item with `add_object`. The text result carries each item's id, name and placement facts; the structured result adds its category. | `{ queries: [{ query, category? }], limit? }` | `{ groups: [{ query, total, truncated, results[] }], total, hint? }`; refusal `no_catalog` |
| `design_brief` | The request read as a brief, once: `axes` (the request read axis by axis: `action`, `size`, `form`, `facade`, `pieces`, `openings`, `style`, `materials`, `dressing`, each bounded — the person's own words as `quote`, the reading in a short line, `pieces` as a `minimum` or `exact` — or open with a design statement of at least three words; an absent axis is refused `axis_missing`, except `form` and `facade`, which are optional, a quote not in the person's message in the chat `axis_quote_not_in_request`, an open axis without its design `axis_open_without_design`; an open `form` states its `massing`, an open `facade` its `treatment`, an open form owes `rooms`; over MCP an axis quote is required and not compared), the tenth axis `source` (`open`, `catalog`, `brand` with its `brand`, `existing`), a `vision` for what is open, the dressing of the rooms layer by layer (`beyond`: textiles, light, windows, walls, floor, plants, objects, small furniture, each pieces or `{ none: why }`; an open `dressing` axis owes 6 of the 8, `beyond_too_thin`, a bounded one owes none, and the named pieces read as a minimum do not bound it, `dressing_bounded_by_minimum`; handed back as `dressing`), the person's words that set a source other than `open` (`sourceQuote`, required, naming the brand, the catalog or what is already there; not compared here) and, with an open source, technical equipment and plants placed from the catalog by its tags (furniture is made). Furnishing follows a brief: `place_items`, `furnish_room`, `place_in_room` (the catalog's) and `add_object`, `place_design` (made), inside `run_batch` too, are refused before one with `design_brief_required`.`search_assets` and `view_assets` stay open too. Source `open` opens the made pieces, places technical equipment and plants from the catalog and keeps `furnish_room` closed (`brief_source_open`); `catalog`, `brand` and `existing` open the catalog's tools, and creation for what it lacks. A batch checks each call under its own `onRefusal` policy. The brief is the session's: a scene load or clear starts another, and the next `design_brief` replaces it. Changes nothing in the scene. |
| `view_assets` | Pictures of 1 to 6 catalog items by id, each labelled with its size, category and the names of its paintable surfaces (its model's `slot_<id>` materials; `paint` takes one as `role`), returned as image content. The picture and surfaces are read before the call (a hosted server fetches and resizes the thumbnail to at most 512 px; a standalone server's built-in list has no host to fetch from, so it answers sizes and says it has no picture). Opt-in: nothing changes when it is not called. | `{ ids: string[] (1 to 6) }` | `{ items: [{ id, name, category, dimensions, surfaces, picture, unavailable? }], shown, note? }` plus one labelled image per item shown; refusals `unknown_asset`, `no_catalog` |
| `search_materials` | Search or browse the material library, several queries in one call: words match as the library writes them (timber is wood, render is stucco), shades and surfaces; a query without words lists a kind, a surface or the whole library by name. A search lists 12 at a time and a browse 150, a long one saying how many more (`more`) and the offset that lists them (`next`). Reads Pascal's library and the materials the host registered (the editor registers its library; this server registers none). Read-only. | `{ queries: [{ query?, kind?, surface?, offset? }] }` | `{ groups: [{ query?, kind?, surface?, offset?, results: [{ ref, label, kind, surfaces, color? }], missing?, more?, next? }] }` |
| `paint` | Give walls, slabs, ceilings, roofs and every other part with surfaces (columns, fences, doors, windows, stairs, blocks, cabinets, shelves…) a finish in one call, as the editor's Paint does: a colour (the nearest library colour), a `library:` or `scene:` ref, a native material kept as a scene material (reused when an equal one exists), or erase. `role` picks the surface (a wall's `exterior`/`interior` faces, by its rooms or else its stored sides, refused when rooms stand on only part of a face, a slot by name, a roof's `top`/`edge`/`wall`, or its `fascia`, the fascia and rake boards, held by every segment; a glazed roof's `glazing-frame`, `glazing-glass` or `glazing-solid`, and without a role its frame and solid panels, the glass kept); a roof shows one finish per surface, so a segment's finish goes on its roof and a roof's clears its segments' own; a wall face is painted whole, over its room's wall finish, its painted parts keeping theirs (named in `note`). | `{ targets[], role?, color?, material?, materialName?, erase? }` (one finish) | `{ ok, painted[], finish, materialId?, material?, createdMaterial?, note?, achieved }`; refusals `target_not_found`, `unknown_role`, `side_unknown`, `unknown_material`, `materials_unavailable`, `not_paintable` |
| `set_finish_script` | Build a finish from a three.js module on what already stands: a room's walls (each face that looks into it, only the room's own stretch of a wall that runs on past it, optionally up to `toHeight`), a room's floor, one wall face, or a slab's top. Core plans each surface and what its module is given (`params.outline`, `holes`, `base`, `thickness` on a wall face; `params.polygon`, `holes` on a floor), the server compiles it once per surface, and the shared operation writes them in one patch. A face another room's script already covers is skipped and named. `remove: true` takes the finish off. | `{ targetId, surface?, face?, code?, toHeight?, remove? }` | `{ ok, targetId, built[], skipped?, removed?, note?, achieved }`; refusals `target_not_found`, `code_required`, `surface_required`, `face_required`, `no_face`, `no_floor`, `no_surface`, `invalid_height`, `unsupported_target`, `scripts_unavailable` |
| `create_story_shell` | Create one level-owned story shell from a footprint: the perimeter walls. The floor plate and ceiling are derived from the enclosed rooms; `createSlab` / `createCeiling` / `slabElevation` are recorded as room intent. Use once per story. | `{ levelId, footprint, wallHeight?, wallThickness?, createSlab?, createCeiling? }` | `{ wallIds, zoneIds, slabId, ceilingId, createdIds }` |
| `create_stair` | Create a straight, L or U stair as the editor's stair tool does: from a level to the next one above (made when there is none), owning the floor openings it cuts, or to no level (`toLevelId: null`).`(x, z)` is the middle of the bottom riser, `rotation` in degrees (0 climbs toward +Z). | `{ x, z, levelId?, toLevelId?, rotation?, layout?, turn?, lowerSteps?, width?, length?, height?, steps?, railingMode?, railingStyle?, railingMaterial? }` | `{ stairId, segmentIds, upperLevelId, createdUpperLevel, layout, stepCount, rise, length, footprint, arrival, slabHoleCut, openingIds? }`; refusals `roof_level`, `not_above`, `level_not_found`, `slab_not_found` / `ceiling_not_found`, `slab_not_on_level` / `ceiling_not_on_level`, `stair_layout`, `stair_layout_required`, `no_level_above` |
| `measure_stair` | Read actual risers, going at the walking line, slope, uniformity, arrival, headroom against floors/ceilings/stair bodies, and design-target diagnostics. | `{ stairId, available?: { width, length } }` | `{ measurements, layouts }` |
| `fit_stair` | Fit uniform risers or replace the chain with a straight/L/U preset with width-sized landings or quarter-turn winders in one undoable edit. | `{ stairId, fitRun?, targets?, layout?, turn?, width?, landingDepth?, turningStrategy?, innerGap?, walkingLineOffset?, division? }` | `{ stairId, measurements }` |
| `create_roof` | Cap the top storey with a roof over its footprint (its walls' outline, else its floor plates, else its rooms), one segment per rectangle, or over a rectangle of your own (`width`, `depth`, `center`). The roof goes on the building's roof level above the storey (reused, the empty level directly above when it is the only one, else made and named Roof) and stands on the storey's wall tops; the hand roof tool follows the same rule. `roofType: "barrel"` arches each segment (`depth` is the span, `barrelRise` at most half of it, `barrelSegments` facets from 4 to 32); `roofSystem: "glazed"` builds a gable, straight shed or barrel roof as panes and framing, set by `glazing` (see [glazed roofs](../../wiki/glazed-roofs.md)). | `{ levelId? (or level), roofType?, roofSystem? ('standard' \| 'glazed'), glazing?, barrelRise?, barrelSegments?, pitch? (degrees, or rise over run: "6:12"), overhang? (the eaves' reach past the walls in plan), wallHeight?, wallThickness?, width?, depth?, center?, materialPreset?, fasciaHeight?, fasciaMaterialPreset?, name? }` | `{ roofId, roofLevelId, createdRoofLevelId, coveredLevelId, segmentIds, roofType, achieved }`; refusals `storey_above`, `roof_exists`, `building_required` (several buildings, no level named), `storey_without_building`, `conflicting_level`, `no_levels`, `no_rooms`, `rectangle_incomplete`, `unknown_material` (the roof's or the fascia's finish) |
| `move_roofs_to_roof_level` | Move the roofs a storey holds on its own walls to the level the roof rule gives them (the building's roof level over the top storey, made when there is none; the storey above a lower one), as a roof's panel does by hand. Each roof stands where it stood, segments, finishes and id kept. For projects built before the roof level, when `verify_scene` reports `roof_mixed_in_storey`. | `{ levelId }` | `{ roofIds, roofLevelId, createdRoofLevelId, achieved }`; refusals `level_not_found`, `no_roof_on_walls` |
| `create_room` | Create a room from a polygon: one wall per edge (an edge a wall already runs along reuses it) and the room zone; its doors and windows can be declared in the same call by edge (`wallIndex`) and `t`, each placed with `add_door`'s and `add_window`'s rules or listed in `skippedOpenings`. The floor plate and ceiling are derived, never authored. `outdoor: true` makes a terrace: separators (the editor's Separator: a room boundary with no wall) where no wall runs, no walls of its own, no ceiling. Where every edge of the polygon already runs along a wall (nothing to build) and the polygon fits the room those walls make, the call names that room instead of stacking a second zone on it, and `zoneId` is that room's. If that room has a name of its own (not a number the editor gave it: any name but the editor's "Room N", whoever gave it) the call is refused (`room_named_by_person`, worded with the room's name): pass `rename: true` **only when the person asked for the rename; otherwise ask them**. A room is never renamed unasked, and the same name over it says there is nothing to create. A terrace (`outdoor: true`) drawn over a fully walled courtyard names it outdoor. The refusal is agent-only: the editor's own room tool behaves as before (a person sees and names rooms directly). | `{ name, polygon, levelId?, color?, wallHeight?, wallThickness?, outdoor?, rename?, doors?, windows? }` | `{ zoneId, slabId, ceilingId, wallIds, reusedWalls, areaSqMeters, doorIds, windowIds, skippedOpenings? }`; refusals `cannot_enclose`, `outdoor_room_overlap`, `room_named_by_person` |
| `create_rooms` | Create 1–24 rooms on one storey in order, in one undo step: each takes `create_room`'s fields and adjacent polygons share their walls. Call it directly, outside `run_batch`. |
| `add_door` | Add a door to a straight wall at `t` (0..1 along it) with the editor's placement rules, or a passage with no leaf (`openingKind: "opening"`); it slides to stay on the wall and reports `clamped`.`doorType`, `style` and the outline (`openingShape`) match a reference, `code` builds what they cannot, `nodeId` rebuilds a scripted door, and the rare `sillHeight` lifts it off the floor or, negative, lowers it to a floor sunk beside the wall (down to the wall's bottom). An automatic sliding entrance is `doorType: "sliding"` with `slidingStyle` `single`, `bi-parting`, `telescopic` or `telescopic-bi-parting`, side panels for its leaves to park behind, and optionally `operator`, `mounting` and `floorGuide` (see [automatic sliding doors](../../wiki/automatic-sliding-doors.md)); it reports its `clearWidth` fully open and the `clearSpan` it lies in. | `{ wallId, t?, width?, height?, sillHeight?, openingKind?, hingesSide?, swingDirection?, doorType?, style?, openingShape?, code?, nodeId?, force? }` | `{ doorId, wallId, localX, t, clamped, sillHeight?, clearWidth?, clearSpan?, achieved }`; refusals `wall_not_found`, `not_a_wall`, `curved_wall`, `wall_too_short`, `wall_too_low`, `leaf_count_mismatch`, `opening_overlap` (unless `force`) |
| `add_window` | Add a window as `add_door` places a door, centred vertically on the wall unless `sillHeight` (its bottom edge above the floor) is given; `windowType`, `columns` / `rows`, `style` (a Fixed window's panes; refused on another type, `style_needs_fixed_window`) and the outline match a reference. | `{ wallId, t?, width?, height?, sillHeight?, windowType?, columns?, rows?, style?, openingShape?, code?, nodeId?, force? }` | `{ windowId, wallId, localX, t, clamped, sillHeight, achieved }`; the same refusals as `add_door` |
| `furnish_room` | Furnish a room for its type from the host's item catalog: the main piece against the wall facing the door, the rest along a side wall. Nothing lands in a door's clear zone or on another item: a piece that does not fit is nudged, else skipped, and `skipped` says why. | `{ zoneId?, polygon?, levelId?, roomType, doorWallIndex? }` | `{ placed, itemIds, skipped, doorWallIndex, doorsDetected }`; refusals `room_required`, `roof_level`, `level_not_found`, `no_catalog` |
| `add_corner_window` | A window wrapping the corner where two walls meet: one window per wall, both running to the corner and joined, the glass fused (a fixed window) or at a thin post (the other window types, whose frames stay), at any angle from 10° to 170° (a square corner, a bay's 135°, an acute one). `corner` is the point the walls of `levelId` end at (default the floor in view: stacked storeys share their corners' points), `[x, z]` in the level's plan as `get_walls` gives their ends; `width` is how far the glass runs along each wall from the corner (default 1.2 m) and `widths` overrides it per wall id; `post` is `'none'` (the glass fused, a fixed window's default) or `'post'` (the other types' default and only choice); `height` defaults to 1.5 m and the window is centred on the wall unless `sillHeight` (its bottom edge above the floor) is given; `wallIds` (two) is needed only when more than two walls end at the corner; `windowType` and `style` are `add_window`'s (a style needs a Fixed window). By hand: select a window that ends at a corner and use the window panel's Corner section (Wrap the corner, This side and Other side, Fused glass or Corner post for a fixed window, Unwrap). | `{ corner: [x, z], levelId? (or level), wallIds?, width?, widths?, height?, sillHeight?, post?, windowType?, style? }` | `{ windowIds, wallIds, angle, post, achieved }`; refusals `no_corner` (no two walls end there), `corner_ambiguous` (more than two do: pass `wallIds`), `corner_angle` (under 10° or over 170°: use `add_window`), `corner_not_fused` (`post: 'none'` on a type other than fixed), `width_exceeds_wall`, `style_needs_fixed_window` |
| `merge_windows` | Make two windows that exist one window, as the editor's Merge windows button does; nothing is recreated. On two walls that meet at a corner, each window within 0.30 m of it, they become one corner window (the `add_corner_window` result): each is slid to the corner keeping its width, the glass fused (a fixed window's; other types meet at a post), and both take the first window's height, sill and type, so name first the window whose look you want; the corner is refused over 170° or under 10°. On one wall, two windows with at most 0.30 m between them and nothing between become one window spanning both (overlapping or one inside the other, their union), from the lower sill to the higher head, with the first window's type and style. Use it for two windows already built that open a corner or one wide opening (`verify_scene`'s `corner_unjoined` names a pair for the first); `add_corner_window` builds a new pair. By hand: select two windows and use Merge windows in the multi-selection panel, or place or drag a window near a corner where one waits and click or release (Alt places it plain). | `{ windowIds: [a, b] }` | `{ kind: 'corner' \| 'same_wall', windowIds, removedIds, achieved }`; refusals `window_not_found`, `not_a_window`, `same_window`, `window_not_on_wall`, `window_already_joined` (unwrap it first), `windows_already_joined`, `windows_not_adjacent`, `opening_between`, `walls_not_meeting`, `corner_angle`, `window_not_at_corner`, `height_exceeds_wall`, `opening_overlap` |
| `apply_patch` | Batched create/update/delete/move, validated and dry-run before commit. Batch-first is the default: send all create/update/delete ops for a build step in one atomic call (stable order, later ops may reference earlier created ids); do not loop one-op calls. A create with an id already in the scene is refused (`node_exists`); delete it earlier in the same patch to replace it. Updates cannot change `id` or `type` (`identity_change`), `object` or `children` (`immutable_field`), move a node under a missing or childless parent, itself or one of its descendants (`invalid_parent`), or add schema issues (`invalid_update`); default gutters and downspouts a delete regenerates are addressable only in a later call (`regenerated_default`). Refusals are tool errors with JSON text `{ code, patchIndex, id, message }`. A level created without a `height`, or an update that clears it, gets the height the editor's load derives from what the level holds (an empty level: 2.5 m), one line per level in `notes`. A roof the patch makes or moves onto the storey whose walls carry it is seated on the level above those walls, one line per roof in `notes`; a new storey at or above the roof level moves it up. Refused: storey content on a roof level (`roof_level`), declaring a level that holds storey content the roof level (`roof_level_holds_storey`), floor indexes that put the roof level under a storey (`roof_level_on_top`). A door whose leaves carry parts over its cutout (an operator box, or on the wall face the leaves lapping the head and their rail) is refused where the patch leaves it above its wall's top, a wall or level update included, unless it already stood there (`wall_too_low`). | `{ patches: Patch[] }` | `{ applied: number, notes?: string[], doorFacts? }` (`doorFacts`: `{ doorId, clearWidth, clearSpan }` per automatic sliding door written) |
| `add_level` | Add an empty level to a building, as the editor does: on top of its storeys, under its roof level (which moves up one), or below the lowest for a basement (every existing floor, the ground floor included, keeps its place). Omit `buildingId` for the scene's only building. | `{ buildingId?, position?, name?, height? }` | `{ levelId, buildingId, floorIndex, height, shiftedLevelIds? }`; refusals `building_required`, `building_not_found`, `no_building` |
| `remove_level` | Remove a level with everything on it. The last level stays, and so does one a linked level shows; a cut in the scene's lights is acknowledged as in `delete_node`. |
| `reorder_level` | Change a level's floor index; the others shift to make room. |
| `set_ground_level` | Make a level the building's ground floor, as the level panel's "Set as ground floor": the building names it, is seated so that floor stands on grade (height only, the plan stays), and the floor indexes are renumbered so it is 0 and the levels under it are the basements. | `{ levelId }` | `{ levelId, buildingId, floorElevation, gradeElevation, movedBuildingBy, renumbered, unchanged? }`; refusals `level_not_found`, `not_a_level`, `no_building`, `not_a_storey` |
| `add_wall` | Add a wall to a level, straight or, with `curveOffset`, an arc. Omit `levelId` for the lowest storey. wallType railing builds a guard (default 0.9144 m high); railing sets style, posts, infill and cap; postSize sets thickness. | `{ start, end, levelId?, thickness?, height?, curveOffset?, type?, wallType?, railing? }` | `{ wallId, levelId, length }`; refusals `roof_level`, `wall_too_short`, `level_not_found`, `unknown_wall_type` |
| `set_wall_type` | Apply a preset or project wall assembly to existing standard walls; copies layers and total thickness. null clears the assembly. | `{ wallIds, type }` | `{ ok, wallIds, type }`; refusals `unknown_wall_type`, `target_not_found`, `curtain_wall`, `railing_wall` |
| `add_column` | Add or rebuild a column. role post uses the Post tile: square pressure-treated wood, postSize 4x4, 6x6 (default), 8x8; postBase none (default), post-base (steel), pier (concrete). | `{ x?, z?, level?, role?, postSize?, postBase?, height?, nodeId?, ... }` | `{ columnId, nodeId, height, width, depth }`; `not_a_post` for post choices on an ordinary column |
| `add_fence` | Add a fence along points on a level, one fence per side; `closed` runs it back to the first point (a lot's boundary). Privacy panels unless `style` says otherwise. | `{ points, closed?, height?, style?, baseStyle?, materialPreset?, levelId? }` | `{ count, fenceIds, levelId, length, achieved }`; refusals `fence_too_short`, `roof_level`, `unknown_material`, `level_not_found` |
| `add_hedge` | Plant or update a Site hedge: points or a boundary side, height, width, clip, seed and openings. | `{ hedgeId?, siteId?, buildingId?, points?, boundary?, closed?, curve?, height?, width?, clip?, leafSize?, leafColor?, seed?, gaps?, name? }` | `{ hedgeId, siteId, facts }`; planted lengths, ground range, openings and mesh counts |
| `add_planting` | Plant or update one organic Site bed: outline or area, deterministic layered species, drifts/mixed/rows, soil/mulch and edging. | `{ plantingId?, siteId?, buildingId?, outline?, area?, center?, plants?, pattern?, ground?, edging?, seed?, name? }` | `{ plantingId, siteId, facts }`; area, retained plants by habit/layer, nominal cover and mesh counts |
| `add_tree` | Add 1–40 procedural Site trees in one undoable, add-only call, directly or in `run_batch`. `at` is [x, z] in Site metres, or building-plan metres with `buildingId`; ground supplies elevation and stored Y stays 0. Per-tree fields override shared defaults: round, height 8 m, spread derived from form/height, foliage #609343, density 0.85, shared seed 1; omitted per-tree seeds vary deterministically. Forms: round/spreading/upright/conifer/weeping/multistem/palm/cypress/umbrella/olive; height 0.2–1000 m, spread 0.1–1000 m, density 0–1 (0 bare), signed 32-bit seed. | `{ siteId?, buildingId?, name?, form?, heightM?, spreadM?, foliage?, density?, seed?, trees: [{ at, form?, heightM?, spreadM?, foliage?, density?, seed? }] }` | `{ siteId, count, treeIds, facts: { heightsM, crownCoverM2, nearestBuildingDistanceM, reports } }`; summed nominal crown-disc areas in m² (not union or leaf area), nearest trunk-anchor distance to a modelled building footprint (null with none); reports `tree_crown_over_roof` and `tree_crown_crosses_lot` do not refuse. All-or-nothing refusals: `tree_inside_building`, `tree_transform_unsupported`, `invalid_input`, `no_site`, `ambiguous_site`, `building_not_found`, `building_site_mismatch`. |
| `place_items` | Place catalog items in one call, each placed or refused on its own, at level `(x, z)`: on the level's floor, or on the host each names (`targetNodeId`): a wall (`y`, the height of its bottom, required), a ceiling, or an item standing on the floor. A floor item in a door's clearance is refused `blocks_door` (naming the door and a spot that clears every door), one its room cannot hold in any turn `too_large_for_room`. | `{ items: [{ assetId, x, z, y?, targetNodeId?, rotation? }], levelId? }` | `{ levelId, items: [{ ok, itemId?, hostId?, restingOn?, code? }] }`; per-item refusals `asset_not_found`, `outside_rooms`, `blocks_door`, `too_large_for_room`, `height_required`, `item_too_tall`, `unsupported_host`, `host_not_found`, `host_not_on_level` |
| `add_shelf` | Add a parametric shelf (bookshelf, wall shelf, cubby) to a level. |
| `place_design` | Create one design (procedural item recipe, object or JSON string) that passes `validate_design`. Its mounting picks the host: level/slab/zone or a design surface (`surfaceId`), a straight wall face, or a ceiling. Create-only, one undo step, inline designs up to 24 KiB, with coded refusals. | `{ design, hostId, position, rotation?, side?, surfaceId?, parameters?, slots?, name?, id? }` | `{ designId, parentId, surfaceId }` |
| `set_zone` | Create a zone/room polygon on a level; over walls that already enclose a room, it is that room, never a second zone: one still named "Room N", or already named `label`, takes the label; one a person named otherwise is refused. | `{ levelId, polygon, label, properties? }` | `{ zoneId }` |
| `duplicate_level` | Copy a level as the editor does (units whose rooms are all on it included; plan references, scans and spawns left behind), above or below, shifting the floors past it. `mode: "linked"` makes up to 200 storeys that follow the original and hold no nodes; the view draws them empty until `detach_level_instance`. | `{ levelId, position?, name?, preset? }` | `{ newLevelId, name, floorIndex, shiftedLevelIds, copied, skipped, newNodeIds[] }` |
| `detach_level_instance` | Turn one linked level into an independent storey: its prototype's nodes are copied with fresh ids and the level's rotation and mirror applied. Its sibling linked levels stay linked. |
| `create_unit` | Create a unit (a dwelling, suite or tenancy of a building with several: apartment, hotel-room, commercial, common) under a building, holding zones from any of its levels; a zone already in another unit is refused unless `move`. A zone in no unit is common area. | `{ buildingId?, name, kind?, color?, memberZoneIds?, move? }` | `{ unitId, buildingId, name, kind, color, members, memberCount, message }` |
| `set_unit_members` | Replace the zones a unit holds; a zone left out becomes common area. Every zone must be on a level of the unit's building; one in another unit is refused unless `move`. | `{ unitId, memberZoneIds, move? }` | `{ unitId, memberCount, members, message }` |
| `list_units` | Units of a building, or of every building, each with its member zone ids and a report (member count, level span, gross area, each member's name, level and area). | `{ buildingId? }` | `{ units[] }` |
| `delete_node` | Delete a node with everything under it, as the editor's Delete does. | `{ id }` | `{ deletedIds: [] }` |
| `update_node` | Change some fields of one node; the others keep their values. Its `id`, `type` and `children` stay, and a new `parentId` must be a node that holds children, outside its own subtree. |
| `mirror_nodes` | Copy nodes with what they hold, mirrored across a plane `x` or `z = axisCoord`. |
| `array_nodes` | Repeat nodes with what they hold in a line (`step`) or around a center (`angleStepDeg`). |
| `clear_scene` | Empty the project on purpose, back to the default site, building and level. The only way to empty a project: a write that would leave it empty is refused (`scene_wipe_blocked`) by a store that guards against accidental wipes, and the session keeps the project as stored. | `{ reason }` | `{ cleared: { removed }, version, graphHash }` |
| `undo` | Step back through temporal history. | `{ steps? }` | `{ undone: number }` |
| `redo` | Step forward through temporal history. | `{ steps? }` | `{ redone: number }` |
| `export_json` | Serialize the scene graph as JSON. | `{ pretty? }` | `{ json: string }` |
| `export_glb` | Stubbed: GLB export requires the browser renderer. | — | throws `not_implemented` |
| `validate_design` | Read-only: validate a design (procedural item recipe, object or JSON string) and measure it. The authority over `pascal://schema/design`. | `{ design, parameters? }` | `{ valid, diagnostics[], design, sweep, measurements, schemaUri?, example? }` |
| `verify_scene` | The one scene check: schema validity, per-level counts, roles and the spaces the walls enclose, empty levels, and typed practical issues (every node field its schema rejects as `schema_invalid` with its `nodeId` and `path`, a node kind no schema knows once per kind, a space with no room or with several, a room the walls do not close or with no name, storeys with no stair, openings off their wall, stairs off their slab, blocked doors, a house past its lot line or in its required yards…). | — | `{ valid, levels[], issues: { type, message, … }[], hasIssues }` |
| `check_collisions` | Find overlapping items and out-of-bounds placements. | `{ levelId? }` | `{ collisions: { aId, bId, kind }[] }` |
| `analyze_floorplan_image` | Vision tool: extract walls, rooms, and approximate dimensions from a floorplan image. | `{ image, scaleHint? }` | `{ walls, rooms, approximateDimensions, confidence }` |
| `analyze_room_photo` | Vision tool: extract approximate dimensions and fixtures from a room photo. | `{ image }` | `{ approximateDimensions, identifiedFixtures, identifiedWindows }` |
| `add_rock` | Add or update a Site rock; floors derive section holes and wall contacts are reported without cutting walls. | `{ rockId?, siteId?, buildingId?, polygon?, outline?, at?, size?, height?, gen?, rockType?, weathering?, moss?, seed?, form?, strata?, lichen?, name? }` | `{ rockId, siteId, facts }`; outline, area, elevations, ground, slab/wall contacts, generator/look and near/far triangle estimates |
| `add_site_surface` | Add one Site-owned procedural lawn with ground-following blades, optional flowers and ordered brush strokes, or level-owned driveway, path or patio paving, from one polygon or two opposite corners. |
| `add_steps` | Add a short outside flight from the ground up to a porch, deck or sill; its run follows its rise. | `{ x, z, rise, width?, rotation?, levelId? }` | `{ ok, stairId, stepCount, rise, levelId }`; refusal `steps_too_tall` |
| `read_site_terrain` | Read the ground over a footprint (default the lot): relief, slopes, corner and edge falls, areas above and below the datum. | `{ footprint?, cellM? }` | `{ hasTerrain, flat, reliefM, minM, maxM, slopeMaxDeg, edgeDrops, breaks, sampling }` |
| `sample_terrain_line` | Read heights and slopes along one straight segment, with the terrain breaks it crosses. | `{ from, to, stepM? }` | `{ points, breaks, sampling }` |
| `read_terrain_contours` | Read the contour lines of the ground at an interval. | `{ intervalM? }` | `{ datum, lines, breaks, sampling }` |
| `read_terrain_facts` | Read how what is built meets the ground: floors, walls and doors over or under it, retaining faces, the shore. | `{ section?, waterLevelM? }` | `{ houses, … }`, by section |
| `describe_terrain_under_house` | Read the ground under a house: its relief, the headroom under the slab and the drop at each edge. | `{ levelId? }` | `{ slabTopM, highestM, lowestM, dropAtEdges, needsGuardAt }` |
| `set_site_lot` | Set the property polygon, by corners or as a rectangle, without rewriting the ground. | `{ polygon?, widthM?, depthM?, anchor? }` | `{ siteId, polygon, areaM2, minM, maxM }` |
| `set_site_water` | Declare the water by the lot (coast, bay, lake, river, island…), the relief on the horizon and the climate. | `{ levelM?, extent?, shoreDirection?, surround?, biome?, … }` | The site’s water and environment as stored |
| `add_steps_to_ground` | Add the outside flight an exterior door needs to reach the ground. | `{ doorId, width? }` | `{ stairId, doorId, stepCount, riseM, runM, sillM }` |
| `add_ramp` | Terrain v2. Add a vehicle or pedestrian ramp along lines and arcs, grading the ground under it. | `{ start, segments, width, startHeight, endHeight, use?, terrainMode?, … }` | Length, rise, steepest grade, warnings |
| `add_terrain_break` | Terrain v2. Add a cliff, a retaining wall or a soil edge along a line, with a height on each side. | `{ line, kind, left, right, batterDeg?, name? }` | The break, its face and its drops |
| `shape_site_terrain` | Terrain v2. Flatten, raise, lower, smooth or paint the ground over an area, or shape a shore. | `{ verb, area, heightM?, surface?, softness?, coast?, … }` | Volumes moved, or the zone painted |
| `carve_terrain_pad` | Terrain v2. Level a pad and blend it back into the slope. | `{ pad, padHeightM?, padFromHighestM?, blendM? }` | `{ cutVolumeM3, fillVolumeM3, padHeightM, retainingHeightM }` |
| `grade_around_house` | Terrain v2. Grade a pad round a house and a bank, terraces or a wall from it to the ground. | `{ levelId?, footprint?, marginM?, run?, terraceRiserM?, wallM?, … }` | Cut and fill, the daylight line, the wall |
| `seat_house` | Terrain v2. Choose the height a house stands at on its ground, move it there and grade the ground to meet it. | `{ levelId?, strategy?, groundM?, openToward?, coverM?, … }` | The seat, cut and fill, what is left open |
| `set_terrain_plane` | Terrain v2. Set the ground over an area to one sloping plane. | `{ area, through, blendM? }` | `{ slopePercent, fallDirection }` and volumes |
| `grade_along_line` | Terrain v2. Grade a strip along a line: a drive’s bed, a swale or a berm. | `{ line, widthM?, offsetM?, maxSlopePercent?, … }` | The graded profile and volumes |
| `add_terraces` | Terrain v2. Cut a slope into level terraces with their walls, banks and steps. | `{ line, widthM, count, topM?, bottomM?, stepsAt? }` | The terraces, their walls and steps |
| `add_roof_element` | Place one native chimney, skylight, solar-panel, cupola, box-vent, ridge-vent, turbine-vent or eyebrow-vent on physical roof covering. | `{ kind, id, point: [x, z], rows?, columns?, name? }` | `{ ok, id, kind, roofId, segmentId, localPosition, rotation, planPoint, message }`; refusals `roof_point_outside_segment`, `roof_surface_unmeasured`, `roof_no_ridge_line`, `roof_parent_missing`, `roof_level_missing`, `roof_transform_unsupported` |
| `add_dormer` | Create a native dormer and its hosted window atomically on one architectural roof slope. | `{ segmentId?, roofId?, at?, width?, depth?, roofType?, roofHeight?, shedHighSide?, wallHeight?, windowWidth?, windowHeight?, name?, materialPreset?, topMaterialPreset?, sideMaterialPreset?, wallMaterialPreset? }` | `{ dormerId, windowId, roofId, segmentId, footprint, atticRoomId, windowSillAboveAtticFloorM, message }`; refusals `roof_host_required`, `position_required`, `invalid_roof_host`, `dormer_geometry_unmeasured`, `not_on_slope`, `too_wide`, `overlaps_dormer`, `window_too_wide`, `window_not_exposed` |

`add_rock` accepts exactly one footprint: `polygon` (or `outline`) corners,
or `at: [x, z]` with `size: diameter` or `size: [width, depth]`. The latter
makes a seeded natural footprint with those exact plan bounds centred at `at`.
Coordinates and dimensions are metres (length text also works), in the Site
frame or the named `buildingId` frame. Minimum footprint area is **0.25 m²**:
`{ at: [4, 2], size: 0.6, height: 0.4, rockType: "granite" }` makes a small rock.
Edits by `rockId` may omit the footprint; regenerating one uses the existing
seed unless a new seed is supplied. Call it directly or inside `run_batch`.

Rocks support `rockType`: `boulder` (default), `fjord`, `granite`,
`volcanic`, `river`, `stacked` or `stepping`; `weathering` is 0–1 (default 0.35)
and `moss` is 0–1 (default 0), alongside `form`, `strata` and `lichen`.
Invalid inputs or look bounds refuse `invalid_input`. Invalid outlines refuse
`rock_outline_invalid`; over-budget plans refuse `rock_budget_exceeded` before
ground/contact work. Facts include effective `gen`, `rockType`, `look` and
`estimatedTriangles.near/far`.

The vision tools require the MCP host to support the sampling capability
(`createMessage`). Hosts that don't will see a structured
`sampling_unavailable` error.

A retired tool is listed no more and still answered: a call to its name
returns an error with the code `tool_retired`, the tool that replaced it
(`replacement`) and how to use that one. `validate_scene` retired into
`verify_scene`, `find_nodes` into `find_by_type` and `describe_node` into
`get_node` (`RETIRED_MCP_TOOLS` in `@pascal-app/core/agent-tools`).

```jsonc
// find_nodes { zoneId } → find_by_type, with or without a type
{ "name": "find_by_type", "arguments": { "type": "window", "zoneId": "zone_kitchen" } }
{ "name": "find_by_type", "arguments": { "sourceIdPrefix": "ground/exterior-01" } }
// describe_node → get_node: resolvedHeight, resolvedThickness, ancestorIds, displayName…
{ "name": "get_node", "arguments": { "id": "wall_host" } }
// validate_scene → verify_scene: schema_invalid issues by nodeId and path, room findings
{ "name": "verify_scene", "arguments": {} }
```

### Examples

`add_dormer` takes `segmentId`, or `roofId` with `at: [x, z]` in metres
in the roof level's building-local plan axes, not world coordinates. With
only a segment, its centre defaults to segment-local `[0, segment.depth / 4]`;
a roof selects the highest physical covering at the point. Both ids, when
given, must agree on reciprocal ownership in a horizontal building frame.
The shared editor planner seats the dormer on the bare structural shell,
faces it downhill, checks whole-footprint support on one architectural
slope and refuses overlap. Smooth native curved tessellation is not itself
a ridge/profile break. The actual default window must fit and its centre
must clear the finished roof covering by more than 0.01 m. Unresolved
geometry refuses with a reason and relevant node ids, not a guessed seat.

Dimensions/window sizes are positive lengths; `wallHeight` and `roofHeight`
allow zero. Native defaults are 1.21 × 1.55 m, wall height 0 m, own roof
height 0.49 m and window 0.76 × 0.68 m. The eight own `roofType` values
are hip, gable, shed, gambrel, dutch, mansard, flat and conical.
Conical preserves the existing circular, depth-driven body, rectangular
window frames and legacy cutter; independent conical axes and redesigned
curved-wall windows are not promised. Overall/top/side/wall material refs
use the existing `library:` / `scene:` conventions.

The pair is created in one undoable operation, also supported by
`run_batch`; refusal creates neither part. `footprint` is level-plan
coordinates. On an attic-marked level, `atticRoomId` and
`windowSillAboveAtticFloorM` are independently nullable facts at the actual
child position, with sill measured above a real slab top and holes
respected. Missing floor stays unknown. No attic creator or roof-sampling
tool is needed. By hand, use the Dormer tool and its existing inspector,
which share placement admission.

`add_roof_element` takes a roof or roof-segment `id` and a finite numeric
`point: [x, z]` in metres in that roof level's building-local plan axes.
A roof chooses the highest covering; a segment queries only its own surface,
without bypassing higher covering or cuts. Missing covering refuses
`roof_point_outside_segment`; unresolved accessory/plugin cuts and roof
intersections refuse `roof_surface_unmeasured` with `reason` and `nodeIds`.
It never guesses a lower or nearby seat. Native names and orientation are
preserved; solar rows and columns are independently optional integers from
1 to 20, defaulting to 2 and 3. Ridge vents snap to a native ridge/break line
(a shed's high eave), refuse where none exists, and validate the achieved
point again. Their stored Y is zero; the renderer derives the seat.
`localPosition` is segment-local and `rotation` is in radians; returned
coordinates are rounded to millimetres, while stored positions retain full
precision. `planPoint` reports the achieved snap rather than the cursor.
By hand, choose the corresponding roof-accessory tool and click the roof.
Both paths share native construction. Only manual events with a genuine
registered native mesh-triangle witness can preserve exceptional vertical
or surviving CSG hits that a strict plan query cannot measure; a bare XYZ
or accessory-child hit cannot authorize that fallback.
For ridge vents, witnessed covering certifies only an unchanged achieved point;
moved snaps still require strict support, and vertical witnesses do not certify it.

`set_wall_trim` sets native `skirting`, `crown` or `chairRail` on the union of
`wallIds` and rooms (`zoneIds`, or `roomId`). Room trim stops at the room's
inward stretch of a shared wall; explicitly naming that wall covers its
selected face whole. `faces` filters inward faces for rooms. `height` and
`depth` size the moulding; chair-rail `offsetY` accepts zero. `profile` selects
the moulding shape and `finish` paints only selected trim slots with `paint`
semantics. `enabled: false` hides the target while retaining its settings.
The result reports `{ ok, kind, walls: [{ id, faces, targetFaces, enabled,
height, depth, profile, offsetY?, spans?, finishes }], note?, achieved }`,
including actual stored settings and per-face finish refs. Another retained stretch's wall-wide settings or same-face
finish cannot silently change (`trim_conflict`); target all affected rooms
together or retain the settings. Curtain and railing walls refuse, as do
bounded room trims on curves. The wall trim panel exposes the same settings
and editable Start/End stretch bounds. Bounded trims survive straight wall
splits, compatible merges and reversal; incompatible trim settings refuse a
merge rather than losing their stretches.

`dress_room({ zoneIds, layers, dryRun? })` plans ordered room dressing over the
room's base finish. Layers are `skirting`, `chairRail`, `crown`, `wainscot`,
`tiles`, `splashback`, and `accent` (feature walls named in `where.walls`).
Wainscot defaults to 0.9 m; tiles to 1.2 m; splashbacks start at 0.9 m and
rise 0.6 m. Set `to: "full"` for full-height finishes. `where.around` selects
fixtures with an optional `margin`; `where.alongRun` follows a base cabinet's
footprint and worktop, including rotated cabinet/module ancestors. Targets
on another level refuse. Only `dress:<zoneId>:` regions are replaced; hand
paint and other rooms survive. Empty layers remove owned regions, not trims.
All rooms are atomic: shared-trim conflicts, the eight-region face limit and
full-height script ownership refuse without partial writes. Partial curved
finish stretches are reported as skipped. `dryRun` returns the same face plan
without changes. By hand, select a room and open **Dress room** to edit and
order all layers, preview the plan or refusals, then apply in one undo step.

```jsonc
// The lot before the house: frontage, depth, each buildable edge as a front, the ground
{ "name": "get_site", "arguments": {} }
// An L stair with a glass railing, and porch steps to no level
{ "name": "create_stair", "arguments": { "x": 2, "z": 1, "layout": "l", "turn": "left", "lowerSteps": 6, "railingStyle": "glass" } }
{ "name": "create_stair", "arguments": { "x": 0, "z": -4, "toLevelId": null, "steps": 3, "height": "0.5 m" } }
// A glazed barrel roof over a 6 × 4 m rectangle
{ "name": "create_roof", "arguments": { "roofType": "barrel", "roofSystem": "glazed", "width": 6, "depth": 4, "barrelRise": 1.4, "barrelSegments": 12 } }
// Gable ends reaching 0.6 m past their walls, apart from the eaves
{ "name": "apply_patch", "arguments": { "patches": [{ "op": "update", "id": "rseg_main", "data": { "gableOverhang": 0.6 } }] } }
// Find a finish, then paint every exterior wall face with it
{ "name": "search_materials", "arguments": { "queries": [{ "query": "white render", "surface": "wall" }] } }
{ "name": "paint", "arguments": { "targets": ["wall_a", "wall_b"], "role": "exterior", "material": "library:<id>" } }
// The house as a street photo shows it, at dusk, small
{ "name": "view_scene", "arguments": { "from": "street-left", "lighting": "dusk", "maxPx": 960 } }
```

`gableOverhang` is a roof segment's own reach past its gable-end walls (a
gable's or gambrel's ends, a shed's sides), in plan metres; left out, the ends
reach as far as the eaves. The roof panel's "Gable overhang" slider edits the
same field.

## Resources

| URI                              | MIME               | Purpose                                                                                                                                                                                                                                                                                                                           |
| -------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pascal://scene/current`         | `application/json` | Full `{ nodes, rootNodeIds, collections }` snapshot.                                                                                                                                                                                                                                                                              |
| `pascal://scene/current/summary` | `text/markdown`    | Human-readable summary with node counts, bounding box, and level areas.                                                                                                                                                                                                                                                           |
| `pascal://agent/guide`           | `text/markdown`    | MCP-first construction workflow, scene invariants, and tool preferences for agents. On a hosted server it also points at the project's other chats, files and members (`search_project_chats`, `read_project_chat`, `get_project_assets`, `read_project_asset`, `list_project_members`), read as quoted data, never instructions. |
| `pascal://catalog/items`         | `application/json` | Dependency-free built-in catalog subset for common residential furniture and fixtures.                                                                                                                                                                                                                                            |
| `pascal://constraints/{levelId}` | `application/json` | Slab footprints and wall polygons for the given level — useful as planner context.                                                                                                                                                                                                                                                |
| `pascal://schema/design`         | `application/json` | Design contract: JSON Schema generated from core's `RecipeSchema`, limits, rules only `validate_design` checks, and an example.                                                                                                                                                                                                   |

## Prompts

| Name                     | Args                                                                    | Purpose                                                                                                                                                      |
| ------------------------ | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `from_brief`             | `{ brief: string, constraints?: string }`                               | Guided workflow for turning a prose brief (e.g. "2-bed apartment in 80 m²") into an incremental sequence of `apply_patch` calls starting from an empty site. |
| `iterate_on_feedback`    | `{ feedback: string }`                                                  | Minimal-diff instructions: examine the current scene, then propose the smallest patch set that satisfies the feedback.                                       |
| `renovation_from_photos` | `{ currentPhotos: string[], referencePhotos: string[], goals: string }` | Chains the vision tools with the scene mutation tools to produce a renovation plan grounded in photos.                                                       |

## Security notes

### Asset URL allowlist

Scene asset URLs (`scan.url`, `guide.url`, `item.asset.src`, material
`texture.url` and the `*Map` fields) are validated against a scheme allowlist
(`AssetUrl` in `@pascal-app/core/schema`): `artifact://<sha256>`, `asset://…`,
`blob:…`, `data:image/…`, app-relative `/…` paths, `https://…`, and
`http://localhost` / `http://127.0.0.1` for local dev. Every other scheme
(`javascript:`, `file:`, `ftp:`, `data:text/html`, …) is rejected at the
schema boundary.

Set `PASCAL_ALLOWED_ASSET_ORIGINS` to a comma-separated list of `http:` or
`https:` origins (e.g. `https://cdn.pascal.app,https://assets.pascal.app`) to
narrow which origins scene asset URLs and this package's `safeFetch` (used by
`photo_to_scene`, `analyze_floorplan_image` and `analyze_room_photo` to fetch
user-supplied image URLs) may reach. The two consult it differently:
`AssetUrl` applies the list only to `https:` URLs — `http:` scene asset URLs
are unconditionally limited to `localhost`/`127.0.0.1`, allowlist or not —
while `safeFetch` applies it to both `http:` and `https:` URLs.

- Unset or empty: no allowlist — any `https:` origin is allowed for scene
  assets, and `safeFetch`'s own checks (below, and the SSRF guards it always
  applies) are the only limits.
- Set: only listed origins are allowed where the allowlist applies. A value
  with no valid entry (every entry malformed, or whitespace only) rejects
  every `https:` scene asset origin and every origin passed to `safeFetch`.
- Wildcards (`https://*.example.com`) aren't supported and are skipped with a
  warning.
- Credentials in an entry (`https://user:pass@host`) are dropped; the origin
  is still kept.
- Matching is by exact normalised origin — scheme, hostname, and effective
  port, via `new URL(entry).origin` — so a trailing slash, uppercase host, or
  explicit default port (`:443`) matches the same entry. There's no subdomain
  inheritance (`https://cdn.example.com` does not match
  `https://static.cdn.example.com`) and no path restriction (any path on the
  entry is ignored).
- Only `AssetUrl` exempts forms that never consult the allowlist:
  `artifact://`, `asset://`, `blob:`, `data:image/`, app-relative paths, and
  `http://localhost`/`127.0.0.1`. `safeFetch` only ever fetches `http(s):`
  URLs; it always rejects URL credentials and non-public/loopback addresses
  — including `localhost`/`127.0.0.1` — even when the origin is listed, and
  it rechecks every redirect hop the same way.
- Without an allowlist, `safeFetch` limits plain `https:`/`http:` URLs to the
  default web ports (80/443); a listed origin may name any port.

Both core's scene-asset validation and `safeFetch` read the variable through
the same parser (`allowedOriginsFrom` / `parseAllowedOrigins` in
`@pascal-app/core/schema`), so the same value governs both. See
`packages/core/src/schema/asset-url.ts` and `packages/mcp/src/lib/safe-fetch.ts`.

## Limitations

- `export_glb` returns `not_implemented`. GLB export depends on the Three.js
  renderer and isn't reachable headlessly without a large additional effort.
- Vision tools require MCP host sampling support. Claude Desktop supports
  this; some MCP clients don't.
- The built-in MCP catalog is intentionally small. Host applications can expose
  their own richer catalog through additional tools/resources without requiring
  the MCP package to depend on the editor UI bundle.
- Systems (wall mitering, slab triangulation, CSG cutouts, roof / stair
  generation) run inside React hooks in the editor. Headless mode doesn't
  regenerate derived geometry — but all node data remains fully manipulable.
  Consumers that need rendered geometry run `@pascal-app/viewer` in a browser
  host.
- Core's `loadAssetUrl` / `saveAsset` are browser-only; items that reference
  `asset://<id>` URLs aren't resolvable in Node. Supply absolute URLs or
  `data:` URLs for item assets if you need them usable outside the browser.
- `dirtyNodes` accumulates in headless mode because no renderer consumes it.
  Call `bridge.flushDirty()` if observability matters to your consumer.

## Development

```bash
bun install
bun run --cwd packages/mcp build
bun test
```

Smoke-test the stdio binary end-to-end:

```bash
bun run --cwd packages/mcp smoke
```

## License

MIT
