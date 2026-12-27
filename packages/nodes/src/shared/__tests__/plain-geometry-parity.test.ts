import { afterEach, expect, test } from 'bun:test'
import * as Core from '@pascal-app/core'
import { downspoutLink } from '@pascal-app/core'
import type { JsonValue, PlainGeometryResult } from '@pascal-app/core/geometry'
import { ProceduralItemNode, shelfRecipe } from '@pascal-app/core/procedural-items'
import { clearMaterialCache, getRoofSegmentBrushes } from '@pascal-app/viewer'
import * as ViewerGeometry from '@pascal-app/viewer/geometry'
import { Group, Matrix4, Mesh, type Object3D, Quaternion, Vector3 } from 'three'
import { beamBox, buildBeamGeometry } from '../../beam/geometry'
import { buildBoxVentGeometry } from '../../box-vent/geometry'
import { buildChimneyGeometry } from '../../chimney/geometry'
import { carveChimneyHoles } from '../../chimney/holes'
import { buildPlainChimneyGeometry } from '../../chimney/plain-geometry'
import { trimChimneyBodyAgainstRoof } from '../../chimney/roof-trim'
import { buildColumnDraft } from '../../column/plain-geometry'
import { buildCupolaGeometry } from '../../cupola/geometry'
import { resolveDoorGeometryDependenciesForNodes } from '../../door/plain-geometry'
import { buildDormerFallbackGeometry, generateDormerGeometry } from '../../dormer/csg-geometry'
import { buildDownspoutGeometry } from '../../downspout/geometry'
import { resolveDownspoutDependencies } from '../../downspout/plain-geometry'
import { computeDownspoutRouting } from '../../downspout/routing'
import { buildEyebrowVentGeometry } from '../../eyebrow-vent/geometry'
import { generateFenceSlotGeometries } from '../../fence/geometry-parts'
import { resolveFenceFeatureGeometryDependencies } from '../../fence-feature/plain-geometry'
import * as Nodes from '../../geometry'
import { buildGutterGeometry } from '../../gutter/geometry'
import { resolveGutterDependencies } from '../../gutter/plain-geometry'
import { buildPipeSegmentGeometry } from '../../pipe-segment/geometry'
import { buildRidgeVentGeometry } from '../../ridge-vent/geometry'
import { buildSlabGeometry } from '../../slab/geometry'
import { resolveSlabGeometryContext } from '../../slab/plain-geometry'
import { buildSolarPanelGeometry } from '../../solar-panel/geometry'
import { buildTurbineVentGeometry } from '../../turbine-vent/geometry'
import { buildPlainWallGeometry, buildWallPlainInput } from '../../wall/plain-geometry'
import { resolveWindowGeometryDependenciesForNodes } from '../../window/plain-geometry'
import { planRunHangers } from '../run-hangers'
import {
  expectBounds,
  expectParity,
  expectSharedInstances,
  expectTransferable,
  legacyGroup,
  measurePlain,
} from './plain-geometry'

type Input = { node: any; deps: any; detail: 'high' | 'low'; depsVersion: string }
type Patch = Record<string, unknown> | ((input: Input) => Input)
type Row = {
  name: string
  builder: (input: any) => PlainGeometryResult
  node: unknown
  deps?: unknown
  depsOf?: (node: never) => unknown
  /** The previous three.js geometry this plain output must reproduce. */
  legacy?: () => Object3D
  /** Golden counts measured from the previous geometry: [vertices, area, bounds]. */
  fixture?: [number, number, readonly number[]]
  /** Edits that keep the shape: geometryHash and part buffers must be reused. */
  same?: Patch[]
  /** Shape edits that must invalidate geometryHash. */
  differ?: Patch[]
  /** Near (high) detail draws more triangles than far (low) detail. */
  lod?: true
  check?: (result: PlainGeometryResult) => void
}

function inputOf(row: Row, patch?: Patch): Input {
  const node = patch && typeof patch === 'object' ? { ...(row.node as object), ...patch } : row.node
  const deps = row.depsOf ? row.depsOf(node as never) : (row.deps ?? {})
  const input: Input = { node, deps, detail: 'high', depsVersion: 't' }
  return typeof patch === 'function' ? patch(input) : input
}
const withDeps = (deps: Record<string, unknown>) => (i: Input) => ({
  ...i,
  deps: { ...i.deps, ...deps },
})
const triangles = (r: PlainGeometryResult) =>
  r.parts.reduce((sum, p) => sum + (p.indices?.length ?? p.positions.length / 3) / 3, 0)
const prefixes = (r: PlainGeometryResult) => new Set(r.parts.map((p) => p.partId.split(/[-:]/)[0]))
const square = (x: number, z: number, size: number): [number, number][] => [
  [x, z],
  [x + size, z],
  [x + size, z + size],
  [x, z + size],
]
const PATH: [number, number, number][] = [
  [0, 2, 0],
  [3, 2, 0],
  [3, 3, 2],
]

const rows: Row[] = []

