import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  BeamNode,
  BoxVentNode,
  ChimneyNode,
  CupolaNode,
  DormerNode,
  DownspoutNode,
  downspoutLink,
  FenceGateNode,
  FenceNode,
  GutterNode,
  LevelNode,
  nodeRegistry,
  outletLink,
  type PaintCapability,
  RoofNode,
  RoofSegmentNode,
  SolarPanelNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WindowNode,
} from '@pascal-app/core'
import type { JsonValue, PlainGeometryResult } from '@pascal-app/core/geometry'
import {
  clearMaterialCache,
  disposeObject3DResources,
  materialForGeometrySlot,
  plainGeometryToObject3D,
  SCENE_LAYER,
} from '@pascal-app/viewer'
import { plainToGroupedGeometry } from '@pascal-app/viewer/geometry'
import { type BatchedMesh, Group, Mesh, type Object3D } from 'three'
import { buildPlainBeamGeometry } from '../../beam/plain-geometry'
import { boxVentPaint } from '../../box-vent/paint'
import { buildPlainBoxVentGeometry } from '../../box-vent/plain-geometry'
import { chimneyPaint } from '../../chimney/paint'
import { buildPlainChimneyGeometry } from '../../chimney/plain-geometry'
import { cupolaPaint } from '../../cupola/paint'
import { buildPlainCupolaGeometry } from '../../cupola/plain-geometry'
import { dormerPaint } from '../../dormer/paint'
import { buildPlainDormerGeometry } from '../../dormer/plain-geometry'
import { buildPlainFenceGeometry } from '../../fence/plain-geometry'
import { buildPlainFenceFeatureGeometry } from '../../fence-feature/plain-geometry'
import { builtinPlugin } from '../../index'
import { buildPlainSolarPanelGeometry } from '../../solar-panel/plain-geometry'
import { isSlotPaintPreviewActive } from '../slot-paint'
import {
  collectBatchCandidate,
  collectTintedNodes,
  hideBatchedNode,
  revealBatchedNode,
} from './candidates'
import { NodeBatchStore } from './store'
import { resetNodeBatchState } from './system'

const cleanup: Array<() => void> = []
let restoreRegistry: (() => void) | null = null

beforeAll(() => {
  restoreRegistry = nodeRegistry._snapshot()
  for (const def of builtinPlugin.nodes ?? []) {
    if (!nodeRegistry.get(def.kind)) nodeRegistry._register(def as AnyNodeDefinition)
  }
})
afterAll(() => restoreRegistry?.())
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
  useLiveNodeOverrides.getState().clearAll()
  resetNodeBatchState()
  clearMaterialCache()
})

/** Seeds the scene (level first) and registers each object under its node id. */
function mount(nodes: AnyNode[], objects: Record<string, Object3D>) {
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])) as Record<AnyNodeId, AnyNode>,
  })
  const level = new Group()
  const byId = new Map(nodes.map((n) => [n.id, n]))
  for (const [id, object] of [[nodes[0]!.id, level] as const, ...Object.entries(objects)]) {
    const type = byId.get(id as AnyNodeId)!.type
    if (object !== level && !object.parent) level.add(object)
    sceneRegistry.nodes.set(id as AnyNodeId, object)
    sceneRegistry.byType[type] ??= new Set()
    sceneRegistry.byType[type]!.add(id)
    cleanup.push(() => {
      revealBatchedNode(id)
      sceneRegistry.nodes.delete(id as AnyNodeId)
      sceneRegistry.byType[type]?.delete(id)
      if (object !== level) disposeObject3DResources(object)
    })
  }
  const store = new NodeBatchStore(() => level)
  cleanup.push(() => store.disposeAll())
  return { level, store }
}

/** A roof accessory as its renderer mounts it: one grouped mesh under the node group. */
function grouped(plain: PlainGeometryResult, name = 'surface') {
  const group = new Group()
  const mesh = new Mesh(
    plainToGroupedGeometry(plain),
    plain.materialSlots.map((slot) => materialForGeometrySlot(slot)),
  )
  mesh.name = name
  group.add(mesh)
  return group
}

