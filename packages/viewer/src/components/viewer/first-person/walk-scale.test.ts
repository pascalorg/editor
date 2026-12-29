import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  CeilingNode,
  elementBaseKind,
  nodeRegistry,
  SiteNode,
  SlabNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { useGLTF } from '@react-three/drei'
import { act, create } from '@react-three/test-renderer'
import { createElement } from 'react'
import {
  BackSide,
  BoxGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  PerspectiveCamera,
  type SkinnedMesh,
  Vector3,
} from 'three'
import { createWalkthroughInput } from '../../../lib/walkthrough-input'
import useViewer from '../../../store/use-viewer'
import { GlbWalkthroughController } from '../glb-walkthrough-controller'
import { LiveWalkthroughController } from '../live-walkthrough-controller'
import { STANDING_EYE_HEIGHT } from './driving-physics'
import { createFirstPersonBodyRig } from './first-person-body'
import {
  CROUCH_CAPSULE,
  CROUCH_REST,
  clampWalkScale,
  clearanceFor,
  FLOAT_SPRING,
  nextWalkScale,
  STAND_CAPSULE,
  STAND_REST,
  WALK_GRAVITY,
  WALK_SCALE_PRESETS,
  walkEyeHeight,
  walkSize,
} from './walk-scale'

describe('the walker at a scale', () => {
  test('full size is the very numbers of the walk before there were others', () => {
    const { stand, crouch, pace, jump, belowSpawn } = walkSize(1)
    expect(stand.capsule).toBe(STAND_CAPSULE)
    expect(crouch.capsule).toBe(CROUCH_CAPSULE)
    expect([stand.capsule, stand.float, stand.rest, stand.eye]).toEqual([
      [0.25, 0.8, 4, 8],
      0.5,
      0.8 / 2 + 0.25 + 0.5 - 9.81 / 1200,
      0.45,
    ])
    expect([crouch.capsule, crouch.float, crouch.rest, crouch.eye]).toEqual([
      [0.25, 0.2, 4, 8],
      0.25,
      0.2 / 2 + 0.25 + 0.25 - 9.81 / 1200,
      0.1,
    ])
    expect([pace, jump, belowSpawn, clearanceFor(crouch, stand)]).toEqual([1, 5, 0.85, 1.25])
    expect(stand.rest).toBe(STAND_REST)
    expect(crouch.rest).toBe(CROUCH_REST)
    expect(walkEyeHeight(1)).toBeCloseTo(STANDING_EYE_HEIGHT, 3)
  })

  test('the compact walker is under 1.2 m with eyes at 1.05, and the tall one sees from 1.95', () => {
    const [compact, tall] = [walkSize(0.66), walkSize(1.22)]
    expect(compact.stand.height).toBeGreaterThan(1.15)
    expect(compact.stand.height).toBeLessThanOrEqual(1.2)
    expect(walkEyeHeight(0.66)).toBeCloseTo(1.05, 2)
    expect(compact.crouch.height).toBeCloseTo(0.63, 2)
    expect(compact.stand.capsule[0]).toBeCloseTo(0.165, 6)
    expect(walkEyeHeight(1.22)).toBeCloseTo(1.944, 2)
    expect(tall.stand.capsule[0]).toBe(0.28)
    expect(compact.pace).toBeCloseTo(0.812, 3)
  })

  test('at any height the capsule is one, its soles are on the floor and its eyes inside its head', () => {
    for (let scale = 0.55; scale <= 1.35; scale += 0.05)
      for (const { capsule, float, rest, eye, height } of [
        walkSize(scale).stand,
        walkSize(scale).crouch,
      ]) {
        const [radius, length] = capsule
        expect(length).toBeGreaterThan(0.05)
        expect(radius).toBeGreaterThanOrEqual(0.16)
        expect(radius).toBeLessThanOrEqual(0.28)
        expect(rest).toBeCloseTo(length / 2 + radius + float - WALK_GRAVITY / FLOAT_SPRING, 9)
        expect(float + 2 * radius + length).toBeCloseTo(height, 9)
        expect(eye).toBeLessThan(length / 2 + radius - 0.1)
      }
  })

  test('heights are kept in range, and the presets go round', () => {
    expect([0.1, 9, Number.NaN, 0.8].map(clampWalkScale)).toEqual([0.55, 1.35, 1, 0.8])
    let scale = 1
    const round = WALK_SCALE_PRESETS.map(() => (scale = nextWalkScale(scale)))
    expect(round).toEqual([0.66, 1.22, 1])
    expect(nextWalkScale(0.8)).toBe(1)
  })
})

