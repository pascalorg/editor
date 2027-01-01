import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  createTerrainField,
  emitter,
  encodeTerrainField,
  getLevelElevations,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { type SceneViewPose, sceneViewPlan } from '@pascal-app/core/agent-operations'
import {
  BuildingNode,
  CeilingNode,
  ItemNode,
  LevelNode,
  SiteNode,
  SlabNode,
  WallNode,
  ZoneNode,
} from '@pascal-app/core/schema'
import * as viewer from '@pascal-app/viewer'
import {
  createRoomIsolationController,
  groundWindowBoxNow,
  heldReasons,
  hideFromScene,
  registerCompiledFrameSync,
  SCENE_LAYER,
  SITE_GROUND,
  sceneMaskIgnoring,
  setGroundWindow,
  temporarilyLiftManualRoomIsolation,
  useViewer,
} from '@pascal-app/viewer'
import { RenderCompiler } from '@pascal-app/viewer/engine'
import { type RootState, useThree } from '@react-three/fiber'
import { create } from '@react-three/test-renderer'
import { createElement, Fragment } from 'react'
import {
  Box3,
  BoxGeometry,
  Group,
  Layers,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  OrthographicCamera,
  PerspectiveCamera,
  PlaneGeometry,
  Raycaster,
  Scene,
  Vector2,
  Vector3,
} from 'three'
import { CanvasTarget, ClippingGroup, type WebGPURenderer } from 'three/webgpu'
import hillside from '../../../../core/src/lib/__fixtures__/owner-hillside-grade.json'
import { startSceneLoad } from '../../hooks/use-scene-arriving'
import { fixtureWithFloors } from '../../lib/__fixtures__/fixture-with-floors'
import victorSeattle from '../../lib/__fixtures__/owner-victor-seattle-parking.json'
import villaAurelia from '../../lib/__fixtures__/owner-villa-aurelia-basement.json'
import { captureSnapshotScene } from './snapshot-capture'
import {
  atCaptureSize,
  captureDimensions,
  captureHiddenTypes,
  captureKeepsBatches,
  captureRequiresLod0,
  capturesOrthographically,
  exteriorGroundForCapture,
  interiorCutaway,
  presentFinished,
  presentWhileCapturing,
  pumpFrames,
  ThumbnailGenerator,
  tileGrid,
  untilSceneBuilt,
} from './thumbnail-generator'

type FakeCanvas = { width: number; height: number; style: Record<string, string> }

const realDocument = (globalThis as { document?: unknown }).document

beforeEach(() => {
  ;(globalThis as { document?: unknown }).document = {
    createElement: (): FakeCanvas => ({ width: 0, height: 0, style: {} }),
  }
})

afterEach(() => {
  ;(globalThis as { document?: unknown }).document = realDocument
})

/** The part of three's renderer a capture's passes size themselves from. */
function fakeRenderer(canvas: FakeCanvas, pixelRatio: number) {
  const [cssWidth, cssHeight] = [canvas.width / pixelRatio, canvas.height / pixelRatio]
  let target = new CanvasTarget(canvas as unknown as HTMLCanvasElement)
  target.setPixelRatio(pixelRatio)
  target.setSize(cssWidth, cssHeight, false)
  const renderer = {
    getCanvasTarget: () => target,
    setCanvasTarget: (next: CanvasTarget) => {
      target = next
    },
    getDrawingBufferSize: (v: Vector2) => target.getDrawingBufferSize(v),
    get domElement() {
      return target.domElement
    },
  }
  return renderer as unknown as WebGPURenderer & typeof renderer
}

describe('supersampled capture', () => {
  test('an explicit camera renders at the requested resolution and aspect without resizing the pane', () => {
    const live: FakeCanvas = { width: 800, height: 1000, style: {} }
    const renderer = fakeRenderer(live, 1)
    const position: [number, number, number] = [2, 1, 3]
    const target: [number, number, number] = [0, 0, 0]
    for (const pose of [
      { perspective: { position, target, fov: 35 } },
      { ortho: { position, target, viewWidth: 4 } },
    ]) {
      const size = captureDimensions(
        [800, 1000],
        { ...pose, standardSize: { w: 1920, h: 1280 } },
        24_000_000,
      )
      expect(size).toEqual([1920, 1280])
      const buffer = atCaptureSize(renderer, ...size, () =>
        renderer.getDrawingBufferSize(new Vector2()).toArray(),
      )
      expect(buffer).toEqual([1920, 1280])
      expect([live.width, live.height]).toEqual([800, 1000])
    }
    expect(
      captureDimensions([800, 1000], { standardSize: { w: 1920, h: 1280 } }, 24_000_000),
    ).toEqual([800, 1000])
    expect(captureDimensions([800, 1000], { supersample: 2 }, 24_000_000)).toEqual([1600, 2000])
    expect(captureDimensions([6000, 4000], { supersample: 2 }, 6_000_000)).toEqual([3000, 2000])
  })

  test('renders at its own size while the live canvas keeps its size', () => {
    // a 1.5 dpr screen: the old capture resized the live canvas with drawing
    // buffer pixels where CSS pixels were due — 3× during the capture, 1.5×
    // after it, compounding capture after capture
    const live: FakeCanvas = { width: 1156, height: 791, style: {} }
    const renderer = fakeRenderer(live, 1.5)
    const liveTarget = renderer.getCanvasTarget()

    const seen = atCaptureSize(renderer, 2312, 1582, () => {
      expect(live.width).toBe(1156)
      expect(live.height).toBe(791)
      return {
        buffer: renderer.getDrawingBufferSize(new Vector2()).toArray(),
        canvas: [renderer.domElement.width, renderer.domElement.height],
      }
    })

    expect(seen.buffer).toEqual([2312, 1582])
    expect(seen.canvas).toEqual([2312, 1582])
    expect(renderer.getCanvasTarget()).toBe(liveTarget)
    expect([live.width, live.height]).toEqual([1156, 791])
    expect(renderer.getDrawingBufferSize(new Vector2()).toArray()).toEqual([1156, 791])
  })

  test('puts the live canvas target back when the render throws', () => {
    const live: FakeCanvas = { width: 800, height: 600, style: {} }
    const renderer = fakeRenderer(live, 1)
    const liveTarget = renderer.getCanvasTarget()
    expect(() =>
      atCaptureSize(renderer, 1600, 1200, () => {
        throw new Error('pipeline failed')
      }),
    ).toThrow('pipeline failed')
    expect(renderer.getCanvasTarget()).toBe(liveTarget)
    expect([live.width, live.height]).toEqual([800, 600])
  })

  test('a capture at the canvas size renders through the live target', () => {
    const live: FakeCanvas = { width: 800, height: 600, style: {} }
    const renderer = fakeRenderer(live, 1)
    const liveTarget = renderer.getCanvasTarget()
    const during = atCaptureSize(renderer, 800, 600, () => renderer.getCanvasTarget())
    expect(during).toBe(liveTarget)
  })
})

