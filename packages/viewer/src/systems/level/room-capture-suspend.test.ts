import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { sceneRegistry } from '@pascal-app/core'
import * as THREE from 'three'
import { WebGPURenderer as Renderer, type WebGPURenderer } from 'three/webgpu'
import type { RenderCompiler } from '../../engine/compiler/render-compiler'
import { CompilerStandIn } from '../../engine/compiler/stand-in'
import { sceneContents } from '../../engine/visibility-plan'
import { withBakeScene } from '../../lib/daylight/room-bake-scene'
import { RoomGIGrid } from '../../lib/daylight/room-gi-grid'
import { renderWithSceneMatrices } from '../../lib/scene-matrices'
import { burjFixture } from './__bench__/burj-tower'
import { beginCaptureBounds, captureBoundsOf, touchesCapture } from './capture-bounds-cache'
import { furnishTests } from './interior-cull/__tests__/furnishing.fixture'
import {
  isDistanceCulledNode,
  subscribeDistanceCullChanges,
  withDistanceCullSuspended,
  withRoomCapture,
} from './interior-cull/suspension'

furnishTests()

beforeEach(() => sceneRegistry.clear())
afterEach(() => sceneRegistry.clear())

function fakeRenderer() {
  const renderer = new Renderer({
    canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
  }) as WebGPURenderer
  renderer.hasInitialized = () => true
  Object.assign(renderer, {
    initRenderTarget() {},
    compute() {},
    copyTextureToTexture() {},
    render() {},
  })
  Object.defineProperty(renderer, 'initialized', { value: true })
  Object.assign(renderer.backend, {
    device: {
      limits: { maxTextureDimension3D: 2048 },
      queue: { onSubmittedWorkDone: () => Promise.resolve() },
    },
  })
  return renderer
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1]!

test('slices over a Burj-sized tower measure nothing again and touch only their own room', async () => {
  const tower = burjFixture()
  const measured = spyOn(THREE.Box3.prototype, 'setFromObject')
  const touched: number[] = []
  const stop = subscribeDistanceCullChanges((ids) => touched.push(ids.size))
  try {
    const culled = Object.keys(tower.nodes).filter(isDistanceCulledNode)
    expect(culled).toHaveLength(5000)
    const room = tower.rooms[250]!
    const bounds = room.bounds.clone().expandByScalar(0.3)
    const own = tower.items.filter((item) =>
      new THREE.Box3().setFromObject(item).intersectsBox(bounds),
    )
    expect(own.length).toBeGreaterThan(0)
    expect(own.length).toBeLessThan(60)
    const lit = () =>
      tower.items.filter((item) => item.children.every((child) => child.layers.isEnabled(0)))
    withRoomCapture(tower.scene, bounds, () => expect(lit()).toEqual(own))
    expect(lit()).toEqual([])

    measured.mockClear()
    touched.length = 0
    const suspend: number[] = []
    for (let i = 0; i < 40; i++) {
      const start = performance.now()
      withRoomCapture(tower.scene, bounds, () => {})
      suspend.push(performance.now() - start)
    }
    expect(measured).not.toHaveBeenCalled()
    expect(new Set(touched)).toEqual(new Set([own.length]))

    // The whole GI slice around its draws, both passes, with the addon's real bake.
    renderWithSceneMatrices(tower.scene, () => {})
    const refresh = spyOn(tower.scene, 'updateMatrixWorld')
    const search = spyOn(tower.scene, 'traverse')
    const { revision } = sceneContents(tower.scene)
    const renderer = fakeRenderer()
    const grid = new RoomGIGrid(8)
    const slices: number[] = []
    for (let i = 0; i < 40 && grid.publishedRoomCount < 2; i++) {
      const start = performance.now()
      const sent = grid.tick(
        renderer,
        tower.scene,
        tower.rooms,
        () => 250,
        0.1,
        renderer.contextNode,
        { order: [250, 251] },
      )
      if (sent) slices.push(performance.now() - start)
      await grid.completion
    }
    expect(grid.publishedRoomCount).toBe(2)
    expect(measured).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(search).not.toHaveBeenCalled()
    expect(sceneContents(tower.scene).revision).toBe(revision)
    grid.reset()
    // Work counts are the contract. The times are for the reader: this machine may be busy.
    console.log(
      `withRoomCapture ${median(suspend).toFixed(1)} ms (min ${Math.min(...suspend).toFixed(1)}),`,
      `GI slice ${median(slices).toFixed(1)} ms (min ${Math.min(...slices).toFixed(1)})`,
    )
  } finally {
    stop()
    measured.mockRestore()
    tower.dispose()
  }
}, 60_000)

