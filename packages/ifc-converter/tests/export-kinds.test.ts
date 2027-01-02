import { expect, test } from 'bun:test'
import * as P from '@pascal-app/core'
import type { PlainGeometryResult } from '@pascal-app/core/geometry'
import { ProceduralItemNode, parseRecipe, shelfRecipe } from '@pascal-app/core/procedural-items'
import {
  createBuiltinGeometryBuilder,
  resolveLeanToGeometryDependenciesForNodes as leanToDeps,
} from '@pascal-app/nodes/geometry'
import * as WebIFC from 'web-ifc'
import { buildIfcExport } from '../src/export'
import {
  asset,
  box,
  close,
  type Entry,
  exportNodes,
  FACES,
  group,
  IDENTITY,
  inspectIfcMeshesByTag,
  MIRROR_X,
  mid,
  type Nodes,
  part,
  plain,
  record,
  rect,
  type Scene,
  type Schema,
  type Script,
  type Slot,
  scene,
  script,
  signedVolumes,
  span,
  TETRA,
  TRI,
  type Vec3,
  xy,
} from './export-kinds-helpers'
import { expectWellFormedStep } from './export-step-check'

type Case = {
  scripts?: Script[]
  elements?: Record<string, number>
  skipped?: unknown[]
  check: (get: (id: string) => Entry, ifc: string, byTag: Map<string, Entry>) => void
}
const KINDS: Record<string, (s: Scene) => Case | Promise<Case>> = {
  'plain MEP, furnishing and imported meshes at nested poses': (s) => {
    const level = s.root(P.LevelNode, { height: 3 })
    const run = s.at(level, P.CabinetNode, { position: [3, 1, -4], rotation: Math.PI / 2 })
    const module = s.at(run, P.CabinetModuleNode, { position: [1, 0, 0] })
    const path = [
      [0, 2, 0],
      [3, 2, 0],
      [3, 3, 2],
    ]
    const { PipeSegmentNode, PipeFittingNode, PipeTrapNode, DuctSegmentNode, DuctFittingNode } = P
    const { DuctTerminalNode, HvacEquipmentNode, LinesetNode, LiquidLineNode, ShelfNode } = P
    for (const schema of [
      ...[PipeSegmentNode, PipeFittingNode, PipeTrapNode, DuctSegmentNode, DuctFittingNode],
      ...[DuctTerminalNode, HvacEquipmentNode, LinesetNode, LiquidLineNode, ShelfNode, P.BlockNode],
    ])
      s.at(level, schema as Schema<P.AnyNode>, { path })
    const primitive = { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], color: '#abcdef', opacity: 0.45 }
    s.at(level, P.ImportedMeshNode, { primitives: [primitive] })
    return {
      elements: { IFCPIPESEGMENT: 3, IFCPIPEFITTING: 2, IFCAIRTERMINAL: 1, IFCUNITARYEQUIPMENT: 1 },
      check: (get, ifc) => {
        for (const node of s.nodes.slice(1)) get(node.id)
        const b = createBuiltinGeometryBuilder(record(s.nodes))(module)!.bounds
        // Parent yaw +90 degrees, child one metre along local X; web-ifc is Y-up.
        close(get(module.id).min, [3 + b[2], 1 + b[1], -5 - b[3]], 5)
        close(get(module.id).max, [3 + b[5], 1 + b[4], -5 - b[0]], 5)
        expect(ifc).toMatch(
          /#(\d+)=IFCCOLOURRGB\(\$,0\.671,0\.804,0\.937\);[\s\S]*SHADING\(#\1,0\.55\)/,
        )
      },
    }
  },
  'roof shells, empty and all-painted roofs, stairs, items and script instances': async (s) => {
    const level = s.root(P.LevelNode)
    const { segment } = s.roof(level)
    const shell = s.nodes[1]!
    const painted = s.at(shell, P.RoofSegmentNode, {
      position: [10, 0, 0],
      topMaterialPreset: '#f00',
    })
    const empty = s.at(level, P.RoofNode)
    const allPainted = s.roof(level, { topMaterialPreset: '#c33' }).segment
    const stair = s.at(level, P.StairNode, { totalRise: 3, railingMode: 'both', handrail: {} })
    const flight = s.at(stair, P.StairSegmentNode, { height: 3 })
    const landing = s.at(stair, P.StairSegmentNode, { segmentType: 'landing', height: 0 })
    const item = s.at(level, ProceduralItemNode, { recipe: shelfRecipe, position: [20, 0, 0] })
    const instanced = await script(
      'const m=new THREE.InstancedMesh(new THREE.BoxGeometry(1,2,1),new THREE.MeshStandardMaterial(),3);for(let i=0;i<3;i++)m.setMatrixAt(i,new THREE.Matrix4().makeTranslation(i*4,1,0));return m',
    )
    const source = P.scriptSource(instanced)
    const scripted = s.at(level, P.ItemNode, {
      position: [30, 0, 0],
      source,
      asset: asset(9, 2, 1),
    })
    return {
      scripts: [instanced],
      skipped: [{ nodeId: empty.id, type: 'roof', reason: 'no-geometry' }],
      // Slabs: one per segment, including unpainted members, the landing; no 0-area placeholder.
      elements: { IFCROOF: 2, IFCSLAB: 4, IFCSTAIR: 1, IFCSTAIRFLIGHT: 1, IFCRAILING: 2 },
      check: (get, _, byTag) => {
        // Flight solids live on the IfcStair aggregate; the flight product stays body-less.
        for (const node of [painted, allPainted, landing, item, stair]) get(node.id)
        expect(byTag.has(flight.id)).toBe(false)
        expect(get(landing.id).type).toBe(WebIFC.IFCSLAB)
        expect(get(scripted.id).triangles).toBe(36)
        close([get(scripted.id).min[0]!, get(scripted.id).max[0]!], [25.5, 34.5], 5)
        // The unpainted part is represented exactly once under its own identity.
        expect(get(segment.id).predefinedType).toBe('ROOF')
        expect(byTag.has(shell.id)).toBe(false)
      },
    }
  },
  'ceiling, wall and attachment hosted procedural and scripted items': async (s) => {
    const level = s.root(P.LevelNode, { height: 3 })
    const wall = s.wall(level, [5, 2], [5, 10])
    const ceiling = s.at(level, P.CeilingNode, { polygon: rect(-4, -4, 12, 12) })
    const recipe = (id: string, position: unknown[], extra = {}, rotation?: Vec3) =>
      parseRecipe({
        ...shelfRecipe,
        ...extra,
        surfaces: [{ id, label: id, position, size: [0.2, 0.2], rotation }],
      })
    const mount = (attachTo: string, reference: string) => ({ mounting: { attachTo, reference } })
    const hanging = s.at(ceiling, ProceduralItemNode, {
      position: [1, 0, 2],
      recipe: recipe('top', [0, 'height', 0], mount('ceiling', 'top')),
    })
    const wallShelf = s.at(wall, ProceduralItemNode, {
      wallId: wall.id,
      side: 'front',
      position: [3, 1, 0],
      recipe: recipe('back', [0, 0, -0.2], mount('wall-side', 'back'), [-Math.PI / 2, 0, 0]),
    })
    const shelf = s.at(level, ProceduralItemNode, { recipe: recipe('deck', [0.3, 0.9, 0]) })
    const onShelf = s.at(shelf, ProceduralItemNode, { recipe: shelfRecipe })
    shelf.attachments = { [onShelf.id]: 'deck' }
    const fixture = await group(box(0.4, 0.4, 0.2, 0, 0.2))
    const source = P.scriptSource(fixture)
    const scripted = s.at(wall, P.ItemNode, {
      position: [4, 1.5, 0],
      source,
      asset: asset(0.4, 0.4, 0.2),
    })
    return {
      scripts: [fixture],
      check: (get) => {
        // Auto ceiling at 3 - 0.01 clamp - 0.01 draw offset; the 1.8 m item hangs from it.
        close([get(hanging.id).min[1]!, get(hanging.id).max[1]!], [1.18, 2.98])
        // Wall along +Z at x = 5: shelf 3 m along it, back on the 0.1 m front face.
        const e = get(wallShelf.id)
        close([e.min[0]!, e.max[0]!, e.min[2]!, e.max[2]!], [4.5, 4.9, 4.4, 5.6])
        expect(get(onShelf.id).min[1]).toBeGreaterThan(0.1)
        close([...get(scripted.id).min, ...get(scripted.id).max], [4.9, 1.5, 5.8, 5.1, 1.9, 6.2])
      },
    }
  },
  'wall-hosted assets apply the support offset once': async (s) => {
    const level = s.root(P.LevelNode, { height: 3 })
    const wall = s.wall(level, [0, 0], [4, 0])
    wall.supportOffset = 0.25
    const fixture = await group(box(0.4, 0.4, 0.2, 0, 0.2))
    const light = s.at(wall, P.ItemNode, {
      position: [2, 1.5, 0],
      source: P.scriptSource(fixture),
      asset: asset(0.4, 0.4, 0.2),
    })
    return {
      scripts: [fixture],
      check: (get) => {
        expect(get(wall.id).min[1]).toBeCloseTo(0.25, 5)
        expect(get(light.id).min[1]).toBeCloseTo(1.75, 5)
      },
    }
  },
  'scripted, operable and roof-hosted doors and windows': async (s) => {
    const level = s.root(P.LevelNode, { height: 3 })
    const wall = s.wall(level, [0, 0], [16, 0])
    const doorScript = await group(box(0.9, 2.1, 0.08, 0, 1.05), box(0.1, 0.2, 0.16, 0.3, 1))
    const glassScript = await group(box(1.2, 1, 0.1, 0, 0.5), box(1.2, 0.06, 0.14, 0, 0.03))
    const door = (x: number, props = {}) =>
      s.at(wall, P.DoorNode, { wallId: wall.id, position: [x, 1.05, 0], width: 0.9, ...props })
    const win = (x: number, props = {}) =>
      s.at(wall, P.WindowNode, { wallId: wall.id, position: [x, 1.5, 0], width: 1.2, ...props })
    const scriptedDoor = door(2, { height: 2.1, source: P.scriptSource(doorScript) })
    const scriptedWindow = win(5.5, { height: 1, source: P.scriptSource(glassScript) })
    const doors = [door(8), door(10, { swingAngle: Math.PI / 2, swingDirection: 'inward' })]
    const windows = [0, 1].map((o) =>
      win(12 + o * 2, { windowType: 'casement', operationState: o }),
    )
    const { segment, on } = s.roof(level, { pitch: 30, wallHeight: 2.4 })
    const rf = { ...on, roofFace: 'front' }
    const roofDoor = s.at(segment, P.DoorNode, {
      ...rf,
      position: [-2, 1.05, 0],
      doorType: 'french',
    })
    const roofWindow = s.at(segment, P.WindowNode, { ...rf, position: [2, 1.2, 0], height: 1 })
    return {
      scripts: [doorScript, glassScript],
      elements: { IFCDOOR: 4, IFCWINDOW: 4 },
      check: (get) => {
        // Two script boxes = 24 triangles (the generic panel fallback has 12).
        expect([get(scriptedDoor.id).triangles, get(scriptedWindow.id).triangles]).toEqual([24, 24])
        close(xy(get(scriptedDoor.id)), [1.55, 0, 2.45, 2.1])
        close(xy(get(scriptedWindow.id)), [4.9, 1, 6.1, 2])
        // Built-in plain geometry is far richer than a 12-triangle fallback box.
        for (const n of [...doors, roofDoor]) expect(get(n.id).triangles).toBeGreaterThan(80)
        for (const n of [...windows, roofWindow]) expect(get(n.id).triangles).toBeGreaterThan(60)
        // Opened leaves project deeper across the wall (Z) than closed ones.
        for (const [shut, open] of [doors, windows])
          expect(span(get(open!.id), 2)).toBeGreaterThan(span(get(shut!.id), 2) + 0.5)
        expect(get(roofDoor.id).min[1]).toBeGreaterThan(2.9)
        expect(get(roofWindow.id).min[1]).toBeGreaterThan(3.5)
      },
    }
  },
  'roof accessories follow the live slope, eave and ridge, not stale stored Y': async (s) => {
    const level = s.root(P.LevelNode, { height: 3 })
    const slope = { width: 10, depth: 8, pitch: 30, wallHeight: 0.4, overhang: 0.4 }
    const { segment: seg, on } = s.roof(level, slope)
    const accessory = <T extends P.AnyNode>(schema: Schema<T>, position: Vec3, props = {}) =>
      s.at(seg, schema, { ...on, position, ...props })
    const solar = accessory(P.SolarPanelNode, [-2, 0.2, 1.5], { mountingType: 'tilted' })
    const ridge = accessory(P.RidgeVentNode, [0, 0.1, 0], { length: 4 })
    const chimney = accessory(P.ChimneyNode, [2.5, 5, 1.5])
    const outlets = [{ id: 'out', offset: 2, diameter: 0.08 }]
    const gutter = accessory(P.GutterNode, [0, 9, 4.4], { length: 10, outlets })
    const downspout = s.at(seg, P.DownspoutNode, {
      links: [P.downspoutLink(gutter.id, 'out')],
      length: 3,
    })
    gutter.links = [P.outletLink(downspout.id, 'out')]
    const vents = [
      accessory(P.BoxVentNode, [-3, 1.8, -1.5]),
      accessory(P.EyebrowVentNode, [-1, 1.8, -1.5]),
      accessory(P.TurbineVentNode, [2, 1.8, -1.5]),
      accessory(P.CupolaNode, [3.5, 1.8, 1.5]),
      accessory(P.DormerNode, [0, 0.8, 2], { width: 2, depth: 1.8, height: 1.5 }),
    ]
    const glazing = await group(box(0.9, 0.9, 0.1, 0, 0.45))
    const dormerWindow = s.at(vents[4]!, P.WindowNode, {
      dormerId: vents[4]!.id,
      dormerFace: 'front',
      position: [0, 0.8, 0],
      source: P.scriptSource(glazing),
    })
    return {
      scripts: [glazing],
      elements: {
        IFCCHIMNEY: 1,
        IFCSOLARDEVICE: 1,
        IFCPIPESEGMENT: 2,
        IFCAIRTERMINAL: 4,
        IFCDISCRETEACCESSORY: 1,
      },
      check: (get) => {
        for (const node of vents) get(node.id)
        expect(get(solar.id).predefinedType).toBe('SOLARPANEL')
        expect(get(solar.id).min[1]).toBeGreaterThan(3.7)
        expect(get(ridge.id).min[1]).toBeGreaterThan(5.5)
        expect(get(chimney.id).min[1]).toBeGreaterThan(3)
        expect(get(chimney.id).min[1]).toBeLessThan(6.5)
        expect(get(gutter.id).predefinedType).toBe('GUTTER')
        expect(get(gutter.id).max[1]).toBeLessThan(3.6)
        expect(get(downspout.id).predefinedType).toBe('RIGIDSEGMENT')
        expect(get(downspout.id).min[1]).toBeLessThan(0.5)
        expect(get(dormerWindow.id).min[1]).toBeGreaterThan(4)
      },
    }
  },
  'elevated beams and fences on explicit and automatic slab support': (s) => {
    const level = s.root(P.LevelNode, { height: 3 })
    const beamSize = { topElevation: 2.8, depth: 0.3 }
    const beam = s.at(level, P.BeamNode, { start: [0, 0], end: [5, 0], ...beamSize })
    const deck = s.at(level, P.SlabNode, { polygon: rect(10, 0, 16, 4), elevation: 0.8 })
    const picket = { height: 1.2, style: 'picket' }
    const onDeck = { supportSlabId: deck.id, ...picket }
    const fence = s.at(level, P.FenceNode, { start: [10, 0], end: [16, 0], ...onDeck })
    const gate = s.at(fence, P.FenceGateNode, { center: 2, width: 1.1 })
    const opening = s.at(fence, P.FenceOpeningNode, { center: 4.5, width: 1 })
    s.at(level, P.SlabNode, { polygon: rect(0, 6, 6, 12), elevation: 1 })
    const path = [1, 3, 5].map((x, i) => [x, i === 1 ? 9.5 : 8])
    const auto = { path, surfaceMode: 'auto', ...picket }
    const curved = s.at(level, P.FenceNode, { start: path[0], end: path[2], ...auto })
    return {
      elements: { IFCBEAM: 1, IFCRAILING: 4 },
      check: (get) => {
        expect(get(beam.id).predefinedType).toBe('BEAM')
        close(xy(get(beam.id)), [0, 2.5, 5, 2.8])
        close([get(fence.id).min[0]!, get(fence.id).max[0]!], [10, 16], 0)
        for (const id of [fence.id, opening.id]) expect(get(id).min[1]).toBeCloseTo(0.8, 2)
        expect(get(gate.id).min[1]).toBeGreaterThanOrEqual(0.79)
        expect(mid(get(gate.id), 0)).toBeCloseTo(12, 0)
        expect(get(curved.id).min[1]).toBeCloseTo(1, 2)
      },
    }
  },
  'columns, ceilings with holes, slabs, recessed pools and deck slabs': (s) => {
    const level = s.root(P.LevelNode, { height: 2.9 })
    const column = (x: number, props: object) =>
      s.at(level, P.ColumnNode, { position: [x, 0, 12], height: 3, ...props })
    const columns = [
      column(1, { capitalStyle: 'simple-slab', baseStyle: 'simple-square', capitalBandCount: 2 }),
      column(5, { supportStyle: 'a-frame', braceBottomSpread: 1.6, braceTopSpread: 0.2 }),
      column(9, { crossSection: 'round', baseStyle: 'none', capitalStyle: 'none' }),
    ]
    const holes = [rect(2, 1, 4, 3)]
    const ceiling = s.at(level, P.CeilingNode, { polygon: rect(0, 0, 6, 4), holes })
    const solid = s.at(level, P.SlabNode, { polygon: rect(0, 0, 6, 4), elevation: 0.1 })
    const recess = { recessed: true, recessedRimElevation: 0.05 }
    const pool = s.at(level, P.SlabNode, { polygon: rect(8, 0, 12, 4), elevation: -1.4, ...recess })
    const zone = s.at(level, P.ZoneNode, { name: 'D', roomType: 'deck', polygon: rect(0, 6, 5, 9) })
    const deckProps = { elevation: 0.6, boundary: 'auto', zoneIds: [zone.id] }
    const deck = s.at(level, P.SlabNode, { polygon: rect(0, 6, 5, 9), ...deckProps })
    return {
      elements: { IFCCOLUMN: 3, IFCCOVERING: 1 },
      check: (get) => {
        for (const n of columns) expect(span(get(n.id), 1)).toBeCloseTo(3, 2)
        expect(get(columns[0]!.id).triangles).toBeGreaterThan(200)
        expect(span(get(columns[1]!.id), 0)).toBeGreaterThan(1.5)
        expect(get(ceiling.id).min[1]).toBeCloseTo(2.9, 1)
        close([span(get(ceiling.id), 0), span(get(ceiling.id), 2)], [6, 4])
        get(solid.id)
        close([get(pool.id).min[1]!, get(pool.id).max[1]!], [-1.4, 0.05], 1)
        // Boards, joists, beams and piers.
        expect(get(deck.id).triangles).toBeGreaterThan(100)
      },
    }
  },
  'standard, curtain and railing walls void and fill hosted doors and windows': (s) => {
    const level = s.root(P.LevelNode, { height: 3 })
    const wallA = s.wall(level, [0, 0], [6, 0])
    const wallB = s.wall(level, [6, 0], [6, 5])
    const glazed = { wallType: 'curtain', curtainWall: { spandrel: 'bottom' } }
    const curtain = s.wall(level, [1, 6], [7, 6], glazed)
    const railing = s.wall(level, [0, 9], [4, 9], { height: 1.05, wallType: 'railing' })
    const fills = [wallA, curtain].flatMap((wall) => [
      s.at(wall, P.DoorNode, { wallId: wall.id, position: [2, 1.05, 0], width: 0.9, height: 2.1 }),
      s.at(wall, P.WindowNode, { wallId: wall.id, position: [4.5, 1.5, 0], width: 1.2, height: 1 }),
    ])
    return {
      elements: { IFCWALL: 2, IFCCURTAINWALL: 1, IFCRAILING: 1, IFCDOOR: 2, IFCWINDOW: 2 },
      check: (get, ifc) => {
        for (const n of [wallA, wallB, ...fills]) get(n.id)
        for (const n of [curtain, railing]) expect(get(n.id).triangles).toBeGreaterThan(40)
        close([span(get(curtain.id), 1), span(get(railing.id), 1)], [3, 1.05], 1)
        const c = get(curtain.id)
        close([c.min[0]!, c.max[0]!, mid(c, 2)], [1, 7, 6], 1)
        close([mid(get(fills[2]!.id), 0), mid(get(fills[2]!.id), 2)], [3, 6], 1)
        // Each opening voids its own host, is placed relative to it, and is filled by its door/window.
        const step = expectWellFormedStep(ifc)
        const at = (ref: string) => step.get(Number(ref.slice(1)))!
        const rels = (type: string) => [...step.values()].filter((e) => e.type === type)
        const hostOf = new Map<string, string>()
        for (const { args } of rels('IFCRELVOIDSELEMENT')) {
          const [host, opening] = [at(args[4]!), at(args[5]!)]
          expect(at(opening.args[5]!).args[0]).toBe(host.args[5])
          hostOf.set(args[5]!, host.args[7]!.slice(1, -1))
        }
        const filled = rels('IFCRELFILLSELEMENT').map(({ args }) => [
          at(args[5]!).args[7]!.slice(1, -1),
          hostOf.get(args[4]!),
        ])
        expect(Object.fromEntries(filled)).toEqual(
          Object.fromEntries(fills.map((n) => [n.id, (n as P.DoorNode).wallId])),
        )
      },
    }
  },
  'elevators span storeys and skylights seat on the upper roof slope': (s) => {
    const site = s.root(P.SiteNode)
    const building = s.at(site, P.BuildingNode)
    const ground = s.at(building, P.LevelNode, { level: 0, height: 3 })
    const upper = s.at(building, P.LevelNode, { level: 1, height: 3 })
    const levels = { fromLevelId: ground.id, toLevelId: upper.id, doorPanelStyle: 'glass-frame' }
    const elevator = s.at(building, P.ElevatorNode, { position: [2, 0, 1], ...levels })
    const slope = { width: 10, depth: 8, pitch: 30, wallHeight: 0.4, overhang: 0.4 }
    const { segment, on } = s.roof(upper, slope)
    const skylight = (x: number, z: number, props: object) =>
      s.at(segment, P.SkylightNode, { ...on, position: [x, 0, z], ...props })
    const lanternSize = { width: 1.4, height: 1.4, curbHeight: 0.16, lanternHeight: 0.45 }
    const skylights = [
      skylight(-2, 1.5, { skylightType: 'flat', width: 1, height: 1.2 }),
      skylight(2, 1.5, { skylightType: 'lantern', ...lanternSize }),
      skylight(-2, -1.5, { skylightType: 'opening', operationState: 1, motorHousing: true }),
      skylight(2, -1.5, { skylightType: 'sliding', operationState: 0.5 }),
    ]
    const [flat, lantern] = skylights as [P.SkylightNode, P.SkylightNode]
    return {
      elements: { IFCWINDOW: 4 },
      check: (get) => {
        expect(get(elevator.id).triangles).toBeGreaterThan(100)
        close([span(get(elevator.id), 1), mid(get(elevator.id), 0)], [6, 2], 1)
        expect(get(flat.id).predefinedType).toBe('SKYLIGHT')
        for (const n of skylights) expect(get(n.id).min[1]).toBeGreaterThan(6.5)
        expect(get(lantern.id).max[1]).toBeGreaterThan(get(flat.id).max[1]! + 0.1)
      },
    }
  },
  'rocks, hedges, lawns, plantings and trees at low-poly export detail': (s) => {
    const site = s.root(P.SiteNode)
    const rock = s.at(site, P.RockNode, { polygon: rect(-8, -7, -5, -4), height: 1.8 })
    const hedge = s.at(site, P.HedgeNode, { path: [rect(0, -8, 6, -8)[0], [6, -8]], height: 1.6 })
    const lawn = s.at(site, P.LawnNode, { outline: rect(-4, 2, 4, 8) })
    const planting = s.at(site, P.PlantingNode, { outline: rect(6, 2, 10, 5), edging: 'steel' })
    const tree = s.at(site, P.TreeNode, { position: [12, 0, -4], heightM: 7.5, seed: 9 })
    return {
      check: (get) => {
        expect(get(rock.id).triangles).toBeLessThanOrEqual(600)
        expect(get(rock.id).max[1]).toBeGreaterThan(1.4)
        expect(get(hedge.id).triangles).toBeLessThan(3000)
        expect(span(get(hedge.id), 0)).toBeGreaterThan(5.5)
        close([span(get(lawn.id), 0), span(get(lawn.id), 2)], [8, 6], 1)
        expect(get(planting.id).max[1]).toBeGreaterThan(0.5)
        expect(get(tree.id).triangles).toBeLessThanOrEqual(650)
        close([span(get(tree.id), 1), mid(get(tree.id), 0)], [7.5, 12], 0)
      },
    }
  },
  'bare and persisted lean-to canopies carry roof, posts and drainage once': (s) => {
    const level = s.root(P.LevelNode, { height: 3 })
    const wall = s.wall(level, [0, 0], [6, 0])
    const drained = { gutterEnabled: true, downspoutEnabled: true }
    const mono = s.at(wall, P.LeanToExtensionNode, { position: [3, 0, 0.1], span: 4.5, ...drained })
    const free = { hostKind: 'freestanding' }
    const gable = s.at(level, P.LeanToExtensionNode, { ...free, canopyForm: 'gable', ...drained })
    const kept = s.at(level, P.LeanToExtensionNode, { ...free, position: [0, 0, -6] })
    const managed = (leanToRole: string, extra = {}) => ({
      metadata: { managedByLeanTo: kept.id, leanToRole, ...extra },
    })
    const roof = s.at(kept, P.RoofNode, managed('roof'))
    s.at(roof, P.RoofSegmentNode, {
      position: [0, 2.5, 1.2],
      roofType: 'shed',
      wallShell: 'omit',
      ...managed('roof-segment', { leanToRoofPlane: 'primary' }),
    })
    const post = s.at(kept, P.ColumnNode, {
      position: [-1.92, 0, 2.32],
      height: 2.3,
      ...managed('post', { leanToPostIndex: 0, leanToPostSide: 'low' }),
    })
    return {
      // Only the persisted canopy's managed roof and post are separate products.
      elements: { IFCROOF: 1, IFCCOLUMN: 1 },
      check: (get) => {
        expect(get(mono.id).triangles).toBeGreaterThan(200)
        expect(span(get(mono.id), 0)).toBeGreaterThan(4.4)
        expect(get(gable.id).triangles).toBeGreaterThan(300)
        for (const n of [mono, gable]) expect(get(n.id).min[1]).toBeLessThan(0.1)
        for (const n of [kept, post]) get(n.id)
      },
    }
  },
}