// --- Fixture kinds: golden counts captured from the original builders.
const fixtureKinds = [
  [
    'duct-terminal',
    Nodes.buildPlainDuctTerminalGeometry,
    Core.DuctTerminalNode.parse({ path: PATH }),
    [244, 0.2560248004861833, [-0.15, -0.12, -0.0812, 0.15, 0.026686889785784908, 0.0812]],
  ],
  [
    'hvac-equipment',
    Nodes.buildPlainHvacEquipmentGeometry,
    Core.HvacEquipmentNode.parse({}),
    [2995, 8.986852647563765, [-0.4, 0, -0.355, 0.4, 1.22, 0.4046]],
  ],
  [
    'lineset',
    Nodes.buildPlainLinesetGeometry,
    Core.LinesetNode.parse({ path: PATH }),
    [
      1522,
      1.0812714933656884,
      [-0.0211125, 1.9788875, -0.0211125, 3.0211125, 3.0211125, 2.0211125],
    ],
  ],
  [
    'liquid-line',
    Nodes.buildPlainLiquidLineGeometry,
    Core.LiquidLineNode.parse({ path: PATH }),
    [
      761,
      0.15678902379289378,
      [-0.0047625, 1.9952375, -0.0047625, 3.0047625, 3.0047625, 2.0047625],
    ],
  ],
  [
    'pipe-fitting',
    Nodes.buildPlainPipeFittingGeometry,
    Core.PipeFittingNode.parse({}),
    [1649, 0.05037332200091818, [-0.0705, -0.0341757, -0.0341757, 0.0341757, 0.0341757, 0.0705]],
  ],
  [
    'pipe-trap',
    Nodes.buildPlainPipeTrapGeometry,
    Core.PipeTrapNode.parse({}),
    [1167, 0.07156731816558715, [-0.028448, -0.0254, -0.028448, 0.16256, 0.10668, 0.028448]],
  ],
  [
    'shelf',
    Nodes.buildPlainShelfGeometry,
    Core.ShelfNode.parse({}),
    [72, 1.7508799941790127, [-0.6, 0, -0.149, 0.6, 0.94, 0.149]],
  ],
  [
    'duct-fitting',
    Nodes.buildPlainDuctFittingGeometry,
    Core.DuctFittingNode.parse({}),
    [108, 0.9858235271531148, [-0.1978, -0.1216, -0.1978, 0.1978, 0.1216, 0.1978]],
  ],
  [
    'cabinet-module',
    Nodes.buildPlainCabinetGeometry,
    Core.CabinetModuleNode.parse({}),
    [408, 6.735018910740935, [-0.27, 0, -0.3, 0.27, 0.92, 0.3505]],
  ],
  [
    'pipe-segment',
    Nodes.buildPlainPipeSegmentGeometry,
    Core.PipeSegmentNode.parse({ path: PATH }),
    [569, 0.8512700416523917, [0, 1.971552, -0.028448, 3.028448, 3.0227185, 2.0113592]],
  ],
  [
    'duct-segment',
    Nodes.buildPlainDuctSegmentGeometry,
    Core.DuctSegmentNode.parse({ path: PATH }),
    [621, 2.643828739697301, [0, 1.9238, -0.0762, 3.0762, 3.06815536, 2.03407769]],
  ],
  [
    'imported-mesh',
    Nodes.buildPlainImportedMeshGeometry,
    Core.ImportedMeshNode.parse({
      primitives: [
        {
          positions: [0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1],
          indices: [0, 2, 1, 0, 3, 2],
          color: '#abcdef',
        },
      ],
    }),
    [4, 1, [0, 0, 0, 1, 0, 1]],
  ],
  [
    'procedural shelf recipe',
    Nodes.buildPlainProceduralGeometry,
    ProceduralItemNode.parse({ recipe: shelfRecipe }),
    [252, 11.336160321966702, [-0.6, 0, -0.2, 0.6, 1.8, 0.2]],
  ],
] as const
for (const [name, builder, node, fixture] of fixtureKinds)
  rows.push({ name, builder, node, fixture: fixture as Row['fixture'] })
const row = (name: string) => rows.find((r) => r.name === name)!
row('pipe-segment').same = [{ path: PATH.map(([x, y, z]) => [x + 10, y + 20, z + 30]) }]
row('procedural shelf recipe').same = [{ slots: { [shelfRecipe.slots[0]!.id]: '#ff0000' } }]
row('procedural shelf recipe').check = (r) =>
  expect(r.parts.every((part) => part.pickRanges?.length)).toBe(true)

const blockBase = Core.BlockNode.parse({})
rows.push({
  name: 'block',
  builder: Nodes.buildPlainBlockGeometry,
  node: {
    ...blockBase,
    topology: {
      ...blockBase.topology,
      faces: blockBase.topology.faces.map((face, i) => ({
        ...face,
        materialSlot: ['trim', 'accent'][i] ?? 'body',
      })),
    },
  },
  fixture: [36, 27.200000762939453, [-1, 0, -1, 1, 2.4, 1]],
  same: [
    {
      slots: { accent: '#f00', trim: '#0f0', body: '#00f' },
      slotNames: { accent: 'A', unused: 'U' },
    },
    { slots: { trim: '#111', body: '#222', accent: '#333' }, slotNames: { trim: 'Renamed' } },
  ],
})

const ductSegment = Core.DuctSegmentNode.parse({
  path: [
    [0, 2, 0],
    [4.2, 2, 0],
  ],
  ductMaterial: 'spiral',
  seamDetail: true,
})
rows.push({
  name: 'duct-segment spiral seams',
  builder: Nodes.buildPlainDuctSegmentGeometry,
  node: ductSegment,
  same: [
    { path: ductSegment.path.map(([x, y, z]) => [x + 10, y + 20, z + 30]) },
    { path: ductSegment.path.map(([x, y, z]) => [x + 3, y, z]) },
  ],
  check: (r) => expect(r.parts.some((p) => p.name?.includes('seam'))).toBe(true),
})

for (const segmentType of ['stair', 'landing'] as const)
  rows.push({
    name: `stair segment ${segmentType}`,
    builder: Nodes.buildPlainStairSegmentGeometry,
    node: Core.StairSegmentNode.parse({
      segmentType,
      width: 1.2,
      length: 3,
      height: segmentType === 'landing' ? 0 : 2.7,
      stepCount: 15,
    }),
    deps: { nodes: {} },
    fixture:
      segmentType === 'landing'
        ? [12, 7.200000286102295, [-0.6, 0, 0, 0.6, 0, 3]]
        : [372, 22.320000835061137, [-0.6, 0, 0, 0.6, 2.7, 3]],
  })

