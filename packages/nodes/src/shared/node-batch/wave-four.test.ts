import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  CeilingNode,
  ColumnNode,
  DoorNode,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  SlabNode,
  sceneRegistry,
  useInteractive,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
  WindowNode,
  ZoneNode,
} from '@pascal-app/core'
import {
  clearMaterialCache,
  disposeObject3DResources,
  plainGeometryToObject3D,
  SCENE_LAYER,
} from '@pascal-app/viewer'
import {
  buildPlainCeilingGeometry,
  buildPlainDoorGeometry,
  buildPlainWindowGeometry,
  plainPartToOwnedGeometry,
} from '@pascal-app/viewer/geometry'
import {
  type BatchedMesh,
  BoxGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Raycaster,
  Vector3,
} from 'three'
import { ceilingPaint } from '../../ceiling/paint'
import { columnPaint } from '../../column/paint'
import { buildPlainColumnGeometry } from '../../column/plain-geometry'
import { doorPaint } from '../../door/paint'
import { builtinPlugin } from '../../index'
import { buildSlabGeometry } from '../../slab/geometry'
import { slabPaint } from '../../slab/paint'
import { resolveSlabGeometryContext } from '../../slab/plain-geometry'
import { wallPaint } from '../../wall/paint'
import { collectTintedWalls } from '../../wall/wall-batch-system'
import { windowPaint } from '../../window/paint'
import { isSlotPaintPreviewActive } from '../slot-paint'
import {
  collectBatchCandidate,
  collectTintedNodes,
  hideBatchedNode,
  revealBatchedNode,
} from './candidates'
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

function registerTree(id: string, type: string, object: Group | Mesh) {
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
  useLiveTransforms.getState().clearAll()
  const interactive = useInteractive.getState()
  for (const id of Object.keys(interactive.doorAnimations)) {
    interactive.cancelDoorAnimation(id as AnyNodeId)
  }
  for (const id of Object.keys(interactive.windowAnimations)) {
    interactive.cancelWindowAnimation(id as AnyNodeId)
  }
  resetNodeBatchState()
  clearMaterialCache()
})