test('the height lasts through a drive, ends with the walkthrough, and is never saved', () => {
  const viewer = useViewer.getState()
  viewer.enterWalkthrough('walk')
  viewer.cycleWalkthroughScale()
  viewer.enterWalkthrough('drive')
  expect(useViewer.getState().walkthroughScale).toBe(0.66)
  viewer.enterWalkthrough('walk')
  expect(useViewer.getState().walkthroughScale).toBe(0.66)
  viewer.setWalkthroughScale(99)
  expect(useViewer.getState().walkthroughScale).toBe(1.35)
  viewer.setWalkthroughMode(false)
  expect(useViewer.getState().walkthroughScale).toBe(1)
  const { partialize } = useViewer.persist.getOptions()
  expect(partialize!(useViewer.getState())).not.toHaveProperty('walkthroughScale')
})

const toesOf = (root: Object3D) => {
  const { bones } = (root.children.find((child) => 'skeleton' in child) as SkinnedMesh).skeleton
  return [4, 25].map((bone) => bones[bone]!.getWorldPosition(new Vector3()))
}

describe('the body of the walker at a scale', () => {
  for (const { name, scale } of WALK_SCALE_PRESETS)
    test(`${name}: its shoes stand, walk and run on the floor under its eyes`, () => {
      const rig = createFirstPersonBodyRig()
      // High up in a tower, turned, and on foot: lengths divide by the scale, places do not.
      const groundY = 36
      const eyePos = new Vector3(20, groundY + walkEyeHeight(scale), -7)
      const step = { eyePos, groundY, cameraYaw: 0.7, cameraPitch: -1.2, stridePhase: 0, scale }
      const update = (speed: number) => {
        step.stridePhase += speed / 60
        eyePos.x -= (Math.sin(step.cameraYaw) * speed) / 60
        eyePos.z -= (Math.cos(step.cameraYaw) * speed) / 60
        rig.update({ ...step, speed, dt: 1 / 60, mode: 'walk', floorAt: () => groundY })
      }
      const sole = () => {
        const mesh = rig.root.children.find((child) => child.name.endsWith('sole')) as SkinnedMesh
        const point = new Vector3()
        const count = mesh.geometry.attributes.position!.count
        let [low, far] = [Number.POSITIVE_INFINITY, 0]
        for (let i = 0; i < count; i++) {
          mesh.getVertexPosition(i, point).applyMatrix4(mesh.matrixWorld)
          low = Math.min(low, point.y - groundY)
          far = Math.max(far, Math.hypot(point.x - eyePos.x, point.z - eyePos.z))
        }
        return { low, far }
      }
      update(0)
      expect(sole().low).toBeCloseTo(0, 3)
      expect(sole().far).toBeCloseTo(0.194 * scale, 3)
      for (const speed of [2, 5]) {
        const pace = speed * walkSize(scale).pace
        let [sunk, apex, both] = [0, 0, 0]
        for (let i = 0; i < 120; i++) {
          update(pace)
          sunk = Math.min(sunk, sole().low)
          const toes = toesOf(rig.root).map((toe) => toe.y - groundY)
          apex = Math.max(apex, ...toes)
          if (i > 30 && Math.min(...toes) > 0.05) both++
        }
        expect(sunk).toBeGreaterThan(-0.003)
        expect(apex).toBeGreaterThan(0.05 * scale)
        if (speed === 2) expect(both).toBe(0)
      }
      for (let i = 0; i < 90; i++) update(0)
      expect(sole().low).toBeCloseTo(0, 3)
      rig.dispose()
    })
})

test('who changes size beside a stair keeps both shoes on the tread', () => {
  const rig = createFirstPersonBodyRig()
  const groundY = 0.5
  for (let i = 0; i <= 60; i++) {
    const scale = 1 - 0.34 * Math.exp(-i / 5)
    const eyePos = new Vector3(0, groundY + 1.592 * scale, 0)
    const look = { cameraYaw: 0, cameraPitch: 0, speed: 0, stridePhase: 0, dt: 1 / 60 }
    rig.update({ eyePos, groundY, floorAt: () => groundY, ...look, scale, mode: 'walk' })
    for (const toe of toesOf(rig.root)) expect(toe.y).toBeCloseTo(groundY, 3)
  }
  rig.dispose()
})

// Both real controllers, with deterministic frames and without a browser.
const KEYS = ['document', 'window', 'HTMLElement', 'requestAnimationFrame', 'cancelAnimationFrame']
const originals = KEYS.map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
)
let documentEvents: EventTarget
let renderer: Awaited<ReturnType<typeof create>> | undefined
let restoreRegistry: (() => void) | undefined
let walks = 0

beforeEach(() => {
  documentEvents = Object.assign(new EventTarget(), {
    activeElement: null,
    body: { style: {} },
    querySelector: () => null,
    pointerLockElement: null,
    exitPointerLock: () => {},
  })
  const frames = { requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} }
  const location = { search: '?merge=0&occlusion=0' }
  Object.assign(globalThis, {
    document: documentEvents,
    window: Object.assign(new EventTarget(), { ...frames, location }),
    HTMLElement: class extends EventTarget {},
    ...frames,
  })
  useViewer.getState().setWalkthroughMode(false)
  useViewer.getState().setWalkthroughInputMode('desktop')
})