// Roof segments measure draw vertices (indexed) against the original merged roof.
for (const [roofType, drawVertices, area, bounds] of [
  ['gable', 696, 323.8859229407167, [-4.3098078, 0, -3.3348076, 4.3098078, 2.4052558, 3.3348076]],
  ['hip', 480, 303.37887432778786, [-4.3348074, 0, -3.3348076, 4.3348074, 2.4052558, 3.3348076]],
  ['shed', 618, 330.89765375704536, [-4.3098078, 0, -3.3098075, 4.3098078, 4.316174, 3.3348076]],
  ['flat', 537, 149.2039943697815, [-4.35, 0, -3.35, 4.35, 0.65, 3.35]],
  ['barrel', 864, 211.6418510801467, [-4.35, 0, -3.05, 4.35, 2, 3.05]],
] as const)
  rows.push({
    name: `roof segment ${roofType}`,
    builder: Nodes.buildPlainRoofSegmentGeometry,
    node: Core.RoofSegmentNode.parse({ roofType, width: 8, depth: 6, pitch: 30, wallHeight: 0.5 }),
    deps: { nodes: {}, cuts: {} },
    same: [{ topMaterialPreset: '#ff0000' }],
    check: (r) => {
      const m = measurePlain(r)
      expect(m.drawVertices).toBe(drawVertices)
      expect(m.area).toBeCloseTo(area, 6)
      expectBounds(m.bounds, bounds)
    },
  })

// --- Beam and pipe.
const beamLegacy = (node: Core.BeamNode) => () => {
  const box = beamBox(node, node.topElevation ?? 3)
  const group = new Group()
  if (box) {
    const mesh = new Mesh(buildBeamGeometry(node, box.size[0]))
    mesh.position.set(...box.position)
    mesh.rotation.y = box.rotationY
    group.add(mesh)
  }
  return group
}
for (const [name, params] of [
  ['beam', {}],
  ['beam three plies', { plies: 3 }],
  [
    'beam steel rotated and elevated',
    { material: 'steel', start: [3, 4], end: [6, 8], topElevation: 6 },
  ],
  ['beam zero length', { end: [0, 0] }],
] as const) {
  const node = Core.BeamNode.parse({ start: [0, 0], end: [4, 0], ...params })
  rows.push({
    name,
    builder: Nodes.buildPlainBeamGeometry,
    node,
    deps: { top: 3 },
    legacy: beamLegacy(node),
  })
}
row('beam').same = [
  { start: [10, 20], end: [10, 24], topElevation: 7, material: 'pressure-treated' },
]
row('beam').differ = [
  { width: 0.4 },
  { depth: 0.6 },
  { plies: 2 },
  { material: 'steel' },
  { end: [8, 0] },
  (i) => ({ ...i, detail: 'low' }),
]

const pipeLevel = Core.LevelNode.parse({ height: 3 })
const pipeCeiling = Core.CeilingNode.parse({
  parentId: pipeLevel.id,
  polygon: square(-2, -2, 7),
  height: 3,
})
const hungPipe = Core.PipeSegmentNode.parse({
  parentId: pipeLevel.id,
  path: [
    [0, 2, 0.5],
    [3, 2, 0.5],
  ],
  autoHangers: true,
})
const pipeNodes = Object.fromEntries(
  [pipeLevel, pipeCeiling, hungPipe].map((n) => [n.id, n]),
) as Record<Core.AnyNodeId, Core.AnyNode>
const hangers = planRunHangers(hungPipe, pipeNodes).map(({ center, anchor, direction }) => ({
  center: center.toArray(),
  anchor: anchor.toArray(),
  direction: direction.toArray(),
}))
rows.push({
  name: 'pipe-segment with scene-resolved hangers',
  builder: Nodes.buildPlainPipeSegmentGeometry,
  node: hungPipe,
  deps: { hangers },
  legacy: () =>
    buildPipeSegmentGeometry(hungPipe, {
      resolve: <N = Core.AnyNode>(id: Core.AnyNodeId) => pipeNodes[id] as N | undefined,
      children: [],
      siblings: [],
      parent: pipeLevel,
      sceneNodes: pipeNodes,
    }),
  same: [{ pipeMaterial: 'cast-iron', system: 'vent' }],
  differ: [
    { diameter: 4 * 0.0254 },
    {
      path: [
        [0, 2, 0.5],
        [5, 2, 0.5],
      ],
    },
    withDeps({
      hangers: hangers.map((h, i) =>
        i ? h : { ...h, anchor: [h.anchor[0], h.anchor[1] + 0.5, h.anchor[2]] },
      ),
    }),
  ],
  check: (r) => {
    expect(hangers.length).toBeGreaterThan(0)
    expect(r.materialSlots.map((slot) => slot.slotId)).toEqual(['body', 'hanger'])
  },
})

// --- Roof accessories against their legacy three.js builders.
const accessories = [
  [
    'box-vent',
    Core.BoxVentNode,
    Nodes.buildPlainBoxVentGeometry,
    buildBoxVentGeometry,
    { width: 0.65 },
    { slots: { body: '#246' } },
  ],
  [
    'eyebrow-vent',
    Core.EyebrowVentNode,
    Nodes.buildPlainEyebrowVentGeometry,
    buildEyebrowVentGeometry,
    { width: 0.8 },
    { slots: { hood: '#357' } },
  ],
  [
    'ridge-vent',
    Core.RidgeVentNode,
    Nodes.buildPlainRidgeVentGeometry,
    buildRidgeVentGeometry,
    { length: 4.5 },
    { slots: { surface: '#444' } },
  ],
  [
    'turbine-vent',
    Core.TurbineVentNode,
    Nodes.buildPlainTurbineVentGeometry,
    buildTurbineVentGeometry,
    { diameter: 0.5 },
    { slots: { base: '#555' } },
  ],
  [
    'cupola',
    Core.CupolaNode,
    Nodes.buildPlainCupolaGeometry,
    buildCupolaGeometry,
    { roofStyle: 'pyramid', finial: false },
    { slots: { roof: '#842' } },
  ],
] as const
for (const [name, schema, builder, legacy, shape, paint] of accessories) {
  const node = schema.parse({ roofSegmentId: 'rseg_w3' })
  rows.push({
    name,
    builder,
    node,
    legacy: () => legacyGroup((legacy as (n: unknown) => never)(node)),
    same: [{ ...paint, position: [2, 1, -1], rotation: 0.7 }],
    differ: [shape],
  })
}
for (const mountingType of ['flush', 'tilted'] as const) {
  const node = Core.SolarPanelNode.parse({
    roofSegmentId: 'rseg_w3',
    position: [1, 0.5, 1.2],
    rotation: 0.4,
    mountingType,
    tiltAngle: 25,
  })
  rows.push({
    name: `solar-panel ${mountingType}`,
    builder: Nodes.buildPlainSolarPanelGeometry,
    node,
    legacy: () => legacyGroup(buildSolarPanelGeometry(node)),
    same: [
      {
        position: [3, 1.1, -2],
        rotation: 2.1,
        materialPreset: '#444',
        panelMaterialPreset: '#112',
      },
    ],
    differ: [{ panelWidth: node.panelWidth + 0.5 }],
  })
}