function roofScene() {
  const level = LevelNode.parse({})
  const roof = RoofNode.parse({ parentId: level.id })
  const segment = RoofSegmentNode.parse({ parentId: roof.id, width: 20, depth: 12 })
  roof.children = [segment.id]
  level.children = [roof.id]
  const on = { parentId: segment.id, roofSegmentId: segment.id }
  return { level, roof, segment, on, deps: { segment: segment as unknown as JsonValue } }
}

test('48 repeated solar panels collapse 96 source meshes into 2 batches', () => {
  const { level, roof, segment, on } = roofScene()
  const panels = Array.from({ length: 48 }, (_, i) =>
    SolarPanelNode.parse({ ...on, position: [(i % 8) * 1.2 - 4, 0.5, Math.floor(i / 8) * 1.8] }),
  )
  const objects = Object.fromEntries(
    panels.map((node) => {
      const group = grouped(
        buildPlainSolarPanelGeometry({ node, detail: 'high', depsVersion: 't' }),
      )
      group.position.set(...node.position)
      return [node.id, group]
    }),
  )
  const { level: root, store } = mount([level, roof, segment, ...panels], objects)
  const candidates = panels.map((p) => collectBatchCandidate(p.id)!)
  expect(candidates.reduce((sum, c) => sum + c.entries.length, 0)).toBe(96)
  expect(store.join(candidates, 3)).toHaveLength(96)
  const batches = root.children.filter((c) => (c as BatchedMesh).isBatchedMesh) as BatchedMesh[]
  expect(batches.map((batch) => batch.instanceCount)).toEqual([48, 48])
})

test('beams, fences and gates batch; gate hitboxes stay pickable and a gate drag releases its fence', () => {
  const level = LevelNode.parse({})
  const args = { detail: 'high', depsVersion: 't' } as const
  const nodes: AnyNode[] = [level]
  const objects: Record<string, Object3D> = {}
  const gates: FenceGateNode[] = []
  const fences: FenceNode[] = []
  for (let i = 0; i < 3; i++) {
    const beam = BeamNode.parse({ parentId: level.id, start: [0, i * 2], end: [4, i * 2] })
    const fence = FenceNode.parse({ parentId: level.id, start: [0, i * 3], end: [4, i * 3] })
    const gate = FenceGateNode.parse({ parentId: fence.id, center: 2, width: 1.1 })
    fence.children = [gate.id]
    nodes.push(beam, fence, gate)
    fences.push(fence)
    gates.push(gate)
    objects[beam.id] = plainGeometryToObject3D(
      buildPlainBeamGeometry({ node: beam, deps: { top: 3 }, ...args }),
      beam.id,
    )
    const fenceObject = plainGeometryToObject3D(
      buildPlainFenceGeometry({ node: fence, deps: { mode: 'body', lift: 0 }, ...args }),
      fence.id,
    )
    const fenceDeps = { mode: 'features', lift: 0 }
    const gateObject = plainGeometryToObject3D(
      buildPlainFenceFeatureGeometry({
        node: gate,
        deps: { host: fence as unknown as JsonValue, fenceDeps },
        ...args,
      }),
      gate.id,
    )
    fenceObject.add(gateObject)
    objects[fence.id] = fenceObject
    objects[gate.id] = gateObject
  }
  const { store } = mount(nodes, objects)
  const candidates = nodes.slice(1).map((node) => collectBatchCandidate(node.id)!)
  expect(candidates.every(Boolean)).toBe(true)
  // Pick hitboxes (invisible materials) never ride in a batch.
  const gateEntries = candidates.filter((c) => gates.some((g) => g.id === c.nodeId))
  expect(gateEntries.flatMap((c) => c.entries).some((e) => !e.material.visible)).toBe(false)
  expect(store.join(candidates, 3).length).toBeGreaterThan(0)
  for (const candidate of candidates) hideBatchedNode(candidate)
  const pick: Object3D[] = []
  objects[gates[0]!.id]!.traverse((o) => void (o.userData.pascalExport === 'strip' && pick.push(o)))
  expect(pick.map((o) => o.layers.isEnabled(SCENE_LAYER))).toEqual([true])

  useLiveNodeOverrides.getState().set(gates[0]!.id, { center: 2.3 })
  expect(collectBatchCandidate(fences[0]!.id)).toBeNull()
  expect(collectTintedNodes(new Set([fences[0]!.id])).has(fences[0]!.id)).toBe(true)
})