test.each(Object.keys(KINDS))('headless IFC export: %s', async (name) => {
  const s = scene()
  const c = await KINDS[name]!(s)
  const { result, byTag } = await exportNodes(record(s.nodes), c.scripts)
  expectWellFormedStep(result.ifc)
  expect(result.summary.skipped).toEqual(c.skipped ?? [])
  for (const [ifcClass, count] of Object.entries(c.elements ?? {}))
    expect(result.summary.elements[ifcClass], ifcClass).toBe(count)
  const get = (id: string) => {
    expect(byTag.get(id)?.triangles, id).toBeGreaterThan(0)
    return byTag.get(id)!
  }
  c.check(get, result.ifc, byTag)
})

/** Scene pairs that must export the same combined world bounds for the listed tags. */
const PARITY: Record<string, () => [Nodes, string[], Nodes, string[]]> = {
  'bare and fully persisted canopy on a curved wall': () => {
    const s = scene()
    const level = s.root(P.LevelNode, { height: 3 })
    const wall = s.wall(level, [0, 0], [6, 0], { curveOffset: 1 })
    const position = [P.getWallCurveLength(wall) * 0.25, 0, 0.1]
    const drained = { gutterEnabled: true, downspoutEnabled: true }
    const bare = s.at(wall, P.LeanToExtensionNode, {
      position,
      span: 2.5,
      autoSpan: false,
      ...drained,
    })
    const bareNodes = record(s.nodes)
    const deps = leanToDeps(bare, bareNodes)
    const { segments, gutters, downspouts, posts } = deps
    const assembly = [deps.roof!, ...[segments, gutters, downspouts, posts].flatMap((n) => n ?? [])]
    const children = [deps.roof!, ...(posts ?? [])].map((n) => n.id)
    const canopy = { ...deps.effectiveLeanTo, children } as unknown as P.AnyNode
    const persisted = record([
      ...s.nodes.slice(0, 2),
      canopy,
      ...(assembly as unknown as P.AnyNode[]),
    ])
    expect([gutters, downspouts, posts].map((n) => n?.length ?? 0)).not.toContain(0)
    return [bareNodes, [bare.id], persisted, [canopy.id, ...assembly.map((n) => n.id)]]
  },
  'legacy level-parented and building-parented elevator': () => {
    const s = scene()
    const building = s.at(s.root(P.SiteNode), P.BuildingNode)
    const ground = s.at(building, P.LevelNode, { level: 0, height: 3 })
    const upper = s.at(building, P.LevelNode, { level: 1, height: 3 })
    const levels = { fromLevelId: ground.id, toLevelId: upper.id }
    const legacy = s.at(upper, P.ElevatorNode, { position: [2, 0, 1], ...levels })
    const legacyNodes = record(s.nodes)
    const migrated = record(s.nodes.map((n) => structuredClone(n)))
    ;(migrated[upper.id] as P.LevelNode).children = []
    ;(migrated[building.id] as P.BuildingNode).children.push(legacy.id as never)
    migrated[legacy.id] = { ...legacy, parentId: building.id }
    return [legacyNodes, [legacy.id], migrated, [legacy.id]]
  },
}