const segment = Core.RoofSegmentNode.parse({
  parentId: 'roof_w3',
  width: 8,
  depth: 6,
  pitch: 30,
  wallHeight: 0.4,
  overhang: 0.4,
})
const chimney = Core.ChimneyNode.parse({
  parentId: segment.id,
  roofSegmentId: segment.id,
  position: [1, 0, 1],
  flueCount: 2,
  cricket: true,
})
rows.push({
  name: 'chimney carved and roof-trimmed',
  builder: buildPlainChimneyGeometry,
  node: chimney,
  deps: { segment: segment as unknown as JsonValue },
  legacy: () => {
    const raw = buildChimneyGeometry(chimney, segment)
    const carved = carveChimneyHoles(raw.body, raw.cap, raw.flues, chimney, segment)
    const brushes = getRoofSegmentBrushes(segment)
    const body = trimChimneyBodyAgainstRoof(carved.body, segment, chimney, brushes)
    for (const brush of [brushes.deckSlab, brushes.shinSlab, brushes.wallBrush, brushes.innerBrush])
      brush.geometry.dispose()
    return legacyGroup(body, carved.cap, carved.flues, raw.cricket, raw.bands)
  },
  same: [{ materialPreset: '#aa5544', topMaterialPreset: '#333333' }],
})

const gutterRoof = Core.RoofNode.parse({ position: [0, 3, 0] })
const gutterSegment = Core.RoofSegmentNode.parse({
  ...segment,
  id: undefined,
  parentId: gutterRoof.id,
})
const gutter = Core.GutterNode.parse({
  parentId: gutterSegment.id,
  roofSegmentId: gutterSegment.id,
  position: [0, 0, 3.4],
  length: 6,
  profile: 'k-style',
  outlets: [{ id: 'out_1', offset: 1.2, diameter: 0.08 }],
})
const downspout = Core.DownspoutNode.parse({
  parentId: gutterSegment.id,
  roofSegmentId: gutterSegment.id,
  links: [downspoutLink(gutter.id, 'out_1')],
  length: 3.2,
})
gutterRoof.children = [gutterSegment.id]
gutterSegment.children = [gutter.id, downspout.id]
const gutterNodes = Object.fromEntries(
  [gutterRoof, gutterSegment, gutter, downspout].map((n) => [n.id, n]),
)
const gutterDeps = resolveGutterDependencies(gutter, gutterNodes)
rows.push({
  name: 'gutter',
  builder: Nodes.buildPlainGutterGeometry,
  node: gutter,
  deps: gutterDeps,
  legacy: () => legacyGroup(buildGutterGeometry(gutter, gutterDeps.mitres)),
  same: [{ slots: { gutter: '#112233' }, position: [3, 0, 3.4] }],
})
rows.push({
  name: 'downspout',
  builder: Nodes.buildPlainDownspoutGeometry,
  node: downspout,
  deps: resolveDownspoutDependencies(downspout, gutterNodes),
  legacy: () =>
    legacyGroup(
      buildDownspoutGeometry(downspout, computeDownspoutRouting(gutter, gutterSegment, 'out_1')),
    ),
  same: [{ slots: { surface: '#334455' } }],
})

const dormer = Core.DormerNode.parse({
  parentId: segment.id,
  roofSegmentId: segment.id,
  position: [0, 0.8, 1.5],
  width: 2.2,
  depth: 2,
  height: 1.6,
})
const dormerWindow = Core.WindowNode.parse({
  parentId: dormer.id,
  dormerId: dormer.id,
  dormerFace: 'front',
  position: [0, 0.9, 0],
  width: 0.9,
  height: 1,
})
dormer.children = [dormerWindow.id]
rows.push({
  name: 'dormer CSG with hosted window',
  builder: Nodes.buildPlainDormerGeometry,
  node: dormer,
  deps: {
    segment: segment as unknown as JsonValue,
    windows: [dormerWindow as unknown as JsonValue],
  },
  legacy: () => legacyGroup(generateDormerGeometry(dormer, segment, [dormerWindow])),
  same: [{ wallMaterialPreset: '#998877', topMaterialPreset: '#222222' }],
  differ: [(i) => ({ ...i, detail: 'low' })],
})
rows.push({
  name: 'dormer low-detail fallback',
  builder: (i) => Nodes.buildPlainDormerGeometry({ ...i, detail: 'low' }),
  node: dormer,
  deps: { segment: segment as unknown as JsonValue },
  legacy: () => legacyGroup(buildDormerFallbackGeometry(dormer)),
})