test('roof accessory paint previews release from the batch; hosted edits release their composite', () => {
  const { level, roof, segment, on, deps } = roofScene()
  const chimney = ChimneyNode.parse(on)
  const dormer = DormerNode.parse(on)
  const face = { dormerId: dormer.id, dormerFace: 'front' } as const
  const dormerWindow = WindowNode.parse({ parentId: dormer.id, ...face })
  dormer.children = [dormerWindow.id]
  const boxVent = BoxVentNode.parse(on)
  const cupola = CupolaNode.parse(on)
  const outlets = [{ id: 'out_p', offset: 0, diameter: 0.08 }]
  const gutter = GutterNode.parse({ ...on, outlets })
  const downspout = DownspoutNode.parse({ ...on, links: [downspoutLink(gutter.id, 'out_p')] })
  gutter.links = [outletLink(downspout.id, 'out_p')]
  const accessories = [chimney, dormer, boxVent, cupola, gutter, downspout]
  segment.children = accessories.map((n) => n.id)
  const args = { detail: 'high', depsVersion: 't' } as const
  type Paint = { applyPreview: NonNullable<PaintCapability['applyPreview']> }
  const cases: Array<[AnyNode, PlainGeometryResult, string, Paint, string]> = [
    [
      chimney,
      buildPlainChimneyGeometry({ node: chimney, deps, ...args }),
      'body',
      chimneyPaint,
      'body',
    ],
    [
      dormer,
      buildPlainDormerGeometry({ node: dormer, deps, ...args }),
      'body',
      dormerPaint,
      'wall',
    ],
    [
      boxVent,
      buildPlainBoxVentGeometry({ node: boxVent, ...args }),
      'surface',
      boxVentPaint,
      'top',
    ],
    [cupola, buildPlainCupolaGeometry({ node: cupola, ...args }), 'surface', cupolaPaint, 'roof'],
  ] as never
  const roots = cases.map(([node, plain, part]) =>
    grouped(plain, `${node === boxVent ? 'box-vent' : node.type}-${part}`),
  )
  mount(
    [level, roof, segment, dormerWindow, ...accessories],
    Object.fromEntries(cases.map(([node], i) => [node.id, roots[i]!])),
  )
  for (const [i, [node, , , paint, role]] of cases.entries()) {
    expect(collectBatchCandidate(node.id)).not.toBeNull()
    const material = { properties: { color: '#ff0000' } }
    const restore = paint.applyPreview({
      node,
      role,
      root: roots[i]!,
      material,
      materialPreset: undefined,
    })
    expect(isSlotPaintPreviewActive(node.id)).toBe(true)
    expect(collectBatchCandidate(node.id)).toBeNull()
    restore!()
    expect(collectBatchCandidate(node.id)).not.toBeNull()
  }

  useLiveNodeOverrides.getState().set(dormerWindow.id, { width: 1.1 })
  expect(collectBatchCandidate(dormer.id)).toBeNull()
  useLiveNodeOverrides.getState().clearAll()
  expect(collectBatchCandidate(dormer.id)).not.toBeNull()
  useLiveNodeOverrides.getState().set(gutter.id, { length: 5 })
  expect(collectTintedNodes(new Set([downspout.id])).has(downspout.id)).toBe(true)
})