/** R3F's `advance` with `frameloop="never"`: the delta is the timestamp less the clock's elapsed time. */
function fakeLoop(startSeconds: number) {
  const clock = { elapsedTime: startSeconds, oldTime: startSeconds }
  const deltas: number[] = []
  const advance = (timestamp: number) => {
    deltas.push(timestamp - clock.elapsedTime)
    clock.oldTime = clock.elapsedTime
    clock.elapsedTime = timestamp
  }
  return { clock, deltas, advance }
}

describe('frames a capture runs by hand', () => {
  test('never hand the next real frame a delta it did not earn', async () => {
    // the viewer's frame limiter drives R3F's clock in seconds since it
    // mounted; performance.now() is milliseconds since the page loaded
    const loop = fakeLoop(330.62)
    await pumpFrames(loop.advance, loop.clock, 2)
    // the frame limiter's next frame, one 50 fps interval on
    loop.advance(330.64)
    expect(loop.deltas).toHaveLength(3)
    expect(loop.deltas[0]).toBeCloseTo(0.001, 9)
    expect(loop.deltas[1]).toBeCloseTo(0.001, 9)
    expect(loop.deltas[2]).toBeCloseTo(0.02, 9)
    expect(loop.clock.elapsedTime).toBe(330.64)
  })

  test('put the clock back when a frame throws', async () => {
    const loop = fakeLoop(12)
    const failing = () => {
      throw new Error('a system failed')
    }
    await expect(pumpFrames(failing, loop.clock, 1)).rejects.toThrow('a system failed')
    expect(loop.clock.elapsedTime).toBe(12)
  })
})

describe('a sheet capture session', () => {
  test('shows the finished house whatever view the user was in, then puts the view back', () => {
    const viewer = useViewer.getState()
    viewer.setWallMode('down')
    viewer.setLevelMode('exploded')
    viewer.setRenderQuality('low')
    viewer.setTextures(false)
    viewer.setColorPreset('white')
    viewer.setTimeOfDay('night')
    viewer.setWeather('overcast')
    const view = () => {
      const { wallMode, levelMode, renderQuality, textures, colorPreset, timeOfDay, weather } =
        useViewer.getState()
      return { wallMode, levelMode, renderQuality, textures, colorPreset, timeOfDay, weather }
    }
    // the quality stays the user's: the capture brings its own AO

    const restore = presentFinished()
    expect(view()).toEqual({
      wallMode: 'up',
      levelMode: 'stacked',
      renderQuality: 'low',
      textures: true,
      colorPreset: 'clay',
      timeOfDay: 'midday',
      weather: 'fair',
    })

    restore()
    expect(view()).toEqual({
      wallMode: 'down',
      levelMode: 'exploded',
      renderQuality: 'low',
      textures: false,
      colorPreset: 'white',
      timeOfDay: 'night',
      weather: 'overcast',
    })
  })

  test('leaves a view already finished untouched', () => {
    const viewer = useViewer.getState()
    viewer.setWallMode('up')
    viewer.setLevelMode('stacked')
    viewer.setTextures(true)
    viewer.setColorPreset('clay')
    viewer.setTimeOfDay('midday')
    viewer.setWeather('fair')
    let writes = 0
    const unsubscribe = useViewer.subscribe(() => {
      writes++
    })
    presentFinished()()
    unsubscribe()
    expect(writes).toBe(0)
  })

  test('holds the day/night cycle at midday, then lets it run on from where it was', () => {
    const viewer = useViewer.getState()
    viewer.setTimeOfDay('midday')
    useViewer.setState({ timeOfDayMinutes: 1200, dayNightCycle: true })
    const restore = presentFinished()
    expect(useViewer.getState()).toMatchObject({ timeOfDayMinutes: null, dayNightCycle: false })
    restore()
    expect(useViewer.getState()).toMatchObject({ timeOfDayMinutes: 1200, dayNightCycle: true })
    viewer.setTimeOfDay('midday')
  })

  // A sheet's pictures and an agent's view can overlap: the user's view is the one before the
  // first, never a run's finished presentation.
  test('runs that overlap present once and put the view back after the last', () => {
    const session = (owner: string, active: boolean) =>
      emitter.emit('camera-controls:capture-session', { owner, active })
    const steps: string[] = []
    const stop = presentWhileCapturing(() => {
      steps.push('present')
      return () => steps.push('restore')
    })
    session('sheets-a', true)
    session('view-b', true)
    session('sheets-a', false)
    expect(steps).toEqual(['present'])
    session('nobody', false)
    session('view-b', false)
    expect(steps).toEqual(['present', 'restore'])
    session('view-c', true)
    stop()
    expect(steps).toEqual(['present', 'restore', 'present', 'restore'])
    session('view-c', false)
    expect(steps).toHaveLength(4)
  })

  // The generator mounted while a sheet captures (a remount, the editor opened mid-run): the run's
  // finished presentation from the first frame, the user's view back at its end.
  test('a run already on when the generator mounts is presented at once', () => {
    emitter.emit('camera-controls:capture-session', { owner: 'sheets-early', active: true })
    const steps: string[] = []
    const stop = presentWhileCapturing(() => {
      steps.push('present')
      return () => steps.push('restore')
    })
    expect(steps).toEqual(['present'])
    emitter.emit('camera-controls:capture-session', { owner: 'sheets-early', active: false })
    expect(steps).toEqual(['present', 'restore'])
    stop()
    expect(steps).toEqual(['present', 'restore'])
  })
})

describe('a print-size picture past one render pass', () => {
  test('fits one pass: one tile, the whole picture', () => {
    expect(tileGrid(3209, 2588, 4096)).toEqual([
      { x: 0, y: 0, w: 3209, h: 2588, inner: { x: 0, y: 0, w: 3209, h: 2588 } },
    ])
  })

  test('splits into equal tiles that cover every pixel once, each rendering past its seams', () => {
    // a 200 ppi elevation on Arch D: 22.1 in across
    const width = 4423
    const height = 3567
    const tiles = tileGrid(width, height, 4096)
    expect(tiles).toHaveLength(2)
    let covered = 0
    for (const tile of tiles) {
      expect(tile.w).toBeLessThanOrEqual(4096)
      expect(tile.h).toBeLessThanOrEqual(4096)
      // the rendered rect holds the contributed one, on the picture
      expect(tile.x).toBeLessThanOrEqual(tile.inner.x)
      expect(tile.x + tile.w).toBeGreaterThanOrEqual(tile.inner.x + tile.inner.w)
      expect(tile.x).toBeGreaterThanOrEqual(0)
      expect(tile.x + tile.w).toBeLessThanOrEqual(width)
      covered += tile.inner.w * tile.inner.h
    }
    expect(covered).toBe(width * height)
    const [left, right] = tiles as [(typeof tiles)[number], (typeof tiles)[number]]
    expect(left.inner.x + left.inner.w).toBe(right.inner.x)
    // the seam: each side renders the other's first pixels too
    expect(left.x + left.w - (left.inner.x + left.inner.w)).toBeGreaterThan(0)
    expect(right.inner.x - right.x).toBeGreaterThan(0)
  })
})