describe('wave 4 door batching, paint identity, release, and animation', () => {
  test('repeated doors across walls and roof segments collapse draws into shared batches', () => {
    const levelNode = LevelNode.parse({})
    const wall = WallNode.parse({
      parentId: levelNode.id,
      start: [0, 0],
      end: [20, 0],
      thickness: 0.2,
      height: 2.8,
    })
    const roof = RoofNode.parse({ parentId: levelNode.id, position: [0, 2.8, 0] })
    const segment = RoofSegmentNode.parse({
      parentId: roof.id,
      width: 10,
      depth: 8,
      pitch: 30,
      wallHeight: 0.4,
    })

    const doors = [
      ...Array.from({ length: 8 }, (_, i) =>
        DoorNode.parse({
          parentId: wall.id,
          position: [2 + i * 2, 1.05, 0],
          doorType: 'hinged',
          width: 0.9,
          height: 2.1,
        }),
      ),
      ...Array.from({ length: 2 }, (_, i) =>
        DoorNode.parse({
          parentId: segment.id,
          roofSegmentId: segment.id,
          position: [-2 + i * 4, 1.05, 4],
          doorType: 'hinged',
          width: 0.9,
          height: 2.1,
        }),
      ),
    ]
    wall.children = doors.slice(0, 8).map((d) => d.id)
    segment.children = doors.slice(8).map((d) => d.id)
    roof.children = [segment.id]
    levelNode.children = [wall.id, roof.id]

    const nodes = Object.fromEntries(
      [levelNode, wall, roof, segment, ...doors].map((n) => [n.id, n]),
    ) as Record<AnyNodeId, AnyNode>
    useScene.setState({ nodes })

    const levelGroup = new Group()
    const wallGroup = new Group()
    const roofGroup = new Group()
    const segmentGroup = new Group()
    levelGroup.add(wallGroup, roofGroup)
    roofGroup.add(segmentGroup)

    const registered: Array<[string, string]> = [
      [levelNode.id, 'level'],
      [wall.id, 'wall'],
      [roof.id, 'roof'],
      [segment.id, 'roof-segment'],
    ]
    registerTree(levelNode.id, 'level', levelGroup)
    registerTree(wall.id, 'wall', wallGroup)
    registerTree(roof.id, 'roof', roofGroup)
    registerTree(segment.id, 'roof-segment', segmentGroup)

    const doorObjects: Mesh[] = []
    let sourceMeshes = 0
    for (const door of doors) {
      const root = new Mesh(
        new BoxGeometry(0.9, 2.1, 0.2),
        new MeshBasicMaterial({ visible: false }),
      )
      root.position.set(...door.position)
      const plain = buildPlainDoorGeometry({
        node: door,
        deps: { wallThickness: 0.2 },
        detail: 'high',
        depsVersion: 't',
      })
      const built = plainGeometryToObject3D(plain, door.id)
      for (const child of [...built.children]) root.add(child)
      root.traverse((obj) => {
        if (obj instanceof Mesh && obj !== root) {
          obj.layers.enable(SCENE_LAYER)
          sourceMeshes += 1
        }
      })
      if (door.roofSegmentId) segmentGroup.add(root)
      else wallGroup.add(root)
      registerTree(door.id, 'door', root)
      registered.push([door.id, 'door'])
      doorObjects.push(root)
    }
    levelGroup.updateMatrixWorld(true)

    const store = new NodeBatchStore((id) => (id === levelNode.id ? levelGroup : undefined))
    try {
      const candidates: BatchCandidate[] = []
      for (const door of doors) {
        const candidate = collectBatchCandidate(door.id)
        expect(candidate).not.toBeNull()
        candidates.push(candidate!)
      }
      // All 10 doors (8 wall-hosted + 2 roof-segment-hosted) qualify under level scope.
      expect(candidates).toHaveLength(10)

      const joined = store.join(candidates, 3)
      expect(joined.length).toBeGreaterThanOrEqual(30)
      for (const candidate of candidates) hideBatchedNode(candidate)

      const camera = new PerspectiveCamera(50, 1, 0.1, 100)
      camera.position.set(10, 5, 20)
      camera.lookAt(10, 1, 0)
      camera.updateMatrixWorld()

      const batchedDraws = countBatchedDraws(levelGroup, camera)
      // 10 identical doors (panel + frame + hardware = 40+ merged parts -> 4 draws total,
      // compared to 40 unbatched source draws and 300+ pre-Wave-4 meshes).
      expect(sourceMeshes).toBeLessThanOrEqual(50)
      expect(batchedDraws).toBeLessThanOrEqual(5)
    } finally {
      store.disposeAll()
      cleanupRegistry(registered)
      for (const obj of doorObjects) disposeObject3DResources(obj)
    }
  })

  test('door paint identity, preview release, live host override, and animation exclusion work', () => {
    const levelNode = LevelNode.parse({})
    const wall = WallNode.parse({
      parentId: levelNode.id,
      start: [0, 0],
      end: [6, 0],
      thickness: 0.2,
      height: 2.8,
    })
    const door = DoorNode.parse({
      parentId: wall.id,
      position: [3, 1.05, 0],
      doorType: 'hinged',
      width: 0.9,
      height: 2.1,
    })
    wall.children = [door.id]
    levelNode.children = [wall.id]
    useScene.setState({
      nodes: {
        [levelNode.id]: levelNode,
        [wall.id]: wall,
        [door.id]: door,
      } as Record<AnyNodeId, AnyNode>,
    })

    const levelGroup = new Group()
    const wallGroup = new Group()
    levelGroup.add(wallGroup)
    const root = new Mesh(new BoxGeometry(0.9, 2.1, 0.2), new MeshBasicMaterial({ visible: false }))
    root.position.set(...door.position)
    const plain = buildPlainDoorGeometry({
      node: door,
      deps: { wallThickness: 0.2 },
      detail: 'high',
      depsVersion: 't',
    })
    const built = plainGeometryToObject3D(plain, door.id)
    for (const child of [...built.children]) root.add(child)
    // Add cutout proxy so resolveSlotByReRaycast exercises the exact live paint path.
    const cutout = new Mesh(
      new BoxGeometry(0.9, 2.1, 0.25),
      new MeshBasicMaterial({ visible: false }),
    )
    cutout.name = 'cutout'
    root.add(cutout)
    wallGroup.add(root)
    levelGroup.updateMatrixWorld(true)

    const registered: Array<[string, string]> = [
      [levelNode.id, 'level'],
      [wall.id, 'wall'],
      [door.id, 'door'],
    ]
    registerTree(levelNode.id, 'level', levelGroup)
    registerTree(wall.id, 'wall', wallGroup)
    registerTree(door.id, 'door', root)

    try {
      // 1. Re-raycast paint identity resolves panel slot even when source meshes are draw-hidden by batching.
      const doorCandidate = collectBatchCandidate(door.id)
      expect(doorCandidate).not.toBeNull()
      hideBatchedNode(doorCandidate!)
      const ray = new Raycaster(new Vector3(3, 1.05, 2), new Vector3(0, 0, -1))
      const resolved = doorPaint.resolveRole({
        node: door,
        hit: { object: cutout, point: new Vector3(3, 1.05, 0.12) } as never,
        ray: ray.ray,
        root,
      })
      expect(resolved).toBe('panel')
      revealBatchedNode(door.id)

      // 2. Paint hover preview releases the door from batching and restores cleanly.
      expect(collectBatchCandidate(door.id)).not.toBeNull()
      const restore = doorPaint.applyPreview!({
        node: door,
        role: 'panel',
        material: { properties: { color: '#336699' } },
        materialPreset: undefined,
        root,
      })
      expect(restore).not.toBeNull()
      expect(isSlotPaintPreviewActive(door.id)).toBe(true)
      expect(collectBatchCandidate(door.id)).toBeNull()
      restore!()
      expect(isSlotPaintPreviewActive(door.id)).toBe(false)
      expect(collectBatchCandidate(door.id)).not.toBeNull()

      // 3. Live transform release on door & host wall override release.
      useLiveTransforms.getState().set(door.id, { position: [3.2, 1.05, 0] })
      expect(collectBatchCandidate(door.id)).toBeNull()
      useLiveTransforms.getState().clearAll()
      expect(collectBatchCandidate(door.id)).not.toBeNull()

      useLiveNodeOverrides.getState().set(wall.id, { thickness: 0.3 })
      const tinted = collectTintedNodes(new Set([wall.id, door.id]))
      expect(tinted.has(door.id)).toBe(true)
      useLiveNodeOverrides.getState().clearAll()

      // 4. Door animation excludes door from batching until cancelled.
      useInteractive.getState().startDoorAnimation(door.id, {
        field: 'swingAngle',
        from: 0,
        to: Math.PI / 2,
        startedAt: 0,
        durationMs: 300,
        persist: false,
      })
      expect(collectBatchCandidate(door.id)).toBeNull()
      useInteractive.getState().cancelDoorAnimation(door.id)
      expect(collectBatchCandidate(door.id)).not.toBeNull()
    } finally {
      cleanupRegistry(registered)
      disposeObject3DResources(root)
    }
  })
})