// --- Fence: body with lift, and a gate whose leaves pivot on their hinges.
const fenceLevel = Core.LevelNode.parse({})
const fence = Core.FenceNode.parse({
  parentId: fenceLevel.id,
  start: [0, 0],
  end: [4, 0],
  style: 'picket',
  height: 1.6,
})
const fenceSlots = (node: Core.FenceNode, mode: 'body' | 'features', leaves?: unknown[]) => {
  const inner = new Group()
  const slots = generateFenceSlotGeometries(
    node,
    undefined,
    mode,
    undefined,
    undefined,
    leaves as never,
  )
  for (const geometry of Object.values(slots))
    if (geometry.getAttribute('position')) inner.add(new Mesh(geometry))
    else geometry.dispose()
  return inner
}
rows.push({
  name: 'fence body lifted',
  builder: Nodes.buildPlainFenceGeometry,
  node: fence,
  deps: { mode: 'body', lift: 0.4, features: [] },
  legacy: () => {
    const inner = fenceSlots(fence, 'body')
    inner.position.y = 0.4
    return new Group().add(inner)
  },
  same: [
    (i) => ({
      ...i,
      node: { ...fence, start: [10, 5], end: [10, 9], slots: { posts: '#443322' } },
      deps: { ...i.deps, lift: 1.75 },
    }),
  ],
})
const gate = Core.FenceGateNode.parse({ parentId: fence.id, center: 2, width: 1.1, openAngle: 35 })
const gateCtx: Core.GeometryContext = {
  resolve: (id) => (id === fence.id ? fence : id === gate.id ? gate : undefined) as never,
  parent: fence,
  children: [],
  siblings: [],
}
rows.push({
  name: 'fence gate leaves (pick box stripped)',
  builder: (i) => {
    const result = Nodes.buildPlainFenceFeatureGeometry(i)
    return { ...result, parts: result.parts.filter((p) => p.metadata?.pascalExport !== 'strip') }
  },
  node: gate,
  depsOf: () => resolveFenceFeatureGeometryDependencies(gate, gateCtx),
  legacy: () => {
    const leaves: {
      geometry: import('three').BufferGeometry
      hinge: { x: number; z: number }
      rotationY: number
    }[] = []
    const inner = fenceSlots(
      { ...fence, features: [Core.fenceFeatureData(gate)] },
      'features',
      leaves,
    )
    for (const leaf of leaves) {
      const pivot = new Group()
      pivot.position.set(leaf.hinge.x, 0, leaf.hinge.z)
      pivot.rotation.y = leaf.rotationY
      const mesh = new Mesh(leaf.geometry)
      mesh.position.set(-leaf.hinge.x, 0, -leaf.hinge.z)
      inner.add(pivot.add(mesh))
    }
    return new Group().add(inner)
  },
})

// --- Wall-hosted openings against their three.js drafts.
const host = (kind: 'door' | 'window') => {
  const level = Core.LevelNode.parse({})
  const wall = Core.WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [6, 0],
    thickness: 0.2,
  })
  return (opening: { id: string }) => {
    const node = { ...opening, parentId: wall.id } as never
    const nodes = { [level.id]: level, [wall.id]: wall, [opening.id]: node }
    return kind === 'door'
      ? resolveDoorGeometryDependenciesForNodes(node, nodes)
      : resolveWindowGeometryDependenciesForNodes(node, nodes)
  }
}
const doorDeps = host('door')
const doorCases: [string, Record<string, unknown>][] = [
  [
    'hinged open, closer, casing',
    {
      swingAngle: Math.PI / 3,
      doorCloser: true,
      casingFaceA: true,
      casingFaceB: true,
      casingWidth: 0.08,
    },
  ],
  ['double open', { doorType: 'double', width: 1.6, swingAngle: Math.PI / 4 }],
  [
    'french with sidelights and transom',
    {
      doorType: 'french',
      width: 1.5,
      sidelightLeft: 0.35,
      sidelightRight: 0.35,
      transomHeight: 0.4,
    },
  ],
  ['pocket half open', { doorType: 'pocket', operationState: 0.5 }],
  [
    'garage sectional',
    { doorType: 'garage-sectional', width: 2.6, height: 2.2, operationState: 0.35 },
  ],
  [
    'arched passage opening with casing',
    {
      openingKind: 'opening',
      openingShape: 'arch',
      archHeight: 0.35,
      width: 1.2,
      casingFaceA: true,
      casingFaceB: true,
    },
  ],
]
for (const [label, overrides] of doorCases) {
  const node = Core.DoorNode.parse({
    position: [3, 1.05, 0],
    width: 0.9,
    height: 2.1,
    ...overrides,
  })
  rows.push({
    name: `door ${label}`,
    builder: ViewerGeometry.buildPlainDoorGeometry,
    node,
    depsOf: doorDeps,
    legacy: () => ViewerGeometry.buildDoorDraft(node, doorDeps(node)),
  })
}
const glassSegment = {
  type: 'glass',
  heightRatio: 0.6,
  columnRatios: [1],
  dividerThickness: 0.03,
  panelDepth: 0.01,
  panelInset: 0.04,
}
rows.push({
  name: 'door hash',
  builder: ViewerGeometry.buildPlainDoorGeometry,
  node: Core.DoorNode.parse({
    doorType: 'hinged',
    width: 0.9,
    height: 2.1,
    position: [1, 1.05, 0],
  }),
  depsOf: doorDeps,
  same: [
    {
      position: [5.5, 1.2, -3],
      rotation: [0, 1.5, 0],
      name: 'Entry',
      visible: false,
      slots: { panel: 'library:preset-wood' },
    },
  ],
  differ: [
    { width: 1 },
    { height: 2.3 },
    { doorType: 'double' },
    { segments: [glassSegment, { ...glassSegment, type: 'panel', heightRatio: 0.4 }] },
    { swingDirection: 'outward' },
    { hingesSide: 'right' },
    { swingAngle: 0.5 },
    { frameDepth: 0.14 },
    { frameThickness: 0.08 },
    { openingShape: 'arch', archHeight: 0.3 },
    { threshold: false },
    { doorCloser: true },
    { panicBar: true },
    { handleStyle: 'knob' },
    { casingFaceA: true, casingWidth: 0.08 },
    { sidelightLeft: 0.3 },
    { transomHeight: 0.35 },
    { openingKind: 'opening' },
    withDeps({ wallThickness: 0.35 }),
  ],
})
const windowDeps = host('window')
const windowCases: [string, Record<string, unknown>][] = [
  [
    'fixed 3x2 grid, casing, stool',
    {
      width: 1.6,
      columnRatios: [1, 2, 1],
      rowRatios: [1, 1],
      casingFaceA: true,
      casingFaceB: true,
      sillInterior: true,
    },
  ],
  [
    'french casement arch open',
    {
      windowType: 'casement',
      casementStyle: 'french',
      openingShape: 'arch',
      archHeight: 0.3,
      width: 1.4,
      height: 1.6,
      operationState: 0.4,
    },
  ],
  ['double-hung open', { windowType: 'double-hung', width: 1, height: 1.6, operationState: 0.4 }],
  ['bay', { windowType: 'bay', width: 2.2, height: 1.5 }],
  ['bifold shutters', { width: 1.8, height: 1.3, shutters: 'louvered', shutterOpen: 0.5 }],
  [
    'roller shutter box half-open',
    { windowType: 'casement', rollerShutter: 'box', rollerShutterOpen: 0.5 },
  ],
  [
    'cased passage opening',
    { openingKind: 'opening', height: 1.2, casingFaceA: true, casingFaceB: true },
  ],
]
for (const [label, overrides] of windowCases) {
  const node = Core.WindowNode.parse({
    position: [3, 1.5, 0],
    windowType: 'fixed',
    width: 1.2,
    height: 1.4,
    ...overrides,
  })
  rows.push({
    name: `window ${label}`,
    builder: ViewerGeometry.buildPlainWindowGeometry,
    node,
    depsOf: windowDeps,
    legacy: () => ViewerGeometry.buildWindowDraft(node, windowDeps(node) as never),
  })
}
rows.push({
  name: 'window hash',
  builder: ViewerGeometry.buildPlainWindowGeometry,
  node: Core.WindowNode.parse({
    position: [2, 1.4, 0],
    windowType: 'casement',
    width: 1.2,
    height: 1.4,
  }),
  depsOf: windowDeps,
  same: [
    {
      position: [4.2, 1.8, 0],
      name: 'Living',
      visible: false,
      slots: { frame: '#234', sill: '#555' },
    },
  ],
  differ: [
    { width: 1.5 },
    { height: 1.6 },
    { windowType: 'double-hung' },
    { casementStyle: 'french' },
    { openingShape: 'arch', archHeight: 0.3 },
    { frameThickness: 0.08 },
    { frameDepth: 0.14 },
    { sill: false },
    { sillInterior: true },
    { sashGrid: true, columnRatios: [1, 1], rowRatios: [1, 1] },
    { windowHandle: false },
    { operationState: 0.5 },
    { shutters: 'panel' },
    { rollerShutter: 'box', rollerShutterOpen: 0.5 },
    { casingFaceA: true },
    { openingKind: 'opening' },
    withDeps({ wallThickness: 0.32 }),
  ],
})