test('a remembered box always equals a fresh measurement after direct mutations', () => {
  const scene = new THREE.Scene()
  const root = new THREE.Group()
  const inner = new THREE.Group()
  const geometry = new THREE.BoxGeometry()
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial())
  const other = mesh.clone()
  const manual = mesh.clone()
  manual.matrixAutoUpdate = false
  scene.add(root)
  root.add(inner, manual)
  inner.add(mesh, other)
  const check = () => {
    beginCaptureBounds()
    // Read the cache first: a fresh measurement refreshes the matrices it walks.
    const boxes = [root, inner, mesh, other, manual].map((object) =>
      captureBoundsOf(object).clone(),
    )
    scene.updateMatrixWorld(true)
    expect(boxes).toEqual(
      [root, inner, mesh, other, manual].map((object) => new THREE.Box3().setFromObject(object)),
    )
  }
  check()
  const steps: (() => void)[] = [
    () => root.position.set(3, 1, 0),
    () => mesh.position.setX(9),
    () => inner.rotation.set(0, 1, 0),
    () => other.scale.setScalar(4),
    () => manual.matrix.makeTranslation(0, 40, 0),
    () => mesh.removeFromParent(),
    () => root.add(mesh),
    () => {
      other.geometry = new THREE.SphereGeometry(7)
    },
    () => {
      geometry.translate(0, 0, 5)
      geometry.computeBoundingBox()
    },
    () => {
      const pivot = new THREE.Group()
      pivot.position.y = -12
      scene.add(pivot)
      pivot.add(root)
    },
    () => root.parent!.position.setZ(6),
  ]
  for (const step of steps) {
    step()
    check()
    check()
  }
  const empty = new THREE.Group()
  scene.add(empty)
  beginCaptureBounds()
  expect(touchesCapture(empty, new THREE.Box3())).toBe(true)
  expect(touchesCapture(root, captureBoundsOf(root).clone())).toBe(true)
})

test('a compiled part is read again only when its placement, membership or storey changes', () => {
  const storey = new THREE.Group()
  const primitive = { storeyId: 'level_a' }
  const slots = new Map([['part', { primitive }]])
  const nodes = new Map([['item_a', new Set(['part'])]])
  let reads = 0
  const compiler = {
    identity: { slots, nodes },
    storeys: new Map([['level_a', storey]]),
    expandNodeBounds: (_: string, target: THREE.Box3) => {
      reads++
      const bounds = new THREE.Box3(new THREE.Vector3(), new THREE.Vector3(1, 1, 1))
      target.union(bounds.applyMatrix4(storey.matrixWorld))
    },
  } as unknown as RenderCompiler
  const standIn = new CompilerStandIn(compiler, 'item_a', 'item')
  standIn.materialize = () => {
    throw Error('a capture must not build proxies')
  }
  const box = () => {
    beginCaptureBounds()
    return captureBoundsOf(standIn).min.toArray()
  }
  expect([box(), box(), box()]).toEqual([
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ])
  expect(reads).toBe(1)
  storey.position.y = 7
  expect(box()).toEqual([0, 7, 0])
  box()
  expect(reads).toBe(2)
  slots.set('part', { primitive: { ...primitive } })
  box()
  expect(reads).toBe(3)
  standIn.matrix.setPosition(2, 0, 0)
  box()
  expect(reads).toBe(4)
})

test('a balanced bake leaves the contents revision alone; any lasting change keeps its own', () => {
  const tower = burjFixture({ storeys: 1, rooms: 2, items: 4 })
  const { scene } = tower
  const contents = sceneContents(scene)
  const light = new THREE.PointLight()
  const before = contents.revision
  const memberships = contents.children.get(scene)
  const bounce = () => {
    scene.add(light)
    scene.remove(light)
  }
  withBakeScene(scene, bounce)
  expect(contents.revision).toBe(before)
  expect(contents.children.get(scene)).toBe(memberships)
  expect(() =>
    withBakeScene(scene, () => {
      bounce()
      throw Error('failed bake')
    }),
  ).toThrow('failed bake')
  expect(contents.revision).toBe(before)

  // A model arriving under a storey during the bake, or a light that stays, is a real change.
  withBakeScene(scene, () => {
    bounce()
    tower.items[0]!.add(new THREE.Group())
  })
  expect(contents.revision).toBeGreaterThan(before)
  const mounted = contents.revision
  withBakeScene(scene, () => scene.add(light))
  expect(contents.revision).toBeGreaterThan(mounted)
  tower.dispose()
})

test('a capture inside a suspended cull still reads poses again', () => {
  const tower = burjFixture({ storeys: 3, rooms: 3, items: 6 })
  const [ground, , top] = [0, 1, 2].map((i) => sceneRegistry.nodes.get(`level_burj${i}`)!)
  const bounds = tower.rooms[0]!.bounds.clone()
  const shown = () => {
    let visible: boolean[] = []
    withRoomCapture(tower.scene, bounds, () => {
      visible = [ground!.visible, top!.visible]
    })
    return visible
  }
  withDistanceCullSuspended(() => {
    expect(shown()).toEqual([true, false])
    top!.position.y = 0
    ground!.position.y = 40
    expect(shown()).toEqual([false, true])
  })
  expect([ground!.visible, top!.visible]).toEqual([true, true])
  tower.dispose()
})