describe('wave 4 window batching, paint identity, release, and animation', () => {
  test('wall-hosted and level-hosted windows batch together and collapse opaque draws', () => {
    const levelNode = LevelNode.parse({})
    const wall = WallNode.parse({
      parentId: levelNode.id,
      start: [0, 0],
      end: [20, 0],
      thickness: 0.2,
      height: 3.0,
    })
    const windows = [
      ...Array.from({ length: 6 }, (_, i) =>
        WindowNode.parse({
          parentId: wall.id,
          position: [2 + i * 2.5, 1.4, 0],
          windowType: 'fixed',
          width: 1.2,
          height: 1.4,
          columnRatios: [1, 1, 1],
          rowRatios: [1, 1],
        }),
      ),
      ...Array.from({ length: 4 }, (_, i) =>
        WindowNode.parse({
          parentId: levelNode.id,
          position: [2 + i * 2.5, 4.2, 0],
          windowType: 'fixed',
          width: 1.2,
          height: 1.4,
          columnRatios: [1, 1, 1],
          rowRatios: [1, 1],
        }),
      ),
    ]
    wall.children = windows.slice(0, 6).map((w) => w.id)
    levelNode.children = [wall.id, ...windows.slice(6).map((w) => w.id)]

    const nodes = Object.fromEntries([levelNode, wall, ...windows].map((n) => [n.id, n])) as Record<
      AnyNodeId,
      AnyNode
    >
    useScene.setState({ nodes })

    const levelGroup = new Group()
    const wallGroup = new Group()
    levelGroup.add(wallGroup)

    const registered: Array<[string, string]> = [
      [levelNode.id, 'level'],
      [wall.id, 'wall'],
    ]
    registerTree(levelNode.id, 'level', levelGroup)
    registerTree(wall.id, 'wall', wallGroup)

    const winObjects: Mesh[] = []
    let sourceMeshes = 0
    for (const win of windows) {
      const root = new Mesh(
        new BoxGeometry(1.2, 1.4, 0.2),
        new MeshBasicMaterial({ visible: false }),
      )
      root.position.set(...win.position)
      const plain = buildPlainWindowGeometry({
        node: win,
        deps: { wallThickness: 0.2 },
        detail: 'high',
        depsVersion: 't',
      })
      const built = plainGeometryToObject3D(plain, win.id)
      for (const child of [...built.children]) root.add(child)
      root.traverse((obj) => {
        if (obj instanceof Mesh && obj !== root) {
          obj.layers.enable(SCENE_LAYER)
          sourceMeshes += 1
        }
      })
      if (win.parentId === wall.id) wallGroup.add(root)
      else levelGroup.add(root)
      registerTree(win.id, 'window', root)
      registered.push([win.id, 'window'])
      winObjects.push(root)
    }
    levelGroup.updateMatrixWorld(true)

    const store = new NodeBatchStore((id) => (id === levelNode.id ? levelGroup : undefined))
    try {
      const candidates: BatchCandidate[] = []
      for (const win of windows) {
        const candidate = collectBatchCandidate(win.id)
        expect(candidate).not.toBeNull()
        candidates.push(candidate!)
      }
      // All 10 windows (6 wall-hosted + 4 level-hosted) qualify under level scope.
      expect(candidates).toHaveLength(10)

      const joined = store.join(candidates, 3)
      // Frame + sill opaque parts across all 10 windows join (20 instances); glass stays transparent.
      expect(joined.length).toBe(20)
      for (const c of candidates) hideBatchedNode(c)

      const camera = new PerspectiveCamera(50, 1, 0.1, 100)
      camera.position.set(10, 5, 20)
      camera.lookAt(10, 2, 0)
      camera.updateMatrixWorld()

      // 10 windows * 3 merged meshes (frame + glass + sill) = 30 source meshes (vs 150+ pre-Wave-4).
      expect(sourceMeshes).toBe(30)
      // 20 opaque frame + sill instances collapse into 2 BatchedMesh draws.
      expect(countBatchedDraws(levelGroup, camera)).toBe(2)
    } finally {
      store.disposeAll()
      cleanupRegistry(registered)
      for (const obj of winObjects) disposeObject3DResources(obj)
    }
  })

  test('window paint identity, preview release, host wall override, and animation exclusion work', () => {
    const levelNode = LevelNode.parse({})
    const wall = WallNode.parse({
      parentId: levelNode.id,
      start: [0, 0],
      end: [6, 0],
      thickness: 0.2,
      height: 3.0,
    })
    const win = WindowNode.parse({
      parentId: wall.id,
      position: [3, 1.4, 0],
      windowType: 'casement',
      width: 1.2,
      height: 1.4,
    })
    wall.children = [win.id]
    levelNode.children = [wall.id]
    useScene.setState({
      nodes: {
        [levelNode.id]: levelNode,
        [wall.id]: wall,
        [win.id]: win,
      } as Record<AnyNodeId, AnyNode>,
    })

    const levelGroup = new Group()
    const wallGroup = new Group()
    levelGroup.add(wallGroup)
    const root = new Mesh(new BoxGeometry(1.2, 1.4, 0.2), new MeshBasicMaterial({ visible: false }))
    root.position.set(...win.position)
    const plain = buildPlainWindowGeometry({
      node: win,
      deps: { wallThickness: 0.2 },
      detail: 'high',
      depsVersion: 't',
    })
    const built = plainGeometryToObject3D(plain, win.id)
    for (const child of [...built.children]) root.add(child)
    const cutout = new Mesh(
      new BoxGeometry(1.2, 1.4, 0.25),
      new MeshBasicMaterial({ visible: false }),
    )
    cutout.name = 'cutout'
    root.add(cutout)
    wallGroup.add(root)
    levelGroup.updateMatrixWorld(true)

    const registered: Array<[string, string]> = [
      [levelNode.id, 'level'],
      [wall.id, 'wall'],
      [win.id, 'window'],
    ]
    registerTree(levelNode.id, 'level', levelGroup)
    registerTree(wall.id, 'wall', wallGroup)
    registerTree(win.id, 'window', root)

    try {
      // 1. Re-raycast resolves glass slot at window center even when batched source meshes are hidden.
      const candidate = collectBatchCandidate(win.id)
      expect(candidate).not.toBeNull()
      hideBatchedNode(candidate!)
      const ray = new Raycaster(new Vector3(3, 1.4, 2), new Vector3(0, 0, -1))
      const resolved = windowPaint.resolveRole({
        node: win,
        hit: { object: cutout, point: new Vector3(3, 1.4, 0.12) } as never,
        ray: ray.ray,
        root,
      })
      expect(resolved).toBe('glass')
      revealBatchedNode(win.id)

      // 2. Paint preview releases from batch and restores cleanly.
      const restore = windowPaint.applyPreview!({
        node: win,
        role: 'frame',
        material: { properties: { color: '#224466' } },
        materialPreset: undefined,
        root,
      })
      expect(restore).not.toBeNull()
      expect(isSlotPaintPreviewActive(win.id)).toBe(true)
      expect(collectBatchCandidate(win.id)).toBeNull()
      restore!()
      expect(isSlotPaintPreviewActive(win.id)).toBe(false)
      expect(collectBatchCandidate(win.id)).not.toBeNull()

      // 3. Live transform and host wall override release.
      useLiveTransforms.getState().set(win.id, { position: [3.2, 1.4, 0] })
      expect(collectBatchCandidate(win.id)).toBeNull()
      useLiveTransforms.getState().clearAll()
      expect(collectBatchCandidate(win.id)).not.toBeNull()

      useLiveNodeOverrides.getState().set(wall.id, { thickness: 0.3 })
      const tinted = collectTintedNodes(new Set([wall.id, win.id]))
      expect(tinted.has(win.id)).toBe(true)
      useLiveNodeOverrides.getState().clearAll()

      // 4. Window animation excludes window from batching until cancelled.
      useInteractive.getState().startWindowAnimation(win.id, {
        field: 'operationState',
        from: 0,
        to: 1,
        startedAt: 0,
        durationMs: 300,
        persist: false,
      })
      expect(collectBatchCandidate(win.id)).toBeNull()
      useInteractive.getState().cancelWindowAnimation(win.id)
      expect(collectBatchCandidate(win.id)).not.toBeNull()
    } finally {
      cleanupRegistry(registered)
      disposeObject3DResources(root)
    }
  })
})