// --- Column: every preset plus carved and braced variants against the draft.
const columnCases: [string, Core.ColumnNode][] = [
  ...Object.entries(Core.COLUMN_PRESETS).map(
    ([name, preset]) => [name, Core.ColumnNode.parse(preset)] as [string, Core.ColumnNode],
  ),
  [
    'fluted ionic with carvings',
    Core.ColumnNode.parse({
      crossSection: 'round',
      baseStyle: 'ribbed-lotus',
      capitalStyle: 'ionic-volute',
      shaftDetail: 'fluted',
      fluteCount: 16,
      carvingPlacement: 'all',
      baseCarvingLevel: 2,
      capitalCarvingLevel: 2,
      capitalBandCount: 2,
      lowerBandEnabled: true,
      ringCount: 4,
    }),
  ],
  ...(['a-frame', 'tripod', 'box-frame'] as const).map(
    (supportStyle) =>
      [
        `support ${supportStyle}`,
        Core.ColumnNode.parse({
          supportStyle,
          braceBottomSpread: 1.5,
          braceTopSpread: 1,
          braceWidth: 0.14,
          braceDepth: 0.14,
        }),
      ] as [string, Core.ColumnNode],
  ),
]
for (const [label, node] of columnCases)
  rows.push({
    name: `column ${label}`,
    builder: Nodes.buildPlainColumnGeometry,
    node,
    legacy: () => buildColumnDraft(node),
  })
rows.push({
  name: 'column hash',
  builder: Nodes.buildPlainColumnGeometry,
  node: Core.ColumnNode.parse({
    crossSection: 'square',
    width: 0.35,
    depth: 0.35,
    height: 3,
    baseStyle: 'simple-square',
    capitalStyle: 'simple-slab',
    position: [1, 0, 2],
  }),
  same: [
    {
      position: [10, 3, -4],
      rotation: Math.PI / 3,
      name: 'Porch',
      visible: false,
      slots: { shaft: '#456' },
      materialPreset: 'library:metal-steel',
    },
  ],
  differ: [
    { height: 3.5 },
    { width: 0.45 },
    { depth: 0.5 },
    { crossSection: 'round' },
    { baseStyle: 'stepped-square' },
    { baseHeight: 0.5 },
    { capitalStyle: 'doric' },
    { capitalHeight: 0.45 },
    { capitalBandCount: 4 },
    { shaftProfile: 'tapered', shaftTaper: 0.25 },
    { shaftDetail: 'panelled', panelCount: 3 },
    { ringCount: 3 },
    { edgeSoftness: 0 },
    { supportStyle: 'a-frame' },
  ],
})

// --- Slab, ceiling, wall.
const slab = Core.SlabNode.parse({
  polygon: square(0, 0, 5),
  holes: [square(1.5, 1.5, 1.5)],
  elevation: 0.2,
  thickness: 0.15,
})
rows.push({
  name: 'slab with hole',
  builder: Nodes.buildPlainSlabGeometry,
  node: slab,
  legacy: () => legacyGroup(ViewerGeometry.generateSlabGeometry(slab, {})),
  same: [
    {
      name: 'Kitchen',
      visible: false,
      slots: { surface: '#345', side: '#678' },
      materialPreset: 'library:concrete-raw',
    },
  ],
  differ: [
    { polygon: square(0, 0, 6) },
    { holes: [square(1, 1, 1)] },
    { elevation: 0.25 },
    { thickness: 0.25 },
    { recessed: true, recessedRimElevation: 0.5 },
    { railing: [{ start: [0, 0], end: [5, 0] }] },
  ],
})
// Regression: a 5 mm slab collapsed its thickness in headless export.
const thinLevel = Core.LevelNode.parse({})
const thinSlab = Core.SlabNode.parse({
  parentId: thinLevel.id,
  polygon: [
    [5.00567, -8.37743],
    [5.63429, -7.74882],
    [5.86777, -7.9823],
    [5.23915, -8.61092],
  ],
  elevation: 0.005,
  thickness: 0.005,
})
thinLevel.children = [thinSlab.id]
const thinNodes = { [thinLevel.id]: thinLevel, [thinSlab.id]: thinSlab }
rows.push({
  name: 'slab 5 mm thick (headless vs live)',
  builder: () => Nodes.createBuiltinGeometryBuilder(thinNodes)(thinSlab)!,
  node: thinSlab,
  legacy: () =>
    buildSlabGeometry(thinSlab, resolveSlabGeometryContext(thinSlab, thinNodes), 'solid', false),
  check: (r) => {
    expect(triangles(r)).toBe(12)
    expect([r.bounds[1], r.bounds[4]]).toEqual([expect.closeTo(0, 6), expect.closeTo(0.005, 6)])
  },
})

