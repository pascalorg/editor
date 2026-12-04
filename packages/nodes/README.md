# @pascal-app/nodes

Built-in node definitions for the Pascal viewer and editor.

## Installation

```bash
npm install @pascal-app/core @pascal-app/viewer @pascal-app/editor @pascal-app/nodes
```

The full entry uses the editor and its Next.js and UI peers. Render-only hosts can omit
`@pascal-app/editor` (an optional peer) and Next.js. Install the remaining React and Three.js peers
reported by your package manager.

## Usage

Editor hosts load `builtinPlugin` once before mounting:

```typescript
import { loadPlugin } from '@pascal-app/core'
import { builtinPlugin } from '@pascal-app/nodes'

await loadPlugin(builtinPlugin)
```

The plugin registers the built-in schemas, renderers, geometry builders, tools, and systems. Hosts
can load additional plugins through the same `loadPlugin` API.

For a render-only host, use the same plugin contract with all built-in kinds:

```typescript
import { loadPlugin } from '@pascal-app/core'
import { renderPlugin } from '@pascal-app/nodes/render'

await loadPlugin(renderPlugin)
```

Load exactly one built-in entry per runtime. Both use the `pascal:core` plugin id and API version 1;
`renderPlugin` supplies schemas, geometry, renderers, systems, runtime interactions and the
read-only floor plan (`def.floorplan`), while `builtinPlugin` also supplies tools, inspectors, paint
and floor-plan editing (handles, drags, snapping).

See the
[`@pascal-app/viewer` quick start](https://github.com/pascalorg/editor/tree/main/packages/viewer#usage)
for bootstrap ordering in a React application.

## License

MIT

## Agent tools

The built-in plugin exports `builtinAgentTools` from `@pascal-app/nodes/agent-tools`
(zod-only contracts) and `builtinAgentOperations` from
`@pascal-app/nodes/agent-operations` (headless planners). The inspectors and
agents execute the same planners, and each edit applies in one undo step. A
refused edit changes nothing; each contract's description lists its refusal codes.

Kitchen:

- `kitchen_finish_run({ runId, action: 'align' | 'fill' })` aligns a run or closes
  50–150 mm wall gaps, including hosted-item support checks. Missing runs and
  unsupported hosted items return `cabinet_run_not_found` and
  `hosted_items_unsupported`.
- `kitchen_check_clearance({ nodeId })` returns an advisory opening warning for a
  run or module. It shares the registry notice used during placement, movement,
  and inspection. It checks conservative envelopes against visible floor objects
  and straight walls; curved walls and wall openings are not resolved.

Ductwork and plumbing keep connected collars joined:

- `duct_edit({ nodeId, action: 'resize' | 'offset', ... })` resizes a duct segment
  or same-profile branch (transitions where it stops; center alignment for
  connected runs), or offsets a straight horizontal run around an obstacle with
  four elbows while both endpoints stay fixed.
- `pipe_grade({ nodeId, action: 'grade' | 'endpoint' | 'elevation', ... })` sets a
  run's grade and flow direction, moves a path point while keeping each leg's
  grade (`detach` leaves the connected runs in place), or changes its elevation.
- `pipe_resize({ nodeId, diameter, scope? })` resizes a segment or same-size,
  same-material branch and inserts reducers at its size boundaries.
- `pipe_offset({ nodeId, from, to, offset })` adds four bends to a straight run,
  keeping both boundary collars fixed and the parallel sections at grade.
- `pipe_connect({ nodeId, portId, end, diameter? })` draws a pipe from an open
  waste or vent collar to a free endpoint, with a reducer when the size differs.

A host that installs the plugin registers its tools on its MCP server with
`registerOperationTool`, the shared tools' runner, under its own reviewed
annotations (see the MCP README's plugin tools). Load the plugin definitions into
the scene registry as usual: clearance queries read each installed kind's
floor-placement capability.

```ts
import { registerOperationTool } from '@pascal-app/mcp/tools/shared-tools'
import { builtinAgentOperations } from '@pascal-app/nodes/agent-operations'
import { builtinAgentTools } from '@pascal-app/nodes/agent-tools'

for (const contract of builtinAgentTools.tools) {
  registerOperationTool(server, operations, {
    contract,
    operation: builtinAgentOperations[contract.name],
    annotations: {
      readOnlyHint: contract.name === 'kitchen_check_clearance',
      destructiveHint: false,
      openWorldHint: false,
    },
  })
}
```

Hosted chat declares the same contracts and applies the same operation outcomes
through its shared executor. These tools run as `operation` tools, so they do not
need a browser executor or custom chat card. Hosts retain control of which tools
are offered. The generic MCP server does not install a node plugin implicitly.

## Plain geometry

`@pascal-app/nodes/geometry` builds transferable mesh parts without a viewer or
scene store. MEP, cabinet runs and modules, shelves, blocks and imported meshes
use these builders in the viewer and in headless export. A caller supplies
resolved dependencies to individual builders, or uses the scene provider:

```ts
import { createBuiltinGeometryBuilder } from '@pascal-app/nodes/geometry'
import { buildIfcExport } from '@pascal-app/ifc-converter/export'

const { ifc, summary } = buildIfcExport({
  nodes,
  materials,
  buildGeometry: createBuiltinGeometryBuilder(nodes),
})
```

The provider resolves cabinet neighbours, hosted modules and run hangers from
the supplied scene. It returns `undefined` for kinds outside this migration;
rendered meshes supplied to the exporter take precedence. The converter has no
runtime dependency on a node pack. Individual beam builders still require an
explicit resolved top elevation.

Headless export applies stored node and ancestor transforms. The provider does
not resolve the viewer's floor/terrain support lifts; hosts needing those visual
placements must resolve them separately or supply rendered meshes.

The viewer's `plainGeometryToObject3D` shares immutable geometry and material
instances while retaining separate source objects for picking, paint and
animation. Dispose its output with `disposeObject3DResources` so shared geometry
is released after its last source. Clone plain results before transferring
buffers still owned by another consumer.

The headless provider also builds roof shells and their separately painted/glazed segments,
stairs (including flight, landing, guardrail and handrail roles), and declarative procedural
items. Script compilation returns an owned `geometry` snapshot alongside its GLB. Pass these
snapshots by artifact hash as the provider's second argument; compilation stays in the host's
isolated worker, and export never executes a script:

```ts
const geometryByArtifact = new Map([[compiled.sha256, compiled.geometry!]])
const buildGeometry = createBuiltinGeometryBuilder(nodes, geometryByArtifact)
const result = buildIfcExport({ nodes, materials, buildGeometry })
```

A script snapshot preserves instance matrices and part groups; its shape is the evaluated rest
pose, with base material colors for IFC. Live textures, lights and animation clips remain in the
GLB. Skinned/morphed results need a pose evaluator and may omit `geometry`. A missing script
snapshot or catalog GLB is reported as missing geometry rather than running code during export.
Support placement from floor construction, raised slabs or terrain still requires a host-resolved
placement or rendered meshes; this provider currently uses stored node/ancestor placement.