describe('wave 4 column batching, paint identity, and release', () => {
  test('repeated decorated columns collapse into 1 draw per slot and release on paint/transform/override', () => {
    const levelNode = LevelNode.parse({})
    const columns = Array.from({ length: 6 }, (_, i) =>
      ColumnNode.parse({
        parentId: levelNode.id,
        position: [i * 3, 0, 0],
        crossSection: 'square',
        baseStyle: 'simple-square',
        capitalStyle: 'simple-slab',
        capitalBandCount: 2,
      }),
    )
    levelNode.children = columns.map((c) => c.id)

    useScene.setState({
      nodes: Object.fromEntries([levelNode, ...columns].map((n) => [n.id, n])) as Record<
        AnyNodeId,
        AnyNode
      >,
    })

    const levelGroup = new Group()
    const registered: Array<[string, string]> = [[levelNode.id, 'level']]
    registerTree(levelNode.id, 'level', levelGroup)

    const colObjects: Group[] = []
    let sourceMeshes = 0
    for (const col of columns) {
      const root = new Group()
      root.position.set(...col.position)
      const body = new Group()
      body.name = 'column-body'
      const plain = buildPlainColumnGeometry({
        node: col,
        deps: {},
        detail: 'high',
        depsVersion: 't',
      })
      const built = plainGeometryToObject3D(plain, col.id)
      for (const child of [...built.children]) body.add(child)
      body.traverse((obj) => {
        if (obj instanceof Mesh) {
          obj.layers.enable(SCENE_LAYER)
          sourceMeshes += 1
        }
      })
      root.add(body)
      levelGroup.add(root)
      registerTree(col.id, 'column', root)
      registered.push([col.id, 'column'])
      colObjects.push(root)
    }
    levelGroup.updateMatrixWorld(true)

    const store = new NodeBatchStore((id) => (id === levelNode.id ? levelGroup : undefined))
    try {
      const candidates: BatchCandidate[] = []
      for (const col of columns) {
        const candidate = collectBatchCandidate(col.id)
        expect(candidate).not.toBeNull()
        candidates.push(candidate!)
      }
      // 6 decorated columns * 3 merged slots (base, shaft, capital) = 18 meshes (vs 126 pre-Wave-4!).
      expect(sourceMeshes).toBe(18)

      const joined = store.join(candidates, 3)
      expect(joined.length).toBe(18)
      for (const c of candidates) hideBatchedNode(c)

      const camera = new PerspectiveCamera(50, 1, 0.1, 100)
      camera.position.set(8, 3, 15)
      camera.lookAt(8, 1.5, 0)
      camera.updateMatrixWorld()

      // 18 instances collapse into 3 BatchedMesh draws (base, shaft, capital).
      expect(countBatchedDraws(levelGroup, camera)).toBe(3)

      // Paint hover preview releases the column and restores cleanly.
      const firstCol = columns[0]!
      const firstRoot = colObjects[0]!
      revealBatchedNode(firstCol.id)
      const restore = columnPaint.applyPreview!({
        node: firstCol,
        role: 'capital',
        material: { properties: { color: '#cc5500' } },
        materialPreset: undefined,
        root: firstRoot,
      })
      expect(restore).not.toBeNull()
      expect(isSlotPaintPreviewActive(firstCol.id)).toBe(true)
      expect(collectBatchCandidate(firstCol.id)).toBeNull()
      restore!()
      expect(isSlotPaintPreviewActive(firstCol.id)).toBe(false)
      expect(collectBatchCandidate(firstCol.id)).not.toBeNull()

      // Live transform and live node override release the column.
      useLiveTransforms.getState().set(firstCol.id, { position: [0.5, 0, 0] })
      expect(collectBatchCandidate(firstCol.id)).toBeNull()
      useLiveTransforms.getState().clearAll()
      expect(collectBatchCandidate(firstCol.id)).not.toBeNull()

      useLiveNodeOverrides.getState().set(firstCol.id, { height: 3.5 })
      expect(collectBatchCandidate(firstCol.id)).toBeNull()
      useLiveNodeOverrides.getState().clearAll()
      expect(collectBatchCandidate(firstCol.id)).not.toBeNull()
    } finally {
      store.disposeAll()
      cleanupRegistry(registered)
      for (const obj of colObjects) disposeObject3DResources(obj)
    }
  })
})