const ceiling = Core.CeilingNode.parse({
  polygon: square(0, 0, 6),
  holes: [square(1, 1, 1.5)],
  height: 2.8,
})
const extraHoles = [square(3.5, 3.5, 1)]
rows.push({
  name: 'ceiling with holes and extra holes',
  builder: ViewerGeometry.buildPlainCeilingGeometry,
  node: ceiling,
  deps: { extraHoles },
  legacy: () => legacyGroup(ViewerGeometry.generateCeilingGeometry(ceiling, extraHoles)),
  same: [{ height: 3.2, name: 'Painted', visible: false, slots: { surface: '#123' } }],
  differ: [
    { polygon: square(0, 0, 5) },
    { holes: [square(2.5, 2.5, 1)] },
    withDeps({ extraHoles: [square(2.5, 2.5, 0.5)] }),
  ],
  check: (r) =>
    expect([r.parts.length, r.parts[0]!.side, r.parts[0]!.surfaceRole]).toEqual([
      1,
      'back',
      'ceiling',
    ]),
})

const wallLevel = Core.LevelNode.parse({ height: 2.8 })
const wallA = Core.WallNode.parse({
  parentId: wallLevel.id,
  start: [0, 0],
  end: [6, 0],
  height: 2.8,
  thickness: 0.2,
})
const wallB = Core.WallNode.parse({
  parentId: wallLevel.id,
  start: [6, 0],
  end: [6, 5],
  height: 2.8,
  thickness: 0.2,
})
const wallDoor = Core.DoorNode.parse({
  parentId: wallA.id,
  wallId: wallA.id,
  position: [1.5, 1.05, 0],
  width: 0.9,
  height: 2.1,
})
const wallWindow = Core.WindowNode.parse({
  parentId: wallA.id,
  wallId: wallA.id,
  position: [4.2, 1.5, 0],
  width: 1.2,
  height: 1.1,
})
Core.initializeWallLayout([wallA, wallB, wallDoor, wallWindow])
wallA.children = [wallDoor.id, wallWindow.id]
wallLevel.children = [wallA.id, wallB.id]
const wallNodes = Object.fromEntries(
  [wallLevel, wallA, wallB, wallDoor, wallWindow].map((n) => [n.id, n]),
) as Record<Core.AnyNodeId, Core.AnyNode>
const wallBuilder = (i: Input) =>
  buildPlainWallGeometry(buildWallPlainInput(i.node, { ...i.deps, [i.node.id]: i.node }))
rows.push({
  name: 'wall mitered with door and window cuts',
  builder: wallBuilder,
  node: wallA,
  deps: wallNodes,
  legacy: () => {
    const raw = ViewerGeometry.generateExtrudedWall(
      wallA,
      [wallDoor, wallWindow],
      Core.calculateLevelMiters([wallA, wallB]),
      0,
      0,
      [{ start: 0, end: 1, elevation: 0 }],
      2.8,
      undefined,
      undefined,
      undefined,
      wallNodes,
    )
    const matrix = new Matrix4().compose(
      new Vector3(0, 0, 0),
      new Quaternion().setFromAxisAngle(ViewerGeometry.WALL_UV_Y_AXIS, 0),
      ViewerGeometry.WALL_UV_UNIT_SCALE,
    )
    return legacyGroup(ViewerGeometry.applyWorldPlanarWallUVs(raw, matrix))
  },
})
const soloWall = Core.WallNode.parse({
  parentId: wallLevel.id,
  start: [0, 0],
  end: [5, 0],
  height: 2.8,
  thickness: 0.2,
})
const soloLevel = { ...wallLevel, children: [soloWall.id] }
const cutout = Core.WindowNode.parse({
  parentId: soloWall.id,
  wallId: soloWall.id,
  position: [2.5, 1.4, 0],
  width: 1.2,
  height: 1,
})
const neighbour = Core.WallNode.parse({
  parentId: wallLevel.id,
  start: [5, 0],
  end: [5, 4],
  height: 2.8,
  thickness: 0.2,
})
rows.push({
  name: 'wall hash',
  builder: wallBuilder,
  node: soloWall,
  deps: { [soloLevel.id]: soloLevel },
  same: [
    {
      name: 'Renamed',
      visible: false,
      slots: { a: 'library:preset-brick' },
      frontSide: 'exterior',
      backSide: 'interior',
    },
  ],
  differ: [
    { thickness: 0.35 },
    { curveOffset: 0.6 },
    (i) => ({
      ...i,
      node: { ...i.node, children: [cutout.id] },
      deps: { ...i.deps, [cutout.id]: cutout },
    }),
    (i) => {
      const host = { ...soloWall }
      Core.initializeWallLayout([host, neighbour])
      return {
        ...i,
        node: host,
        deps: {
          ...i.deps,
          [soloLevel.id]: { ...soloLevel, children: [host.id, neighbour.id] },
          [neighbour.id]: neighbour,
        },
      }
    },
  ],
})

