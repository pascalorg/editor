import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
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
  FenceGateNode,
  FenceNode,
  GutterNode,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  SolarPanelNode,
  sceneRegistry,
  TurbineVentNode,
  useLiveNodeOverrides,
  useScene,
  WindowNode,
} from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import {
  clearMaterialCache,
  disposeObject3DResources,
  materialForGeometrySlot,
  plainGeometryToObject3D,
  SCENE_LAYER,
} from '@pascal-app/viewer'
import { plainToGroupedGeometry } from '@pascal-app/viewer/geometry'
import { type BatchedMesh, Group, Mesh, PerspectiveCamera } from 'three'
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
import { buildPlainTurbineVentGeometry } from '../../turbine-vent/plain-geometry'
import { isSlotPaintPreviewActive } from '../slot-paint'
import {
  collectBatchCandidate,
  collectTintedNodes,
  hideBatchedNode,
  revealBatchedNode,
} from './candidates'
import { hideNodeForPreview } from './release'
import { NodeBatchStore } from './store'
import { resetNodeBatchState } from './system'
import type { BatchCandidate } from './types'

function countBatchedDraws(level: Group, camera: PerspectiveCamera): number {
  let draws = 0
  for (const object of level.children) {
    const batch = object as BatchedMesh & {
      _updateDrawParameters: (...args: unknown[]) => void
      _mergedDrawCount: number
    }
    if (!batch.isBatchedMesh) continue
    batch.perObjectFrustumCulled = false
    batch.updateMatrixWorld()
    batch._updateDrawParameters(camera, batch.geometry, batch.material, 'merged')
    draws += batch._mergedDrawCount
  }
  return draws
}

function registerTree(id: string, type: string, object: Group) {
  sceneRegistry.nodes.set(id as AnyNodeId, object)
  let set = sceneRegistry.byType[type]
  if (!set) {
    set = new Set()
    sceneRegistry.byType[type] = set
  }
  set.add(id)
}

function cleanupRegistry(ids: Array<[string, string]>) {
  for (const [id, type] of ids) {
    revealBatchedNode(id)
    sceneRegistry.nodes.delete(id as AnyNodeId)
    sceneRegistry.byType[type]?.delete(id)
  }
}

let restoreRegistry: (() => void) | null = null

beforeAll(() => {
  restoreRegistry = nodeRegistry._snapshot()
  for (const def of builtinPlugin.nodes ?? []) {
    if (!nodeRegistry.get(def.kind)) nodeRegistry._register(def as AnyNodeDefinition)
  }
})

afterAll(() => {
  restoreRegistry?.()
  restoreRegistry = null
})

afterEach(() => {
  useLiveNodeOverrides.getState().clearAll()
  resetNodeBatchState()
  clearMaterialCache()
})