describe('an interior view of a floor', () => {
  /** A two-storey house as the editor holds it: the scene graph, and each node's object. */
  function house() {
    const ground = LevelNode.parse({ id: 'level_ground', parentId: 'building_h', level: 0 })
    const upper = LevelNode.parse({ id: 'level_upper', parentId: 'building_h', level: 1 })
    const building = BuildingNode.parse({ id: 'building_h', children: [ground.id, upper.id] })
    const wall = WallNode.parse({
      id: 'wall_ground',
      parentId: ground.id,
      start: [0, 0],
      end: [6, 0],
    })
    const ceiling = CeilingNode.parse({
      id: 'ceiling_ground',
      parentId: ground.id,
      polygon: [
        [0, 0],
        [6, 0],
        [6, 4],
        [0, 4],
      ],
    })
    ground.children = [wall.id, ceiling.id]
    const nodes = Object.fromEntries(
      [building, ground, upper, wall, ceiling].map((node) => [node.id, node]),
    ) as Record<string, AnyNode>
    useScene.setState({ nodes } as never)
    const objects = Object.fromEntries(
      [ground, upper, ceiling].map((node) => [node.id, new Group()]),
    ) as Record<string, Group>
    const wallMesh = new Mesh()
    wallMesh.layers.set(SCENE_LAYER)
    objects.level_ground!.add(wallMesh, objects.ceiling_ground!)
    for (const [id, object] of Object.entries({ ...objects, wall_ground: wallMesh }))
      sceneRegistry.nodes.set(id, object)
    return { objects, wallMesh }
  }

  afterEach(() => {
    for (const id of ['level_ground', 'level_upper', 'ceiling_ground', 'wall_ground'])
      sceneRegistry.nodes.delete(id)
  })

  test('leaves the rest of the house out and cuts the floor, for the one render', () => {
    const { objects, wallMesh } = house()
    hideFromScene(wallMesh, 'isolated')
    const restorers: (() => void)[] = []
    interiorCutaway('level_ground', (restore) => restorers.push(restore))

    expect(objects.level_upper!.visible).toBe(true)
    expect(objects.level_upper!.layers.isEnabled(SCENE_LAYER)).toBe(false)
    expect(objects.ceiling_ground!.visible).toBe(true)
    expect(objects.ceiling_ground!.layers.isEnabled(SCENE_LAYER)).toBe(false)
    const [cut] = objects.level_ground!.children as ClippingGroup[]
    expect(objects.level_ground!.children).toHaveLength(1)
    expect(cut).toBeInstanceOf(ClippingGroup)
    expect(cut!.clipShadows).toBe(true)
    // Walls stand below the plane: y = 0.65 × a 2.5 m storey.
    const [plane] = cut!.clippingPlanes
    expect(plane!.normal.toArray()).toEqual([0, -1, 0])
    expect(plane!.constant).toBeCloseTo(1.625, 6)
    expect(cut!.children).toContain(wallMesh)
    // The user isolated something else: the floor still shows whole.
    expect(wallMesh.layers.test(new Layers())).toBe(true)

    for (const restore of restorers.reverse()) restore()
    expect(objects.level_upper!.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(objects.ceiling_ground!.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(objects.level_ground!.children).toEqual([wallMesh, objects.ceiling_ground!])
    expect(wallMesh.layers.test(new Layers())).toBe(false)
  })

  test('a floor asked for whole is not cut, and keeps its ceiling', () => {
    const { objects, wallMesh } = house()
    const restorers: (() => void)[] = []
    interiorCutaway({ levelId: 'level_ground', cutaway: false }, (restore) =>
      restorers.push(restore),
    )
    expect(objects.level_ground!.children).toEqual([wallMesh, objects.ceiling_ground!])
    expect(objects.ceiling_ground!.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(objects.level_upper!.layers.isEnabled(SCENE_LAYER)).toBe(false)
    for (const restore of restorers.reverse()) restore()
  })

  test('refuses a floor the editor has not built', () => {
    house()
    sceneRegistry.nodes.delete('level_ground')
    expect(() => interiorCutaway('level_ground', () => {})).toThrow('not built yet')
  })

  test('capture transaction while Room A is manually isolated captures Room B, exterior, Room A, clips compiled storeys, and recovers losslessly after a failed tile', async () => {
    const previousScene = useScene.getState()
    const bldg = BuildingNode.parse({ id: 'building_tx', children: ['level_tx0', 'level_tx1'] })
    const lv0 = LevelNode.parse({
      id: 'level_tx0',
      parentId: bldg.id,
      level: 0,
      children: ['zone_tx_a', 'zone_tx_b', 'wall_tx_a', 'wall_tx_b', 'item_tx_a', 'item_tx_b'],
    })
    const lv1 = LevelNode.parse({ id: 'level_tx1', parentId: bldg.id, level: 1, children: [] })
    const zoneA = ZoneNode.parse({
      id: 'zone_tx_a',
      parentId: lv0.id,
      name: 'Room A',
      polygon: [
        [0, 0],
        [5, 0],
        [5, 4],
        [0, 4],
      ],
    })
    const zoneB = ZoneNode.parse({
      id: 'zone_tx_b',
      parentId: lv0.id,
      name: 'Room B',
      polygon: [
        [5, 0],
        [10, 0],
        [10, 4],
        [5, 4],
      ],
    })
    const wallA = WallNode.parse({
      id: 'wall_tx_a',
      parentId: lv0.id,
      start: [0, 0],
      end: [0, 4],
    })
    const wallB = WallNode.parse({
      id: 'wall_tx_b',
      parentId: lv0.id,
      start: [10, 0],
      end: [10, 4],
    })
    const itemA = ItemNode.parse({
      id: 'item_tx_a',
      parentId: lv0.id,
      position: [2, 0, 2],
      asset: {
        id: 'chair',
        category: 'furniture',
        name: 'Chair',
        dimensions: [1, 1, 1],
        src: '/chair.glb',
        thumbnail: '/chair.png',
      },
    })
    const itemB = ItemNode.parse({
      id: 'item_tx_b',
      parentId: lv0.id,
      position: [8, 0, 2],
      asset: {
        id: 'table',
        category: 'furniture',
        name: 'Table',
        dimensions: [1, 1, 1],
        src: '/table.glb',
        thumbnail: '/table.png',
      },
    })
    const nodes = Object.fromEntries(
      [bldg, lv0, lv1, zoneA, zoneB, wallA, wallB, itemA, itemB].map((n) => [n.id, n]),
    ) as Record<AnyNodeId, AnyNode>
    useScene.setState({ nodes } as never)

    const scene = new Scene()
    const lv0Obj = new Group()
    const lv1Obj = new Group()
    const zoneAObj = new Group()
    const zoneBObj = new Group()
    const wallAObj = new Mesh()
    const wallBObj = new Mesh()
    const itemAObj = new Mesh()
    lv0Obj.add(zoneAObj, zoneBObj, wallAObj, wallBObj, itemAObj)
    scene.add(lv0Obj, lv1Obj)

    // Wire RenderCompiler owning item_tx_b on level_tx0 and a compiled node on level_tx1.
    const compiledRoot = new Group()
    scene.add(compiledRoot)
    const compiler = new RenderCompiler(compiledRoot)
    const disconnect = compiler.connectRegistry(sceneRegistry)
    const box = new BoxGeometry(1, 1, 1)
    const pos = box.getAttribute('position')
    const norm = box.getAttribute('normal')
    const idx = box.getIndex()
    const mat = new MeshStandardMaterial()
    const rev = { epoch: 'tx', sequence: 1 }
    compiler.expectRevision(rev)
    compiler.apply({
      revision: rev,
      upsert: [
        {
          key: 'item_tx_b#0',
          nodeId: 'item_tx_b',
          nodeType: 'item',
          storeyId: 'level_tx0',
          address: 'body',
          geometryHash: 'tx-box',
          material: mat,
          matrix: new Matrix4(),
          part: {
            partId: 'body',
            materialSlot: 'default',
            positions: new Float32Array(pos.array),
            normals: new Float32Array(norm.array),
            indices: idx ? new Uint16Array(idx.array) : undefined,
            bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
            castShadow: true,
            receiveShadow: true,
          },
        },
        {
          key: 'upper_tx#0',
          nodeId: 'upper_tx',
          nodeType: 'item',
          storeyId: 'level_tx1',
          address: 'body',
          geometryHash: 'tx-box',
          material: mat,
          matrix: new Matrix4(),
          part: {
            partId: 'body',
            materialSlot: 'default',
            positions: new Float32Array(pos.array),
            normals: new Float32Array(norm.array),
            indices: idx ? new Uint16Array(idx.array) : undefined,
            bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
            castShadow: true,
            receiveShadow: true,
          },
        },
      ],
    })

    const reg: Record<string, Object3D> = {
      level_tx0: lv0Obj,
      level_tx1: lv1Obj,
      zone_tx_a: zoneAObj,
      zone_tx_b: zoneBObj,
      wall_tx_a: wallAObj,
      wall_tx_b: wallBObj,
      item_tx_a: itemAObj,
    }
    for (const [id, obj] of Object.entries(reg)) sceneRegistry.nodes.set(id, obj)

    const stopSync = registerCompiledFrameSync({
      pending: () => 0,
      settle: async () => {},
      sync: () => {
        for (const [storeyId] of compiler.storeys) {
          const source = sceneRegistry.nodes.get(storeyId)
          if (!source) continue
          compiler.setVisibility('storey', storeyId, {
            visible: source.visible,
            mask: sceneMaskIgnoring(source, ['isolated', 'xray']),
          })
        }
      },
      storeyGroup: (id) => compiler.storeys.get(id),
      compiledRoot: () => compiledRoot,
    })

    const controller = createRoomIsolationController()
    const standInB = compiler.standIns.get('item_tx_b')!
    const compilerVis = compiler as unknown as {
      nodeVisibility: Map<string, { mask?: number }>
      storeyVisibility: Map<string, { mask?: number }>
    }

    const assertManualRoomAState = () => {
      expect(lv1Obj.layers.isEnabled(SCENE_LAYER)).toBe(false)
      expect(compilerVis.storeyVisibility.get('level_tx1')?.mask).toBe(0)
      expect(wallAObj.layers.isEnabled(SCENE_LAYER)).toBe(true)
      expect(wallBObj.layers.isEnabled(SCENE_LAYER)).toBe(false)
      expect(heldReasons(wallBObj)?.has('room-isolated')).toBe(true)
      expect(itemAObj.layers.isEnabled(SCENE_LAYER)).toBe(true)
      expect(standInB.layers.isEnabled(SCENE_LAYER)).toBe(false)
      expect(compilerVis.nodeVisibility.get('item_tx_b')?.mask).toBe(0)
    }

    try {
      // User manually isolates Room A with `/`.
      controller.reconcile('zone_tx_a', nodes)
      assertManualRoomAState()

      // 1. Capture Room B isolated interior while Room A is manually isolated.
      await captureSnapshotScene((restore) => {
        restore(temporarilyLiftManualRoomIsolation(scene))
        interiorCutaway({ levelId: 'level_tx0', roomId: 'zone_tx_b', isolate: true }, restore)
        expect(itemAObj.layers.isEnabled(SCENE_LAYER)).toBe(false)
        expect(wallAObj.layers.isEnabled(SCENE_LAYER)).toBe(false)
        expect(wallBObj.layers.isEnabled(SCENE_LAYER)).toBe(true)
        expect(standInB.layers.isEnabled(SCENE_LAYER)).toBe(true)
        expect(compilerVis.nodeVisibility.get('item_tx_b')?.mask).toBe(1 << SCENE_LAYER)
        expect(compilerVis.storeyVisibility.get('level_tx1')?.mask).toBe(0)
        // Compiled storey for level_tx0 receives a ClippingGroup too!
        const compiledStorey0 = compiler.storeys.get('level_tx0')!
        expect(compiledStorey0.children).toHaveLength(1)
        expect(compiledStorey0.children[0]).toBeInstanceOf(ClippingGroup)
        return 'ok-room-b'
      })
      assertManualRoomAState()

      // 2. Capture posed exterior while Room A is manually isolated.
      await captureSnapshotScene((restore) => {
        restore(() => viewer.syncCompiledFrames())
        restore(temporarilyLiftManualRoomIsolation(scene))
        viewer.syncCompiledFrames()
        expect(lv1Obj.layers.isEnabled(SCENE_LAYER)).toBe(true)
        expect(compilerVis.storeyVisibility.get('level_tx1')?.mask).toBe(1 << SCENE_LAYER)
        expect(itemAObj.layers.isEnabled(SCENE_LAYER)).toBe(true)
        expect(standInB.layers.isEnabled(SCENE_LAYER)).toBe(true)
        expect(compilerVis.nodeVisibility.get('item_tx_b')?.mask).toBe(1 << SCENE_LAYER)
        return 'ok-exterior'
      })
      assertManualRoomAState()

      // 3. Capture Room A isolated interior while Room A is manually isolated.
      await captureSnapshotScene((restore) => {
        restore(temporarilyLiftManualRoomIsolation(scene))
        interiorCutaway({ levelId: 'level_tx0', roomId: 'zone_tx_a', isolate: true }, restore)
        expect(itemAObj.layers.isEnabled(SCENE_LAYER)).toBe(true)
        expect(wallAObj.layers.isEnabled(SCENE_LAYER)).toBe(true)
        expect(wallBObj.layers.isEnabled(SCENE_LAYER)).toBe(false)
        expect(standInB.layers.isEnabled(SCENE_LAYER)).toBe(false)
        return 'ok-room-a'
      })
      assertManualRoomAState()

      // 4. A failed tile unwinds cleanly and restores manual Room A isolation + compiled state.
      await expect(
        captureSnapshotScene((restore) => {
          restore(temporarilyLiftManualRoomIsolation(scene))
          interiorCutaway({ levelId: 'level_tx0', roomId: 'zone_tx_b', isolate: true }, restore)
          throw new Error('simulated tile draw failure')
        }),
      ).rejects.toThrow('simulated tile draw failure')
      assertManualRoomAState()
      expect(compiler.storeys.get('level_tx0')!.children[0]).not.toBeInstanceOf(ClippingGroup)
    } finally {
      controller.restoreAll()
      stopSync()
      compiler.clear()
      disconnect()
      for (const id of Object.keys(reg)) sceneRegistry.nodes.delete(id)
      useScene.setState(previousScene, true)
    }
  })
})

// What a capture's own camera sees of the ground, on the owner's scenes (13 and 14 Oct, trimmed to
// their levels, slabs and walls) and a review's plate: the basement's floor and not the lawn, the
// window opened for the frame (and the person's own given back), and nothing opened from the
// garden side. Each test runs the cutaway as the capture does, looks, and restores.
describe('what a capture sees of the ground', () => {
  let previousScene: ReturnType<typeof useScene.getState>
  beforeEach(() => {
    previousScene = useScene.getState()
  })
  afterEach(() => {
    sceneRegistry.clear()
    useScene.setState(previousScene, true)
  })

  /**
   * The scene as the editor holds it: every level's object at its height, a floor in `basement`, and
   * the site's lawn (wider than any frame) with its veil, hidden. The veil is never picked, as
   * GroundVeil mounts it: the ray below sees through it.
   */
  function editorScene(
    nodes: Record<AnyNodeId, AnyNode>,
    basement?: string,
    siteId = 'site_owner',
  ) {
    useScene.setState({ nodes } as never)
    const scene = new Scene()
    for (const [levelId, { baseY }] of getLevelElevations(nodes)) {
      const level = new Group()
      level.position.y = baseY
      scene.add(level)
      sceneRegistry.nodes.set(levelId, level)
    }
    const floor = new Mesh(new PlaneGeometry(400, 400).rotateX(-Math.PI / 2))
    if (basement) sceneRegistry.nodes.get(basement)?.add(floor)
    const ground = new Mesh(new PlaneGeometry(400, 400).rotateX(-Math.PI / 2))
    ground.userData[SITE_GROUND] = 'solid'
    const veil = new Mesh(ground.geometry)
    veil.userData[SITE_GROUND] = 'veil'
    veil.visible = false
    veil.raycast = () => {}
    const lotLine = new Mesh()
    const site = new Group().add(ground, veil, lotLine)
    scene.add(site)
    sceneRegistry.nodes.set(siteId, site)
    sceneRegistry.byType.site?.add(siteId)
    return { scene, floor, ground, veil, lotLine }
  }

  /** Opens the capture's ground cutaway, runs `look`, restores in reverse; returns what `look` returns. */
  function whileCut<T>(open: (add: (restore: () => void) => void) => void, look: () => T): T {
    const restorers: (() => void)[] = []
    open((restore) => restorers.push(restore))
    try {
      return look()
    } finally {
      for (const restore of restorers.reverse()) restore()
    }
  }

  /** The first thing the capture camera draws on the line from its eye to its aim. */
  function firstSeen(scene: Scene, pose: SceneViewPose): Object3D | undefined {
    const eye = new Vector3(...pose.position)
    const ray = new Raycaster(eye, new Vector3(...pose.target).sub(eye).normalize())
    ray.layers.set(SCENE_LAYER)
    scene.updateMatrixWorld(true)
    const drawn = (object: Object3D | null): boolean =>
      !object || (object.visible && drawn(object.parent))
    return ray.intersectObject(scene, true).find((hit) => drawn(hit.object))?.object
  }

  const cameraAt = (position: [number, number, number]) => {
    const camera = new PerspectiveCamera()
    camera.position.set(...position)
    return camera
  }
  const persons = {
    min: [-6, 0, -7] as [number, number, number],
    max: [6, 3, 7] as [number, number, number],
  }

  // The villa's Lower Ground 3.35 m under the lawn, the Victor's parking 2.61 m under it and past
  // its west lot line.
  test.each([
    ['the villa Aurelia', villaAurelia, 'level_68jf2zqaukfjof3m', 'level_ztimtvrgdzzd6c9f'],
    ['the Victor Seattle', victorSeattle, 'level_q209tmgwuzcahwzj', 'level_wj5tz664u03eolux'],
  ] as const)(
    "the agent's picture of %s's basement sees its floor, not the lawn; a floor at grade is pictured on solid ground, even veiled",
    (_, owner, basement, atGrade) => {
      const nodes = fixtureWithFloors(owner.nodes)
      const plan = sceneViewPlan(nodes, { target: basement })
      const { scene, floor, ground, veil, lotLine } = editorScene(nodes, basement)
      expect(firstSeen(scene, plan.pose)).toBe(ground)
      whileCut(
        (add) => interiorCutaway(basement, add),
        () => {
          expect(firstSeen(scene, plan.pose)).toBe(floor)
          expect(veil.visible).toBe(true)
          expect(lotLine.layers.isEnabled(SCENE_LAYER)).toBe(true)
        },
      )
      expect(firstSeen(scene, plan.pose)).toBe(ground)
      expect(veil.visible).toBe(false)

      // A floor at grade while the person has the ground veiled and aside.
      hideFromScene(ground, 'ground-aside')
      veil.visible = true
      whileCut(
        (add) => interiorCutaway(atGrade, add),
        () => {
          expect(ground.layers.isEnabled(SCENE_LAYER)).toBe(true)
          expect(veil.visible).toBe(false)
        },
      )
      expect(ground.layers.isEnabled(SCENE_LAYER)).toBe(false)
      expect(veil.visible).toBe(true)
    },
  )

  // The owner's hillside house (14 Oct): no floor buried, a 6 m plateau on the street side. A
  // capture from the street sees the house through the ground window, from its own camera,
  // whatever the person's view holds; from the garden side the ground stands solid.
  describe('on the hillside house', () => {
    const nodes = fixtureWithFloors(hillside.nodes)
    const garden = Object.values(nodes).find(
      (node) => node.type === 'level' && node.name === 'Garden level · walk-out',
    )
    if (!garden) throw new Error('the hillside fixture is missing its garden level')

    test('from the street side the window opens for the frame and closes after it, the solid ground staying drawn; from the garden side none opens', () => {
      const { ground, veil } = editorScene(nodes, undefined, 'site_hillside')
      whileCut(
        (add) => interiorCutaway(garden.id, add, cameraAt([0, 7, -20])),
        () => {
          expect(groundWindowBoxNow()).not.toBeNull()
          expect(veil.visible).toBe(true)
          // Its window is cut per fragment, not by hiding it.
          expect(ground.layers.isEnabled(SCENE_LAYER)).toBe(true)
        },
      )
      expect(groundWindowBoxNow()).toBeNull()
      expect(veil.visible).toBe(false)
      whileCut(
        (add) => interiorCutaway(garden.id, add, cameraAt([0, 3, 20])),
        () => {
          expect(groundWindowBoxNow()).toBeNull()
          expect(veil.visible).toBe(false)
        },
      )
    })

    // Both agent lanes ask with a perspective/orthographic pose of their own, not a cameraPose:
    // the posed exterior frame decides its window from its own eye, not the person's closed one.
    test('a posed exterior capture decides its own window and gives the person’s back; an unposed one decides none', () => {
      const { veil } = editorScene(nodes, undefined, 'site_hillside')
      whileCut(
        (add) => exteriorGroundForCapture(add, true, cameraAt([0, 7, -20])),
        () => {
          expect(groundWindowBoxNow()).not.toBeNull()
          expect(veil.visible).toBe(true)
        },
      )
      expect(groundWindowBoxNow()).toBeNull()
      expect(veil.visible).toBe(false)
      // The person's window, open for their eye, closes for a garden-side frame and returns; an
      // unposed capture leaves it alone.
      setGroundWindow(persons)
      whileCut(
        (add) => exteriorGroundForCapture(add, true, cameraAt([0, 3, 20])),
        () => expect(groundWindowBoxNow()).toBeNull(),
      )
      expect(groundWindowBoxNow()).toBe(persons)
      whileCut(
        (add) => exteriorGroundForCapture(add, false, cameraAt([0, 3, 20])),
        () => expect(groundWindowBoxNow()).toBe(persons),
      )
      expect(groundWindowBoxNow()).toBe(persons)
      setGroundWindow(null)
    })
  })

  // The review's plate (14 Oct): [-5,5] × [-4,4] at Y 0.2, terrain 2 m only inside x 0…4, z -3…3.
  // An interior capture from overhead opens the window over the buried eastern rooms: partly below
  // grade has no wholesale veil to fall back on.
  test('from overhead the window opens over the buried rooms of a floor partly below grade, and closes after', () => {
    const field = createTerrainField({ cols: 25, rows: 25, spacing: 1, origin: [-12, -12] })
    const heights = new Int16Array(field.heights)
    for (let row = 0; row < field.rows; row += 1)
      for (let col = 0; col < field.cols; col += 1) {
        const x = field.origin[0] + col * field.spacing
        const z = field.origin[1] + row * field.spacing
        if (x >= 0 && x <= 4 && z >= -3 && z <= 3) heights[row * field.cols + col] = 200
      }
    const list: AnyNode[] = [
      SiteNode.parse({
        id: 'site_a',
        children: ['building_a'],
        terrain: encodeTerrainField({ ...field, heights }),
      }),
      BuildingNode.parse({ id: 'building_a', parentId: 'site_a', children: ['level_0'] }),
      LevelNode.parse({
        id: 'level_0',
        level: 0,
        height: 3,
        parentId: 'building_a',
        children: ['slab_0'],
      }),
      SlabNode.parse({
        id: 'slab_0',
        parentId: 'level_0',
        elevation: 0.2,
        polygon: [
          [-5, -4],
          [5, -4],
          [5, 4],
          [-5, 4],
        ],
      }),
    ]
    const { ground, veil } = editorScene(
      Object.fromEntries(list.map((node) => [node.id, node])) as Record<AnyNodeId, AnyNode>,
      undefined,
      'site_a',
    )
    whileCut(
      (add) => interiorCutaway('level_0', add, cameraAt([0, 15, 0])),
      () => {
        expect(groundWindowBoxNow()).not.toBeNull()
        expect(veil.visible).toBe(true)
        expect(ground.layers.isEnabled(SCENE_LAYER)).toBe(true)
      },
    )
    expect(groundWindowBoxNow()).toBeNull()
    expect(veil.visible).toBe(false)
  })
})

describe("a capture's projection", () => {
  const user = { ortho: new OrthographicCamera(), perspective: new PerspectiveCamera() }
  const view = { position: [8, 6, 8], target: [0, 1, 0] } as never

  test("a perspective view asked for stays perspective under the user's orthographic camera", () => {
    // Else view_scene's planned camera, a look into a floor from 55° or a photo's, would give
    // way to the user's own orthographic view while the result reports the planned one.
    expect(capturesOrthographically({ perspective: view }, user.ortho)).toBe(false)
    expect(capturesOrthographically({ ortho: view }, user.perspective)).toBe(true)
  })

  test("with no view of its own, a capture takes the user's projection", () => {
    expect(capturesOrthographically({}, user.ortho)).toBe(true)
    expect(capturesOrthographically({}, user.perspective)).toBe(false)
    expect(capturesOrthographically({ snapLevels: true }, user.ortho)).toBe(false)
  })
})

describe('what a capture leaves out', () => {
  const view: { position: [number, number, number]; target: [number, number, number] } = {
    position: [0, 10, 10],
    target: [0, 0, 0],
  }

  test("a picture of the person's own view keeps the scans it shows", () => {
    // Else a project that holds only a scan saves an empty frame as its thumbnail.
    expect(captureHiddenTypes({})).toEqual(['guide', 'spawn'])
    expect(captureHiddenTypes({ hideTypes: ['site'] })).toEqual(['guide', 'spawn', 'site'])
  })

  test('a view the caller poses itself is of the built house alone', () => {
    expect(captureHiddenTypes({ ortho: { ...view, viewWidth: 20 } })).toContain('scan')
    expect(captureHiddenTypes({ perspective: view })).toContain('scan')
    expect(
      captureHiddenTypes({
        cameraPose: { position: [0, 1, 0], quaternion: [0, 0, 0, 1], fov: 50 },
      }),
    ).toContain('scan')
  })
})

test('capture waits across slow compiler chunks without mistaking them for a stalled scene', async () => {
  const previous = useScene.getState()
  useScene.setState({ nodes: {}, rootNodeIds: [], dirtyNodes: new Set() })
  const now = performance.now
  let time = now.call(performance)
  performance.now = () => time
  let pending = 3
  const counts: number[] = []
  const stop = mockCompilation({
    pending: () => pending,
    sync: () => {
      expect(pending).toBe(0)
    },
    settle: async () => {
      while (pending) {
        time += 16_000
        await Promise.resolve()
        counts.push(--pending)
      }
    },
  })
  try {
    expect(await untilSceneBuilt()).toBe(0)
    expect(counts).toEqual([2, 1, 0])
  } finally {
    stop()
    performance.now = now
    useScene.setState(previous, true)
  }
})

test('a failed compiler settlement prevents capture', async () => {
  const stop = mockCompilation({
    pending: () => 1,
    sync: () => {},
    settle: async () => {
      throw new Error('worker failed')
    },
  })
  try {
    await expect(untilSceneBuilt()).rejects.toThrow('worker failed')
  } finally {
    stop()
  }
})

test('a capture that gave up on the compiler leaves no wait behind', async () => {
  let given: AbortSignal | undefined
  const settle = spyOn(viewer, 'settleCompiledFrames').mockImplementation((signal) => {
    given = signal
    return new Promise(() => {})
  })
  jest.useFakeTimers()
  try {
    const wait = untilSceneBuilt()
    jest.advanceTimersByTime(119_999)
    expect(given?.aborted).toBe(false)
    jest.advanceTimersByTime(1)
    await expect(wait).rejects.toThrow('Scene compilation did not finish.')
    expect(given?.aborted).toBe(true)
  } finally {
    jest.useRealTimers()
    settle.mockRestore()
  }
})

function mockCompilation(frames: { pending(): number; sync(): void; settle(): Promise<void> }) {
  const pending = spyOn(viewer, 'pendingCompiledFrameCount').mockImplementation(frames.pending)
  const settle = spyOn(viewer, 'settleCompiledFrames').mockImplementation(async () => {
    await frames.settle()
    frames.sync()
  })
  return () => {
    pending.mockRestore()
    settle.mockRestore()
  }
}

test.each([
  { captureMode: 'standard' as const },
  { captureMode: 'viewport' as const },
  { captureMode: 'area' as const },
  { snapLevels: true },
  {
    ortho: {
      position: [3, 3, 3] as [number, number, number],
      target: [0, 0, 0] as [number, number, number],
      viewWidth: 10,
    },
  },
  {
    perspective: {
      position: [3, 3, 3] as [number, number, number],
      target: [0, 0, 0] as [number, number, number],
      fov: 35,
    },
  },
])(
  'thumbnail request %j refuses capture while the project arrives and before compiler settlement',
  async (options) => {
    const previousWindow = globalThis.window
    const previousDocument = globalThis.document
    const previousRaf = globalThis.requestAnimationFrame
    const previousCancel = globalThis.cancelAnimationFrame
    Object.assign(globalThis, { requestAnimationFrame: () => 0, cancelAnimationFrame() {} })
    Object.assign(globalThis, {
      window: { requestAnimationFrame: () => 0, cancelAnimationFrame() {} },
      document: undefined,
    })
    const pipeline = spyOn(viewer, 'createSnapshotPipeline').mockResolvedValue(null)
    const settle = spyOn(viewer, 'settleCompiledFrames').mockRejectedValue(
      new Error('pending compiler sentinel'),
    )
    const failures: unknown[] = []
    const failed = (failure: unknown) => {
      failures.push(failure)
    }
    emitter.on('snapshot:capture-failed', failed)
    const renderer = await create(
      createElement(ThumbnailGenerator, {
        onThumbnailCapture: () => {
          throw new Error('captured incomplete scene')
        },
      }),
    )
    try {
      const partial = spyOn(useScene.document, 'isPartialLoad', 'get').mockReturnValue(true)
      emitter.emit('camera-controls:generate-thumbnail', {
        projectId: 'test',
        requestId: 'still-arriving',
        ...options,
      })
      partial.mockRestore()
      expect(failures.splice(0)).toEqual([
        {
          requestId: 'still-arriving',
          error: 'The project is still loading. Try again in a moment.',
        },
      ])
      // Nor after a load that failed, until a whole scene is put in, whichever way it comes.
      const request = (requestId: string) =>
        emitter.emit('camera-controls:generate-thumbnail', {
          projectId: 'test',
          requestId,
          ...options,
        })
      const { clearScene, setScene } = useScene.getState()
      for (const put of [clearScene, () => setScene({}, [])]) {
        settle.mockClear()
        startSceneLoad()(false)
        request('failed-load')
        expect(failures.splice(0)).toHaveLength(1)
        expect(settle).toHaveBeenCalledTimes(0)
        put()
        request('compiler-wait')
        // The request queue and failure delivery are promise-based; no frame or real timer is needed.
        for (let i = 0; i < 30 && !failures.length; i++) await Promise.resolve()
        expect(settle).toHaveBeenCalledTimes(1)
        expect(failures.splice(0)).toEqual([
          expect.objectContaining({ error: 'pending compiler sentinel' }),
        ])
        // A built scene is awaited again once every model is held at its full detail.
        const count = spyOn(viewer, 'pendingSceneBuildCount').mockReturnValue(0)
        settle.mockClear()
        settle.mockResolvedValueOnce(undefined)
        const lod0 = Promise.withResolvers<void>()
        const unregister = viewer.registerVisualOwner(() => lod0.promise)
        try {
          request('detail-wait')
          for (let i = 0; i < 60 && !viewer.lod0Locked(); i++) await Promise.resolve()
          expect(viewer.lod0Locked()).toBe(true)
          expect(settle).toHaveBeenCalledTimes(1)
          expect(failures).toEqual([])
          lod0.resolve()
          for (let i = 0; i < 30 && !failures.length; i++) await Promise.resolve()
          expect(settle).toHaveBeenCalledTimes(2)
          expect(failures.splice(0)).toEqual([
            expect.objectContaining({ error: 'pending compiler sentinel' }),
          ])
          expect(viewer.lod0Locked()).toBe(false)
        } finally {
          lod0.resolve()
          unregister()
          count.mockRestore()
        }
      }
    } finally {
      await renderer.unmount()
      emitter.off('snapshot:capture-failed', failed)
      pipeline.mockRestore()
      settle.mockRestore()
      Object.assign(globalThis, {
        window: previousWindow,
        document: previousDocument,
        requestAnimationFrame: previousRaf,
        cancelAnimationFrame: previousCancel,
      })
    }
  },
)

test('a picture is of the view as the shutter was pressed, whatever moves while the scene is built', async () => {
  const names = ['window', 'document', 'requestAnimationFrame', 'cancelAnimationFrame'] as const
  const previous = names.map((name) => [name, globalThis[name]])
  const frames = {
    requestAnimationFrame: (run: FrameRequestCallback) => setTimeout(() => run(0), 0),
    cancelAnimationFrame: clearTimeout,
  }
  Object.assign(globalThis, { ...frames, window: { ...frames }, document: undefined })
  const drawn: { position: number[]; look: unknown }[] = []
  let camera!: PerspectiveCamera
  let look: { theme?: unknown; edges?: unknown } = {}
  const pipeline = spyOn(viewer, 'createSnapshotPipeline').mockImplementation(async (options) => {
    camera = options.camera as PerspectiveCamera
    return {
      applyEnvironment: (environment: typeof look) => {
        look = environment
      },
      capture: async () => {
        drawn.push({
          position: camera.position.toArray(),
          look: [look.theme, look.edges],
        })
        return { blob: new Blob(['picture']), outW: 4, outH: 3 }
      },
      dispose() {},
    } as unknown as viewer.SnapshotPipeline
  })
  let built = () => {}
  const settle = spyOn(viewer, 'settleCompiledFrames').mockImplementation(
    () => new Promise<void>((resolve) => (built = resolve)),
  )
  const before = useViewer.getState()
  const saved: { position: number[]; target: number[] | null }[] = []
  const failures: unknown[] = []
  const failed = (failure: unknown) => void failures.push(failure)
  emitter.on('snapshot:capture-failed', failed)
  let live!: RootState
  const orbit = new Vector3(0, 1, 0)
  const Live = () => {
    live = useThree()
    return null
  }
  const renderer = await create(
    createElement(
      Fragment,
      null,
      createElement(Live),
      createElement(ThumbnailGenerator, { onThumbnailCapture: (_, data) => void saved.push(data) }),
    ),
    { camera: { position: [0, 2, 10] } },
  )
  try {
    Object.assign(live.gl, { getCanvasTarget: () => live.gl })
    live.set({ controls: { getTarget: (out: Vector3) => out.copy(orbit) } as never })
    const pose = live.camera.position.toArray()
    expect(pose).toEqual([0, 2, 10])
    const shot = [before.sceneAppearance, before.edges]
    emitter.emit('camera-controls:generate-thumbnail', {
      projectId: 'test',
      requestId: 'orbited',
      captureMode: 'standard',
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(settle).toHaveBeenCalled()
    live.camera.position.set(10, 2, 0)
    orbit.set(5, 1, 0)
    useViewer.setState({ edges: before.edges === 'off' ? 'soft' : 'off' })
    for (let i = 0; i < 100 && !saved.length && !failures.length; i++) {
      built()
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(failures).toEqual([])
    expect(drawn.at(-1)).toEqual({ position: pose, look: shot })
    expect(saved).toEqual([expect.objectContaining({ position: pose, target: [0, 1, 0] })])
    expect(live.camera.position.toArray()).toEqual([10, 2, 0])
  } finally {
    useViewer.setState(before)
    await renderer.unmount()
    emitter.off('snapshot:capture-failed', failed)
    pipeline.mockRestore()
    settle.mockRestore()
    Object.assign(globalThis, Object.fromEntries(previous))
  }
})

const orthoView = {
  position: [3, 3, 3] as [number, number, number],
  target: [0, 0, 0] as [number, number, number],
  viewWidth: 10,
}
const perspectiveView = {
  position: [3, 3, 3] as [number, number, number],
  target: [0, 0, 0] as [number, number, number],
  fov: 35,
}
const authoredPose = {
  position: [0, 1.6, 0] as [number, number, number],
  quaternion: [0, 0, 0, 1] as [number, number, number, number],
  fov: 50,
}

describe('which pictures bring the scene to full detail first', () => {
  // [what asks, the request, full detail first, batches kept through the picture]
  test.each([
    [
      'view_scene, outside',
      { ephemeral: true, captureMode: 'standard', ortho: orthoView },
      false,
      true,
    ],
    ['view_scene, a perspective', { ephemeral: true, perspective: perspectiveView }, false, true],
    [
      'view_scene, inside a floor',
      { ephemeral: true, ortho: orthoView, interior: { levelId: 'level_a' } },
      false,
      false,
    ],
    [
      'view_scene, a presentation',
      { ephemeral: true, ortho: orthoView, presentation: { levelId: 'level_a' } },
      false,
      false,
    ],
    [
      'view_scene, node types hidden',
      { ephemeral: true, ortho: orthoView, hideTypes: ['roof'] },
      false,
      false,
    ],
    ['a saved snapshot of the same view', { ortho: orthoView }, true, false],
    ['the project thumbnail', { captureMode: 'standard' }, true, false],
    ["a snapshot of the person's view", { ephemeral: true, captureMode: 'viewport' }, true, false],
    [
      'a point-and-ask crop with its id pass',
      { ephemeral: true, captureMode: 'area', cropRegion: { x: 0, y: 0, width: 1, height: 1 } },
      true,
      false,
    ],
    ['the hero shot', { ephemeral: true, snapLevels: true }, true, false],
    ['an authored pose', { ephemeral: true, cameraPose: authoredPose }, true, false],
    [
      'a print-scale sheet view',
      { ephemeral: true, ortho: orthoView, supersample: 4 },
      true,
      false,
    ],
    [
      'a sectioned sheet view',
      { ephemeral: true, ortho: orthoView, clip: [{ normal: [1, 0, 0], constant: 0 }] },
      true,
      false,
    ],
    [
      'a diagnostic that asks for full detail',
      { ephemeral: true, ortho: orthoView, preserveLod: false },
      true,
      false,
    ],
    [
      'a saved view that asks to keep the scene as drawn',
      { ortho: orthoView, preserveLod: true },
      false,
      true,
    ],
  ] as const)('%s', (_name, request, lod0, batches) => {
    expect(captureRequiresLod0(request as never)).toBe(lod0)
    expect(captureKeepsBatches(request as never)).toBe(batches)
  })
})

test('a view_scene look holds its own view and never takes the full-detail lock', async () => {
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  const previousRaf = globalThis.requestAnimationFrame
  const previousCancel = globalThis.cancelAnimationFrame
  Object.assign(globalThis, { requestAnimationFrame: () => 0, cancelAnimationFrame() {} })
  Object.assign(globalThis, {
    window: { requestAnimationFrame: () => 0, cancelAnimationFrame() {} },
    document: undefined,
  })
  const pipeline = spyOn(viewer, 'createSnapshotPipeline').mockResolvedValue(null)
  const settle = spyOn(viewer, 'settleCompiledFrames')
    .mockRejectedValue(new Error('pending compiler sentinel'))
    .mockResolvedValueOnce(undefined)
  const calls: string[] = []
  // A unit box half a kilometre to the side: outside the person's view.
  const local = new Box3(new Vector3(-0.5, -0.5, -0.5), new Vector3(0.5, 0.5, 0.5))
  const far = new Matrix4().makeTranslation(500, 0, 0)
  const viewport = new PerspectiveCamera(50, 1, 0.1, 100)
  viewport.updateMatrixWorld()
  const unregister = viewer.registerVisualOwner(
    async () => void calls.push('lod0'),
    () => void calls.push('wake'),
    async () => {
      calls.push(
        `view:${viewer.projectedLevel(local, far, viewport, 800, 2)}:${viewer.lod0Locked()}:${settle.mock.calls.length}`,
      )
    },
  )
  const failures: unknown[] = []
  const failed = (failure: unknown) => {
    failures.push(failure)
  }
  emitter.on('snapshot:capture-failed', failed)
  const renderer = await create(
    createElement(ThumbnailGenerator, {
      onThumbnailCapture: () => {
        throw new Error('captured incomplete scene')
      },
    }),
  )
  try {
    expect(viewer.projectedLevel(local, far, viewport, 800, 2)).toBe(2)
    emitter.emit('camera-controls:generate-thumbnail', {
      projectId: 'test',
      requestId: 'view-scene',
      ephemeral: true,
      captureMode: 'standard',
      perspective: { position: [500, 0, 4], target: [500, 0, 0], fov: 50 },
    })
    for (let i = 0; i < 200 && !failures.length; i++) await new Promise((r) => setTimeout(r, 0))
    // The picture's camera, 4 m from the box, asked for its full detail before the scene was
    // awaited for it; no owner stood down, and the release handed the viewport its own tiers back.
    expect(calls).toEqual(['view:0:false:1', 'wake'])
    expect(settle).toHaveBeenCalledTimes(2)
    expect(failures).toEqual([expect.objectContaining({ error: 'pending compiler sentinel' })])
    expect(viewer.projectedLevel(local, far, viewport, 800, 2)).toBe(2)
    expect(viewer.lod0Locked()).toBe(false)
  } finally {
    unregister()
    await renderer.unmount()
    emitter.off('snapshot:capture-failed', failed)
    pipeline.mockRestore()
    settle.mockRestore()
    Object.assign(globalThis, {
      window: previousWindow,
      document: previousDocument,
      requestAnimationFrame: previousRaf,
      cancelAnimationFrame: previousCancel,
    })
  }
})