afterEach(async () => {
  await renderer?.unmount()
  renderer = undefined
  restoreRegistry?.()
  restoreRegistry = undefined
  sceneRegistry.clear()
  useScene.setState({ nodes: {}, rootNodeIds: [], dirtyNodes: new Set() })
  useViewer.getState().setWalkthroughMode(false)
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

/** Something overhead, 2 m wide: from its underside up, and from `near` to `far` ahead. */
type Overhead = { kind: 'slab' | 'ceiling'; under: number; near: number; far: number }
const DOOR_HEAD: Overhead = { kind: 'slab', under: 1.35, near: 2, far: 2.2 }

function overhead({ kind, under, near, far }: Overhead) {
  const material = new MeshBasicMaterial(kind === 'ceiling' ? { side: BackSide } : {})
  const thick = kind === 'ceiling' ? 0.02 : 1.5
  const geometry = new BoxGeometry(2, thick, far - near)
  // A ceiling is drawn from below only: a box turned inside out, seen with its back faces.
  if (kind === 'ceiling') geometry.index!.array.reverse()
  const mesh = new Mesh(geometry, material)
  mesh.position.set(0, under + thick / 2, -(near + far) / 2)
  mesh.userData.kind = kind
  return mesh
}

async function enter(kind: 'live' | 'baked', parts: Overhead[] = []) {
  useViewer.getState().enterWalkthrough('walk')
  const camera = new PerspectiveCamera(47)
  camera.position.set(0, 1.65, 0)
  const meshes = parts.map(overhead)
  let element = createElement(LiveWalkthroughController, {}) as ReturnType<typeof createElement>
  if (kind === 'live') {
    restoreRegistry = nodeRegistry._snapshot()
    for (const type of ['slab', 'ceiling'])
      nodeRegistry._register({
        kind: type,
        schemaVersion: elementBaseKind(type)?.version ?? 1,
        elementBase: !!elementBaseKind(type),
        category: 'structure',
        surfaceRole: type === 'ceiling' ? 'ceiling' : undefined,
        capabilities: {},
      } as never)
    const site = SiteNode.parse({ id: 'site_lot' })
    const nodes = parts.map((part, i) =>
      part.kind === 'slab'
        ? SlabNode.parse({ id: `slab_${i}`, polygon: [] })
        : CeilingNode.parse({ id: `ceiling_${i}`, polygon: [] }),
    )
    const all = [site, ...nodes]
    useScene.setState({
      nodes: Object.fromEntries(all.map((node) => [node.id, node])),
      rootNodeIds: all.map((node) => node.id) as never,
    })
    for (const [i, object] of [new Group(), ...meshes].entries()) {
      object.updateMatrixWorld(true)
      sceneRegistry.nodes.set(all[i]!.id, object)
      sceneRegistry.byType[all[i]!.type]!.add(all[i]!.id)
    }
  } else {
    const floor = new Mesh(new BoxGeometry(100, 0.1, 100), new MeshBasicMaterial())
    floor.position.y = -0.05
    const scene = new Group().add(floor, ...meshes)
    const url = `walk-scale-${walks++}`
    useGLTF.preload(url, undefined, undefined, (loader) => {
      const load = loader.load
      loader.load = (_url, onLoad) => {
        loader.load = load
        onLoad({ scene, scenes: [scene], animations: [], cameras: [], parser: {} } as never)
      }
    })
    element = createElement(GlbWalkthroughController, { url }) as typeof element
  }
  renderer = await create(element, {
    camera,
    beforeReturn: (canvas) => {
      const events = new EventTarget()
      Object.assign(canvas as object, {
        addEventListener: events.addEventListener.bind(events),
        removeEventListener: events.removeEventListener.bind(events),
        contains: () => false,
        hasAttribute: () => true,
        focus: () => {},
        requestPointerLock: () => {},
      })
    },
  })
  await settle(90)
  return camera
}

/** One act a frame: React's own work is done between two of them, as in a browser. */
async function settle(count: number, each?: () => void) {
  for (let i = 0; i < count; i++) {
    await act(async () => {
      renderer!.scene.instance.updateMatrixWorld(true)
      await renderer!.advanceFrames(1, 1 / 60)
    })
    each?.()
  }
}
const press = (code: string, type = 'keydown', extra = {}) =>
  act(async () => {
    const event = Object.assign(new Event(type, { cancelable: true }), { code, ...extra })
    documentEvents.dispatchEvent(event)
  })
const middle = () =>
  renderer!.scene.instance
    .getObjectByName('BVHEcctrl-Model')!
    .parent!.getWorldPosition(new Vector3())
const { setWalkthroughScale } = useViewer.getState()

for (const kind of ['live', 'baked'] as const) {
  test(`${kind}: H goes through the heights with the soles in place, and the eyes follow smoothly`, async () => {
    const camera = await enter(kind)
    expect(camera.position.y).toBeCloseTo(walkEyeHeight(1), 2)
    for (const scale of [0.66, 1.22, 1]) {
      await press('KeyH')
      expect(useViewer.getState().walkthroughScale).toBe(scale)
      let previous = camera.position.y
      const from = previous
      const to = walkEyeHeight(scale)
      const steps: number[] = []
      await settle(90, () => {
        const legs = renderer!.scene.instance.getObjectByName('first-person-body')
        // All the while: neither afloat nor on their knees.
        if (legs) for (const toe of toesOf(legs)) expect(Math.abs(toe.y)).toBeLessThan(0.02)
        steps.push(camera.position.y - previous)
        previous = camera.position.y
      })
      const legs = renderer!.scene.instance.getObjectByName('first-person-body')
      expect(!!legs).toBe(kind === 'live')
      if (legs) expect(legs.scale.y).toBeCloseTo(scale, 3)
      expect(camera.position.y).toBeCloseTo(to, 2)
      // No more in one frame than the share an eased move takes, and never the other way.
      expect(Math.max(...steps.map(Math.abs))).toBeLessThan(Math.abs(to - from) * 0.21)
      expect(Math.min(...steps.map((step) => step * Math.sign(to - from)))).toBeGreaterThan(-0.004)
      expect(middle().y - walkSize(scale).stand.rest).toBeCloseTo(0, 2)
      expect(useViewer.getState().walkthroughScaleWaiting).toBe(false)
    }
    await press('KeyH', 'keydown', { metaKey: true })
    await press('KeyH', 'keydown', { repeat: true })
    expect(useViewer.getState().walkthroughScale).toBe(1)
  })

  test(`${kind}: the compact walker goes upright through a 1.35 m door that stops a person`, async () => {
    for (const [scale, through] of [
      [0.66, true],
      [1, false],
    ] as const) {
      const camera = await enter(kind, [DOOR_HEAD])
      await act(async () => setWalkthroughScale(scale))
      await settle(60)
      await press('KeyW')
      useViewer.getState().setWalkthroughInputMode('touch')
      await settle(1)
      createWalkthroughInput().setMove(0, 1)
      let lowest = Number.POSITIVE_INFINITY
      await settle(200, () => {
        lowest = Math.min(lowest, camera.position.y)
      })
      expect(-middle().z > 2.6).toBe(through)
      if (through) expect(lowest).toBeGreaterThan(1.02)
      else expect(-middle().z).toBeLessThan(2)
      await renderer!.unmount()
      sceneRegistry.clear()
      useViewer.getState().setWalkthroughMode(false)
      useViewer.getState().setWalkthroughInputMode('desktop')
      restoreRegistry?.()
      restoreRegistry = undefined
    }
  })

  for (const over of ['slab', 'ceiling'] as const)
    test(`${kind}: under a 1.45 m ${over} nobody grows, until they are out of it`, async () => {
      const camera = await enter(kind, [{ kind: over, under: 1.45, near: 1.5, far: 4 }])
      await act(async () => setWalkthroughScale(0.66))
      await settle(60)
      const body = renderer!.scene.instance.getObjectByName('BVHEcctrl-Model')!.parent!
      body.position.z = -2.75
      await settle(30)
      await act(async () => setWalkthroughScale(1))
      let highest = 0
      await settle(60, () => {
        highest = Math.max(highest, camera.position.y)
      })
      expect(highest).toBeLessThan(1.07)
      expect(useViewer.getState().walkthroughScaleWaiting).toBe(true)
      // Even smaller there is always room for.
      await act(async () => setWalkthroughScale(0.55))
      await settle(60)
      expect(camera.position.y).toBeCloseTo(walkEyeHeight(0.55), 2)
      await act(async () => setWalkthroughScale(1))
      body.position.z = -6
      await settle(90)
      expect(camera.position.y).toBeCloseTo(walkEyeHeight(1), 2)
      expect(useViewer.getState().walkthroughScaleWaiting).toBe(false)
    })

  test(`${kind}: the compact walker crouches lower still, and stands up again`, async () => {
    const camera = await enter(kind)
    await act(async () => setWalkthroughScale(0.66))
    await settle(60)
    await press('ControlLeft')
    await settle(60)
    const { rest, eye } = walkSize(0.66).crouch
    expect(camera.position.y).toBeCloseTo(rest + eye, 2)
    await press('ControlLeft', 'keyup')
    await settle(60)
    expect(camera.position.y).toBeCloseTo(walkEyeHeight(0.66), 2)
  })
}