describe('wave 4 ceiling batching, paint preview release, and live overrides', () => {
  test('ceilings join surface batches and release cleanly on paint preview, transform, and override', () => {
    const levelNode = LevelNode.parse({ height: 2.8 })
    const ceilings = Array.from({ length: 4 }, (_, i) =>
      CeilingNode.parse({
        parentId: levelNode.id,
        polygon: [
          [i * 4, 0],
          [i * 4 + 3, 0],
          [i * 4 + 3, 3],
          [i * 4, 3],
        ],
        height: 2.8,
      }),
    )
    levelNode.children = ceilings.map((c) => c.id)
    const nodes = Object.fromEntries([levelNode, ...ceilings].map((n) => [n.id, n])) as Record<
      AnyNodeId,
      AnyNode
    >
    useScene.setState({ nodes })

    const levelGroup = new Group()
    const registered: Array<[string, string]> = [[levelNode.id, 'level']]
    registerTree(levelNode.id, 'level', levelGroup)

    const sharedMat = new MeshBasicMaterial({ color: '#eeeeee' })
    const ceilingMeshes: Mesh[] = []
    for (const c of ceilings) {
      const plain = buildPlainCeilingGeometry({
        node: c,
        deps: {},
        detail: 'high',
        depsVersion: 't',
      })
      const mesh = new Mesh(plainPartToOwnedGeometry(plain.parts[0]!), sharedMat)
      mesh.castShadow = true
      mesh.receiveShadow = true
      mesh.position.y = c.height - 0.01
      mesh.userData.paintRole = 'surface'
      mesh.layers.enable(SCENE_LAYER)
      levelGroup.add(mesh)
      registerTree(c.id, 'ceiling', mesh)
      registered.push([c.id, 'ceiling'])
      ceilingMeshes.push(mesh)
    }
    levelGroup.updateMatrixWorld(true)

    const store = new NodeBatchStore((id) => (id === levelNode.id ? levelGroup : undefined))
    try {
      const candidates = ceilings.map((c) => {
        const cand = collectBatchCandidate(c.id)
        expect(cand).not.toBeNull()
        return cand!
      })
      const joined = store.join(candidates, 3)
      expect(joined.length).toBe(4)

      // Paint hover preview releases the ceiling from batching via withSlotPaintPreview.
      const target = ceilings[0]!
      const targetMesh = ceilingMeshes[0]!
      const restore = ceilingPaint.applyPreview!({
        node: target,
        role: 'surface',
        material: { preset: 'custom', properties: { color: '#336699' } } as never,
        materialPreset: undefined,
        root: targetMesh,
      })
      expect(restore).not.toBeNull()
      expect(isSlotPaintPreviewActive(target.id)).toBe(true)
      expect(collectBatchCandidate(target.id)).toBeNull()
      restore!()
      expect(isSlotPaintPreviewActive(target.id)).toBe(false)
      expect(collectBatchCandidate(target.id)).not.toBeNull()

      // Live transform & live override release the ceiling cleanly.
      useLiveTransforms.getState().set(target.id, { position: [1, 0, 0] })
      expect(collectBatchCandidate(target.id)).toBeNull()
      useLiveTransforms.getState().clearAll()
      expect(collectBatchCandidate(target.id)).not.toBeNull()

      useLiveNodeOverrides.getState().set(target.id, { height: 3.1 })
      expect(collectBatchCandidate(target.id)).toBeNull()
      useLiveNodeOverrides.getState().clearAll()
      expect(collectBatchCandidate(target.id)).not.toBeNull()
    } finally {
      store.disposeAll()
      cleanupRegistry(registered)
      for (const m of ceilingMeshes) m.geometry.dispose()
      sharedMat.dispose()
    }
  })
})