describe('wave 3 node batching, preview release and composite host isolation', () => {
  test('48 repeated solar panels collapse 96 source draws into 2 batched draws', () => {
    const levelNode = LevelNode.parse({})
    const roof = RoofNode.parse({ parentId: levelNode.id, position: [0, 3, 0] })
    const seg = RoofSegmentNode.parse({ parentId: roof.id, width: 20, depth: 12 })
    const panels: SolarPanelNode[] = []
    const registered: Array<[string, string]> = [[levelNode.id, 'level']]
    const levelGroup = new Group()
    registerTree(levelNode.id, 'level', levelGroup)
    const createdGeos: import('three').BufferGeometry[] = []

    for (let i = 0; i < 48; i++) {
      const panel = SolarPanelNode.parse({
        parentId: seg.id,
        roofSegmentId: seg.id,
        position: [(i % 8) * 1.2 - 4, 0.5, Math.floor(i / 8) * 1.8 - 4],
      })
      panels.push(panel)
      const plain = buildPlainSolarPanelGeometry({ node: panel, detail: 'high', depsVersion: 't' })
      const geo = plainToGroupedGeometry(plain)
      createdGeos.push(geo)
      const mats = plain.materialSlots.map((slot) => materialForGeometrySlot(slot))
      const g = new Group()
      g.position.set(...panel.position)
      const mesh = new Mesh(geo, mats)
      mesh.name = 'solar-panel-surface'
      g.add(mesh)
      levelGroup.add(g)
      registerTree(panel.id, 'solar-panel', g)
      registered.push([panel.id, 'solar-panel'])
    }
    seg.children = panels.map((p) => p.id)
    roof.children = [seg.id]
    levelNode.children = [roof.id]
    useScene.setState({
      nodes: Object.fromEntries([levelNode, roof, seg, ...panels].map((n) => [n.id, n])) as Record<
        AnyNodeId,
        AnyNode
      >,
    })

    const store = new NodeBatchStore(() => levelGroup)
    try {
      const candidates: BatchCandidate[] = []
      let sourceDraws = 0
      for (const panel of panels) {
        const candidate = collectBatchCandidate(panel.id)
        expect(candidate).not.toBeNull()
        sourceDraws += candidate!.entries.length
        candidates.push(candidate!)
      }
      expect(sourceDraws).toBe(96)

      const joined = store.join(candidates, 3)
      expect(joined.length).toBe(96)
      for (const c of candidates) hideBatchedNode(c)

      const camera = new PerspectiveCamera(90, 1, 0.1, 500)
      camera.position.set(0, 20, 20)
      camera.lookAt(0, 0, 0)
      camera.updateMatrixWorld()
      expect(countBatchedDraws(levelGroup, camera)).toBe(2)

      // Move preview hides the source and emits batch release cleanly.
      const restore = hideNodeForPreview(panels[0]!.id)
      expect(sceneRegistry.nodes.get(panels[0]!.id)?.visible).toBe(false)
      restore()
      expect(sceneRegistry.nodes.get(panels[0]!.id)?.visible).toBe(true)
    } finally {
      store.disposeAll()
      cleanupRegistry(registered)
      for (const g of createdGeos) g.dispose()
    }
  })

  test('paused turbine vents batch while spinning turbine vents stay unbatched', () => {
    const levelNode = LevelNode.parse({})
    const roof = RoofNode.parse({ parentId: levelNode.id })
    const seg = RoofSegmentNode.parse({ parentId: roof.id })
    const paused = [0, 1, 2].map((i) =>
      TurbineVentNode.parse({
        parentId: seg.id,
        roofSegmentId: seg.id,
        position: [i * 2, 0.5, 0],
        spinSpeed: 0,
      }),
    )
    const spinning = TurbineVentNode.parse({
      parentId: seg.id,
      roofSegmentId: seg.id,
      position: [6, 0.5, 0],
      spinSpeed: 1.5,
    })
    seg.children = [...paused.map((t) => t.id), spinning.id]
    roof.children = [seg.id]
    levelNode.children = [roof.id]
    useScene.setState({
      nodes: Object.fromEntries(
        [levelNode, roof, seg, ...paused, spinning].map((n) => [n.id, n]),
      ) as Record<AnyNodeId, AnyNode>,
    })

    const levelGroup = new Group()
    const registered: Array<[string, string]> = [[levelNode.id, 'level']]
    registerTree(levelNode.id, 'level', levelGroup)
    const createdGeos: import('three').BufferGeometry[] = []
    for (const vent of [...paused, spinning]) {
      const plain = buildPlainTurbineVentGeometry({ node: vent, detail: 'high', depsVersion: 't' })
      const geo = plainToGroupedGeometry(plain)
      createdGeos.push(geo)
      const mats = plain.materialSlots.map((slot) => materialForGeometrySlot(slot))
      const g = new Group()
      g.add(new Mesh(geo, mats))
      levelGroup.add(g)
      registerTree(vent.id, 'turbine-vent', g)
      registered.push([vent.id, 'turbine-vent'])
    }

    try {
      for (const vent of paused) expect(collectBatchCandidate(vent.id)).not.toBeNull()
      expect(collectBatchCandidate(spinning.id)).toBeNull()
    } finally {
      cleanupRegistry(registered)
      for (const g of createdGeos) g.dispose()
    }
  })

  test('beams, fences, and fence-gates batch (leaving fence-gate pick hitboxes pickable)', () => {
    const levelNode = LevelNode.parse({})
    const levelGroup = new Group()
    const registered: Array<[string, string]> = [[levelNode.id, 'level']]
    registerTree(levelNode.id, 'level', levelGroup)
    const objects: Group[] = []

    const beams = [0, 1, 2].map((i) =>
      BeamNode.parse({ parentId: levelNode.id, start: [0, i * 2], end: [4, i * 2] }),
    )
    const fences = [0, 1, 2].map((i) =>
      FenceNode.parse({ parentId: levelNode.id, start: [0, i * 3], end: [4, i * 3] }),
    )
    const gates = fences.map((fence) =>
      FenceGateNode.parse({ parentId: fence.id, center: 2, width: 1.1 }),
    )
    fences.forEach((f, i) => {
      f.children = [gates[i]!.id]
    })
    levelNode.children = [...beams.map((b) => b.id), ...fences.map((f) => f.id)]
    useScene.setState({
      nodes: Object.fromEntries(
        [levelNode, ...beams, ...fences, ...gates].map((n) => [n.id, n]),
      ) as Record<AnyNodeId, AnyNode>,
    })

    for (const beam of beams) {
      const plain = buildPlainBeamGeometry({
        node: beam,
        deps: { top: 3 },
        detail: 'high',
        depsVersion: 't',
      })
      const obj = plainGeometryToObject3D(plain, beam.id)
      objects.push(obj)
      levelGroup.add(obj)
      registerTree(beam.id, 'beam', obj)
      registered.push([beam.id, 'beam'])
    }
    for (let i = 0; i < fences.length; i++) {
      const fence = fences[i]!
      const gate = gates[i]!
      const fenceObj = plainGeometryToObject3D(
        buildPlainFenceGeometry({
          node: fence,
          deps: { mode: 'body', lift: 0 },
          detail: 'high',
          depsVersion: 't',
        }),
        fence.id,
      )
      const gateObj = plainGeometryToObject3D(
        buildPlainFenceFeatureGeometry({
          node: gate,
          deps: { host: fence as unknown as JsonValue, fenceDeps: { mode: 'features', lift: 0 } },
          detail: 'high',
          depsVersion: 't',
        }),
        gate.id,
      )
      fenceObj.add(gateObj)
      objects.push(fenceObj, gateObj)
      levelGroup.add(fenceObj)
      registerTree(fence.id, 'fence', fenceObj)
      registerTree(gate.id, 'fence-gate', gateObj)
      registered.push([fence.id, 'fence'], [gate.id, 'fence-gate'])
    }

    const store = new NodeBatchStore(() => levelGroup)
    try {
      const beamCands = beams.map((b) => collectBatchCandidate(b.id)!)
      const fenceCands = fences.map((f) => collectBatchCandidate(f.id)!)
      const gateCands = gates.map((g) => collectBatchCandidate(g.id)!)
      expect(beamCands.every(Boolean)).toBe(true)
      expect(fenceCands.every(Boolean)).toBe(true)
      expect(gateCands.every(Boolean)).toBe(true)
      // Pick hitboxes (`material.visible === false`) must NOT be packed into gate batch entries.
      for (const cand of gateCands) {
        expect(cand.entries.every((e) => e.material.visible !== false)).toBe(true)
      }

      const joined = store.join([...beamCands, ...fenceCands, ...gateCands], 3)
      expect(joined.length).toBeGreaterThan(0)
      for (const c of [...beamCands, ...fenceCands, ...gateCands]) hideBatchedNode(c)

      // Pick hitbox mesh stays on SCENE_LAYER while visible meshes are hidden by the batch.
      const pickMeshes: Mesh[] = []
      sceneRegistry.nodes.get(gates[0]!.id)!.traverse((o) => {
        if (o instanceof Mesh && o.userData.pascalExport === 'strip') pickMeshes.push(o)
      })
      expect(pickMeshes.length).toBe(1)
      expect(pickMeshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)

      // Live override on a fence-gate releases its composite host fence too!
      useLiveNodeOverrides.getState().set(gates[0]!.id, { center: 2.3 })
      expect(collectBatchCandidate(fences[0]!.id)).toBeNull()
      const tinted = collectTintedNodes(new Set([fences[0]!.id, gates[0]!.id]))
      expect(tinted.has(fences[0]!.id)).toBe(true)
      expect(tinted.has(gates[0]!.id)).toBe(true)
    } finally {
      store.disposeAll()
      cleanupRegistry(registered)
      for (const o of objects) disposeObject3DResources(o)
    }
  })

  test('chimney, dormer, box-vent, and cupola paint hover previews release from batch; gutter drag releases downspout', () => {
    const levelNode = LevelNode.parse({})
    const roof = RoofNode.parse({ parentId: levelNode.id })
    const seg = RoofSegmentNode.parse({ parentId: roof.id, width: 10, depth: 8 })
    const chimney = ChimneyNode.parse({ parentId: seg.id, roofSegmentId: seg.id })
    const dormer = DormerNode.parse({ parentId: seg.id, roofSegmentId: seg.id })
    const dormerWin = WindowNode.parse({
      parentId: dormer.id,
      dormerId: dormer.id,
      dormerFace: 'front',
    })
    dormer.children = [dormerWin.id]
    const boxVent = BoxVentNode.parse({ parentId: seg.id, roofSegmentId: seg.id })
    const cupola = CupolaNode.parse({ parentId: seg.id, roofSegmentId: seg.id })
    const gutter = GutterNode.parse({
      parentId: seg.id,
      roofSegmentId: seg.id,
      outlets: [{ id: 'out_p', offset: 0, diameter: 0.08 }],
    })
    const downspout = DownspoutNode.parse({
      parentId: seg.id,
      roofSegmentId: seg.id,
      gutterId: gutter.id,
      outletId: 'out_p',
    })
    seg.children = [chimney.id, dormer.id, boxVent.id, cupola.id, gutter.id, downspout.id]
    roof.children = [seg.id]
    levelNode.children = [roof.id]
    useScene.setState({
      nodes: Object.fromEntries(
        [levelNode, roof, seg, chimney, dormer, dormerWin, boxVent, cupola, gutter, downspout].map(
          (n) => [n.id, n],
        ),
      ) as Record<AnyNodeId, AnyNode>,
    })

    const levelGroup = new Group()
    const registered: Array<[string, string]> = [[levelNode.id, 'level']]
    registerTree(levelNode.id, 'level', levelGroup)
    const geos: import('three').BufferGeometry[] = []

    const mountGrouped = (
      id: string,
      type: string,
      name: string,
      plain: import('@pascal-app/core/geometry').PlainGeometryResult,
    ) => {
      const g = new Group()
      const geo = plainToGroupedGeometry(plain)
      geos.push(geo)
      const mats = plain.materialSlots.map((slot) => materialForGeometrySlot(slot))
      const mesh = new Mesh(geo, mats)
      mesh.name = name
      g.add(mesh)
      levelGroup.add(g)
      registerTree(id, type, g)
      registered.push([id, type])
      return g
    }

    const chGroup = mountGrouped(
      chimney.id,
      'chimney',
      'chimney-body',
      buildPlainChimneyGeometry({
        node: chimney,
        deps: { segment: seg as unknown as JsonValue },
        detail: 'high',
        depsVersion: 't',
      }),
    )
    const dorGroup = mountGrouped(
      dormer.id,
      'dormer',
      'dormer-body',
      buildPlainDormerGeometry({
        node: dormer,
        deps: { segment: seg as unknown as JsonValue },
        detail: 'low',
        depsVersion: 't',
      }),
    )
    const bvGroup = mountGrouped(
      boxVent.id,
      'box-vent',
      'box-vent-surface',
      buildPlainBoxVentGeometry({ node: boxVent, detail: 'high', depsVersion: 't' }),
    )
    const cuGroup = mountGrouped(
      cupola.id,
      'cupola',
      'cupola-surface',
      buildPlainCupolaGeometry({ node: cupola, detail: 'high', depsVersion: 't' }),
    )

    try {
      const checks: Array<{
        node: AnyNode
        root: Group
        paint: {
          applyPreview: NonNullable<import('@pascal-app/core').PaintCapability['applyPreview']>
        }
        role: string
      }> = [
        { node: chimney, root: chGroup, paint: chimneyPaint as never, role: 'body' },
        { node: dormer, root: dorGroup, paint: dormerPaint as never, role: 'wall' },
        { node: boxVent, root: bvGroup, paint: boxVentPaint as never, role: 'top' },
        { node: cupola, root: cuGroup, paint: cupolaPaint as never, role: 'roof' },
      ]
      for (const check of checks) {
        expect(collectBatchCandidate(check.node.id)).not.toBeNull()
        const restore = check.paint.applyPreview({
          node: check.node,
          role: check.role,
          material: { properties: { color: '#ff0000' } },
          materialPreset: undefined,
          root: check.root,
        })
        expect(restore).not.toBeNull()
        expect(isSlotPaintPreviewActive(check.node.id)).toBe(true)
        expect(collectBatchCandidate(check.node.id)).toBeNull()
        restore!()
        expect(isSlotPaintPreviewActive(check.node.id)).toBe(false)
        expect(collectBatchCandidate(check.node.id)).not.toBeNull()
      }

      // Live override on dormer window releases its composite host dormer.
      useLiveNodeOverrides.getState().set(dormerWin.id, { width: 1.1 })
      expect(collectBatchCandidate(dormer.id)).toBeNull()
      useLiveNodeOverrides.getState().clearAll()
      expect(collectBatchCandidate(dormer.id)).not.toBeNull()

      // Live override on gutter marks downspout as having a busy host.
      useLiveNodeOverrides.getState().set(gutter.id, { length: 5 })
      const tinted = collectTintedNodes(new Set([gutter.id, downspout.id]))
      expect(tinted.has(downspout.id)).toBe(true)
    } finally {
      cleanupRegistry(registered)
      for (const g of geos) g.dispose()
    }
  })
})