test.each(Object.keys(PARITY))('headless IFC bounds parity: %s', async (name) => {
  const [aNodes, aIds, bNodes, bIds] = PARITY[name]!()
  const bounds = await Promise.all(
    [aNodes, bNodes].map(async (nodes, i) => {
      const { result, byTag } = await exportNodes(nodes)
      expect(result.summary.skipped).toEqual([])
      const entries = (i ? bIds : aIds).flatMap((id) => byTag.get(id) ?? [])
      expect(entries.length).toBeGreaterThan(0)
      return [0, 1, 2].flatMap((a) => [
        Math.min(...entries.map((e) => e.min[a]!)),
        Math.max(...entries.map((e) => e.max[a]!)),
      ])
    }),
  )
  close(bounds[1]!, bounds[0]!)
})

test('plain buffers drop hidden groups and hitboxes, keep mirrored winding outward, resolve materials', () => {
  const level = P.LevelNode.parse({})
  const hitbox: Slot = { slotId: 'hit', shader: 'basic', parameters: { colorWrite: false } }
  const groups = [
    { id: 'root', name: 'root', matrix: IDENTITY, visible: true },
    { id: 'off', parentId: 'root', name: 'off', matrix: IDENTITY, visible: false },
  ]
  const nonIndexed = [...FACES].flatMap((i) => TETRA.slice(i * 3, i * 3 + 3))
  const opaque = {
    preset: 'custom',
    properties: { color: '#336699', opacity: 0.3, transparent: false },
  }
  const visible = [
    part(TETRA, { indices: FACES }),
    part(TRI, { parentId: 'off' }),
    part(TRI, { materialSlot: 'hit' }),
  ]
  const geometry: Record<string, PlainGeometryResult> = {
    visible: plain(visible, [{ slotId: 'body' }, hitbox], groups),
    mirrored: plain([part(TETRA, { indices: FACES, localMatrix: MIRROR_X })]),
    nonIndexedMirror: plain([part(nonIndexed, { localMatrix: MIRROR_X })]),
    scene: plain([part(TRI)], [{ slotId: 'body', materialRef: 'scene:mat' }]),
    opaque: plain([part(TRI)], [{ slotId: 'body', material: opaque as never }]),
  }
  const blocks = Object.keys(geometry).map((id) =>
    P.BlockNode.parse({ id: `block_${id}`, parentId: level.id }),
  )
  const mat = {
    id: 'mat',
    name: 'Mat',
    material: { preset: 'custom', properties: { color: '#123456' } },
  }
  const { ifc } = buildIfcExport({
    nodes: record([level, ...blocks]),
    materials: { mat } as never,
    buildGeometry: (node) => geometry[node.id.slice(6)],
  })
  // One face set per block (hidden-group and colorWrite:false parts dropped); tetrahedra stay outward.
  const volumes = signedVolumes(ifc)
  expect(volumes).toHaveLength(blocks.length)
  expect(volumes.filter((v) => v > 0.16)).toHaveLength(3)
  expect(ifc).toContain('IFCCOLOURRGB($,0.071,0.204,0.337)')
  // transparent:false wins over opacity 0.3.
  expect(ifc).toMatch(/#(\d+)=IFCCOLOURRGB\(\$,0\.2,0\.4,0\.6\);[\s\S]*SHADING\(#\1,0\.\)/)
})

test('plain instance matrices apply without a local matrix; item host scale is not inherited', async () => {
  const s = scene()
  const level = s.root(P.LevelNode)
  const instanced = s.at(level, P.ItemNode, { asset: asset(1, 1, 1) })
  const table = s.at(level, P.ItemNode, {
    position: [2, 0, 0],
    scale: [3, 2, 4],
    asset: asset(1, 1, 1),
  })
  const child = s.at(table, P.BlockNode, { position: [0, 1, 0] })
  const instanceMatrices = new Float32Array([...IDENTITY, ...IDENTITY.slice(0, 12), 10, 0, 0, 1])
  const geometry: Record<string, PlainGeometryResult> = {
    [instanced.id]: plain([part(TRI, { indices: new Uint16Array([0, 1, 2]), instanceMatrices })]),
    [child.id]: plain([part(TRI)]),
  }
  const { ifc } = buildIfcExport({
    nodes: record(s.nodes),
    buildGeometry: (node) => geometry[node.id],
  })
  const byTag = await inspectIfcMeshesByTag(ifc)
  expect(byTag.get(instanced.id)!.triangles).toBe(2)
  close([byTag.get(instanced.id)!.min[0]!, byTag.get(instanced.id)!.max[0]!], [0, 11], 4)
  // A unit triangle one metre above the table origin, not stretched by the table scale.
  close(xy(byTag.get(child.id)!), [2, 1, 3, 2], 5)
})