describe('wave 4 slab batching, floor-plate paint preview release, and live overrides', () => {
  test('slabs join surface batches and release cleanly on surface/room paint preview, transform, and override', () => {
    const levelNode = LevelNode.parse({ height: 2.8 })
    const zone = ZoneNode.parse({
      parentId: levelNode.id,
      name: 'Living Room',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
    })
    const slabs = Array.from({ length: 3 }, (_, i) =>
      SlabNode.parse({
        parentId: levelNode.id,
        polygon: [
          [i * 5, 0],
          [i * 5 + 4, 0],
          [i * 5 + 4, 4],
          [i * 5, 4],
        ],
        elevation: 0.05,
        ...(i === 0 ? { plateRole: 'base' as const, boundary: 'auto' as const } : {}),
      }),
    )
    levelNode.children = [zone.id, ...slabs.map((s) => s.id)]
    const nodes = Object.fromEntries([levelNode, zone, ...slabs].map((n) => [n.id, n])) as Record<
      AnyNodeId,
      AnyNode
    >
    useScene.setState({ nodes })

    const levelGroup = new Group()
    const registered: Array<[string, string]> = [[levelNode.id, 'level']]
    registerTree(levelNode.id, 'level', levelGroup)

    const slabRoots: Group[] = []
    for (const s of slabs) {
      const root = buildSlabGeometry(s, resolveSlabGeometryContext(s, nodes), 'rendered', false)
      root.traverse((obj) => {
        if (obj instanceof Mesh) {
          obj.userData.__fromGeometry = true
          obj.layers.enable(SCENE_LAYER)
        }
      })
      levelGroup.add(root)
      registerTree(s.id, 'slab', root)
      registered.push([s.id, 'slab'])
      slabRoots.push(root)
    }
    levelGroup.updateMatrixWorld(true)

    const store = new NodeBatchStore((id) => (id === levelNode.id ? levelGroup : undefined))
    try {
      const candidates = slabs.map((s) => {
        const cand = collectBatchCandidate(s.id)
        expect(cand).not.toBeNull()
        return cand!
      })
      const joined = store.join(candidates, 3)
      expect(joined.length).toBeGreaterThanOrEqual(slabs.length)

      // 1. Plain slab surface paint hover preview releases the slab from batching.
      const plainSlab = slabs[1]!
      const plainRoot = slabRoots[1]!
      const restorePlain = slabPaint.applyPreview!({
        node: plainSlab,
        role: 'surface',
        material: { preset: 'custom', properties: { color: '#778899' } } as never,
        materialPreset: undefined,
        root: plainRoot,
      })
      expect(restorePlain).not.toBeNull()
      expect(isSlotPaintPreviewActive(plainSlab.id)).toBe(true)
      expect(collectBatchCandidate(plainSlab.id)).toBeNull()
      restorePlain!()
      expect(isSlotPaintPreviewActive(plainSlab.id)).toBe(false)
      expect(collectBatchCandidate(plainSlab.id)).not.toBeNull()

      // 2. Floor plate room:<zoneId> hover preview releases via withSlotPaintPreview.
      const basePlate = slabs[0]!
      const baseRoot = slabRoots[0]!
      const restoreRoom = slabPaint.applyPreview!({
        node: basePlate,
        role: `room:${zone.id}`,
        material: { preset: 'custom', properties: { color: '#aa6633' } } as never,
        materialPreset: undefined,
        root: baseRoot,
      })
      expect(restoreRoom).not.toBeNull()
      expect(isSlotPaintPreviewActive(basePlate.id)).toBe(true)
      expect(collectBatchCandidate(basePlate.id)).toBeNull()
      restoreRoom!()
      expect(isSlotPaintPreviewActive(basePlate.id)).toBe(false)
      expect(collectBatchCandidate(basePlate.id)).not.toBeNull()

      // 3. Live transform and live node override release the slab cleanly.
      useLiveTransforms.getState().set(plainSlab.id, { position: [0.5, 0, 0] })
      expect(collectBatchCandidate(plainSlab.id)).toBeNull()
      useLiveTransforms.getState().clearAll()
      expect(collectBatchCandidate(plainSlab.id)).not.toBeNull()

      useLiveNodeOverrides.getState().set(plainSlab.id, { elevation: 0.25 })
      expect(collectBatchCandidate(plainSlab.id)).toBeNull()
      useLiveNodeOverrides.getState().clearAll()
      expect(collectBatchCandidate(plainSlab.id)).not.toBeNull()
    } finally {
      store.disposeAll()
      cleanupRegistry(registered)
      for (const root of slabRoots) disposeObject3DResources(root)
    }
  })
})