// --- Site, vertical transport, canopies and skylights: LOD and shape identity.
const outline = square(0, 0, 4)
rows.push(
  {
    name: 'hedge',
    builder: Nodes.buildPlainHedgeGeometry,
    node: Core.HedgeNode.parse({
      path: [
        [0, 0],
        [4, 0],
      ],
      height: 1.5,
      width: 0.8,
      clip: 0.9,
    }),
    lod: true,
    same: [{ leafColor: '#7a9e45' }],
    check: (r) => expect(r.bounds[4]).toBeGreaterThan(1.3),
  },
  {
    name: 'lawn',
    builder: Nodes.buildPlainLawnGeometry,
    node: Core.LawnNode.parse({ outline, color: '#5a7f34' }),
    same: [{ color: '#3a6220' }],
    check: (r) => {
      expect(r.parts.length).toBe(1)
      expectBounds(
        [0, 2, 3, 5].map((i) => r.bounds[i]!),
        [0, 0, 4, 4],
        4,
      )
      expect(r.materialSlots[0]?.default?.color).toBe('#5a7f34')
    },
  },
  {
    name: 'rock',
    builder: Nodes.buildPlainRockGeometry,
    node: Core.RockNode.parse({
      polygon: square(-1.5, -1.2, 2.6),
      height: 2.2,
      seed: 7,
    }),
    lod: true,
    same: [{ moss: 0.9, lichen: 0.8 }],
  },
  {
    name: 'tree',
    builder: Nodes.buildPlainTreeGeometry,
    node: Core.TreeNode.parse({ form: 'round', heightM: 7, density: 0.85, seed: 12 }),
    deps: { groundY: 0 },
    lod: true,
    same: [
      (i) => ({
        ...i,
        node: { ...i.node, position: [12, 0, -8], foliage: '#a84b2c' },
        deps: { groundY: 2.5 },
      }),
    ],
    check: (r) => expect(r.parts.map((p) => p.materialSlot)).toEqual(['bark', 'foliage']),
  },
  {
    name: 'planting',
    builder: Nodes.buildPlainPlantingGeometry,
    node: Core.PlantingNode.parse({
      outline,
      ground: 'mulch',
      edging: 'steel',
      plants: [{ habit: 'mound', height: 0.8, spread: 0.7, spacing: 0.5, leafColor: '#365b2c' }],
    }),
    lod: true,
    same: [
      (i) => ({
        ...i,
        node: { ...i.node, plants: [{ ...i.node.plants[0], leafColor: '#7a9e45' }] },
      }),
    ],
    check: (r) => expect(new Set(r.parts.map((p) => p.materialSlot))).toContain('ground'),
  },
  {
    name: 'elevator',
    builder: Nodes.buildPlainElevatorGeometry,
    node: Core.ElevatorNode.parse({
      shaftStyle: 'glass',
      doorStyle: 'single-left',
      doorPanelStyle: 'segmented-panel',
    }),
    same: [
      { position: [5, 0, -2], rotation: Math.PI / 2, slots: { shaft: '#456', doors: '#123' } },
    ],
    check: (r) => expect(r.parts.find((p) => p.materialSlot === 'glass')?.occluder).toBe(false),
  },
  {
    name: 'lean-to from a bare canopy node',
    builder: Nodes.buildPlainLeanToExtensionGeometry,
    node: Core.LeanToExtensionNode.parse({
      span: 4,
      projection: 2.5,
      highEdgeHeight: 2.8,
      pitch: 10,
      gutterEnabled: true,
      downspoutEnabled: true,
    }),
    same: [{ position: [3, 0, -2], rotation: [0, 1.2, 0] }],
    check: (r) => {
      expect(prefixes(r)).toEqual(new Set(['frame', 'roof', 'post', 'gutter', 'downspout']))
      expect(r.bounds[3] - r.bounds[0]).toBeGreaterThan(3.8)
    },
  },
)
for (const skylightType of ['flat', 'walk-on', 'lantern', 'opening', 'sliding'] as const) {
  const preset = Core.SKYLIGHT_TYPE_PRESETS[skylightType]
  rows.push({
    name: `skylight ${skylightType}`,
    builder: Nodes.buildPlainSkylightGeometry,
    node: Core.SkylightNode.parse({ ...preset, skylightType, motorHousing: true }),
    same:
      skylightType === 'flat'
        ? [
            {
              position: [3, 2, -1],
              rotation: 0.7,
              materialPreset: 'library:dark-metal',
              glassMaterialPreset: 'library:tinted-glass',
            },
          ]
        : [],
    differ: skylightType === 'opening' ? [{ operationState: 1 - preset.operationState }] : [],
    check: (r) => {
      expect(r.parts.map((p) => p.materialSlot).sort()).toEqual(['frame', 'glass'])
      const glass = r.parts.find((p) => p.materialSlot === 'glass')!
      expect([glass.occluder, glass.side]).toEqual([false, 'double'])
    },
  })
}

afterEach(() => clearMaterialCache())

for (const row of rows)
  test(`plain geometry: ${row.name}`, () => {
    const result = row.builder(inputOf(row))
    if (row.legacy) expectParity(result, row.legacy())
    else expectTransferable(result)
    if (row.fixture) {
      const [vertices, area, bounds] = row.fixture
      const m = measurePlain(result)
      expect(m.vertices).toBe(vertices)
      expect(m.area).toBeCloseTo(area, 6)
      expectBounds(m.bounds, bounds)
    }
    expectSharedInstances(result)
    for (const patch of row.same ?? []) {
      const other = row.builder({ ...inputOf(row, patch), depsVersion: 'v2' })
      expect(other.geometryHash).toBe(result.geometryHash)
      expect(other.parts.map((p) => p.positions)).toEqual(result.parts.map((p) => p.positions))
    }
    for (const [i, patch] of (row.differ ?? []).entries())
      expect(row.builder(inputOf(row, patch)).geometryHash, `differ #${i}`).not.toBe(
        result.geometryHash,
      )
    if (row.lod)
      expect(triangles(result)).toBeGreaterThan(
        triangles(row.builder({ ...inputOf(row), detail: 'low' })),
      )
    row.check?.(result)
  })