describe('wave 4 wall batch release on paint preview, live transform, and live override', () => {
  test('collectTintedWalls immediately releases batched walls for paint preview, live transforms, and overrides', () => {
    const levelNode = LevelNode.parse({ height: 2.8 })
    const wall = WallNode.parse({
      parentId: levelNode.id,
      start: [0, 0],
      end: [5, 0],
      height: 2.8,
      thickness: 0.2,
    })
    levelNode.children = [wall.id]
    useScene.setState({
      nodes: { [levelNode.id]: levelNode, [wall.id]: wall } as Record<AnyNodeId, AnyNode>,
    })

    const wallGeo = new BoxGeometry(5, 2.8, 0.2)
    wallGeo.clearGroups()
    wallGeo.addGroup(0, wallGeo.index!.count, 1)
    const mats = [
      new MeshBasicMaterial({ color: '#cccccc' }),
      new MeshBasicMaterial({ color: '#eeeeee' }),
      new MeshBasicMaterial({ color: '#dddddd' }),
    ]
    const wallMesh = new Mesh(wallGeo, mats)
    const registered: Array<[string, string]> = [[wall.id, 'wall']]
    registerTree(wall.id, 'wall', wallMesh)
    const wallIds = new Set<string>([wall.id])

    try {
      expect(collectTintedWalls(wallIds).has(wall.id)).toBe(false)

      // 1. Paint hover preview releases the wall via withSlotPaintPreview.
      const restore = wallPaint.applyPreview!({
        node: wall,
        role: 'a',
        material: { preset: 'custom', properties: { color: '#335577' } } as never,
        materialPreset: undefined,
        root: wallMesh,
      })
      expect(restore).not.toBeNull()
      expect(isSlotPaintPreviewActive(wall.id)).toBe(true)
      expect(collectTintedWalls(wallIds).has(wall.id)).toBe(true)
      restore!()
      expect(isSlotPaintPreviewActive(wall.id)).toBe(false)
      expect(collectTintedWalls(wallIds).has(wall.id)).toBe(false)

      // 2. Live transform immediately releases the wall.
      useLiveTransforms.getState().set(wall.id, { position: [1, 0, 0] })
      expect(collectTintedWalls(wallIds).has(wall.id)).toBe(true)
      useLiveTransforms.getState().clearAll()
      expect(collectTintedWalls(wallIds).has(wall.id)).toBe(false)

      // 3. Live node override immediately releases the wall.
      useLiveNodeOverrides.getState().set(wall.id, { thickness: 0.35 })
      expect(collectTintedWalls(wallIds).has(wall.id)).toBe(true)
      useLiveNodeOverrides.getState().clearAll()
      expect(collectTintedWalls(wallIds).has(wall.id)).toBe(false)
    } finally {
      cleanupRegistry(registered)
      wallGeo.dispose()
      for (const m of mats) m.dispose()
    }
  })
})
