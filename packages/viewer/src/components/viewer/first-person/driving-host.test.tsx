import { describe, expect, test } from 'bun:test'
import { sceneRegistry, useScene } from '@pascal-app/core'
import { act } from '@react-three/test-renderer'
import { BoxGeometry, DoubleSide, Group, Mesh, MeshBasicMaterial, PerspectiveCamera } from 'three'
import { clearSharedImages } from '../../../lib/shared-texture-images'
import { registerWalkthroughKeys } from '../../../lib/walkthrough-keys'
import useViewer from '../../../store/use-viewer'
import { useSkyPanel } from '../../../ui/components/sky-control'
import {
  afterUnmount,
  documentEvents,
  installWalkthroughHarness,
  key,
  render,
  renderer,
  settle,
} from '../__tests__/walkthrough-controller.fixture'
import {
  LiveWalkthroughController,
  type LiveWalkthroughControllerProps,
} from '../live-walkthrough-controller'
import { registerCarKinds, standIn } from './__tests__/car-kinds.fixture'
import { releaseDrivenCar } from './driven-car'
import { type DrivingHudSnapshot, STANDING_EYE_HEIGHT, useDrivingHudStore } from './driving-physics'

installWalkthroughHarness()

const solid = new MeshBasicMaterial({ side: DoubleSide })
const box = (size: [number, number, number], at: [number, number, number]) =>
  new Mesh(new BoxGeometry(...size).translate(...at), solid)
/** A wall along the car, whose middle is `x` metres from its axis. */
const wall = (x: number) => box([0.2, 3, 60], [x, 1.5, 0])
const hud = () => useDrivingHudStore.getState()
const mode = () => {
  const { walkthroughMode, walkthroughMovement } = useViewer.getState()
  return walkthroughMode ? walkthroughMovement : 'orbit'
}

const pen = new Proxy({} as Record<string, unknown>, { get: () => () => {}, set: () => true })
const host = (props: LiveWalkthroughControllerProps, solids: Mesh[], car: Group) => (
  <>
    <primitive object={car} />
    {solids.map((mesh) => (
      <primitive key={mesh.uuid} object={mesh} />
    ))}
    <LiveWalkthroughController {...props} />
  </>
)

/** At the wheel of a car parked at the origin, its nose at -Z, in the walkthrough that hosts mount. */
async function drive(solids: Mesh[] = [], props: LiveWalkthroughControllerProps = {}) {
  registerCarKinds()
  const node = standIn('acme:kart', 'kart_host', { rotation: [0, Math.PI, 0] })
  const car = new Group()
  car.rotation.y = Math.PI
  car.userData.itemModelSettled = true
  car.add(box([1.8, 1.2, 4], [0, 0.6, 0]))
  useScene.setState({ nodes: { [node.id]: node }, rootNodeIds: [node.id] })
  sceneRegistry.nodes.set(node.id, car)
  sceneRegistry.byType[node.type]!.add(node.id)
  hud().setParkedCar({ nodeId: node.id, position: [0, 0, 0], yaw: 0, groundY: 0 })
  afterUnmount(() => {
    releaseDrivenCar()
    useSkyPanel.setState({ open: false })
    // Images that never come would be waited for by every later test of the process.
    clearSharedImages()
  })
  const ground = [box([40, 0.2, 120], [0, -0.1, 0]), ...solids]
  const camera = await render(host(props, ground, car), new PerspectiveCamera(47))
  // For the dashboard. Before that the renderer would take it for its own canvas.
  Object.assign(documentEvents, {
    createElement: () => ({ getContext: () => pen, width: 0, height: 0 }),
    // The textures of the driver's clothes, which never come.
    createElementNS: () => new EventTarget(),
  })
  await act(async () => useViewer.getState().enterWalkthrough('drive'))
  // The way in, 1.1 s.
  await settle(80)
  expect(hud().phase).toBe('driving')
  return {
    camera,
    car,
    set: (next: LiveWalkthroughControllerProps) => renderer!.update(host(next, ground, car)),
  }
}

describe('getting out', () => {
  test('between two walls there is no way out: the driver stays at the wheel, and can drive on', async () => {
    const { car } = await drive([wall(-1.68), wall(1.68)])
    key('KeyE')
    await settle(150)
    expect(mode()).toBe('drive')
    expect(hud()).toMatchObject({ phase: 'driving', canExit: true } as DrivingHudSnapshot)
    key('KeyE', 'keyup')
    key('KeyW')
    await settle(60)
    expect(car.position.z).toBeLessThan(-0.5)
  })

  test('nor onto pavements under a ceiling that only the road has the height for', async () => {
    const raised = [-1, 1].map((x) => box([3, 0.3, 60], [x * 2.6, 0.15, 0]))
    const { camera } = await drive([...raised, box([12, 0.1, 60], [0, 1.9, 0])])
    key('KeyE')
    await settle(150)
    expect(mode()).toBe('drive')
    expect(hud()).toMatchObject({ phase: 'driving', canExit: true } as DrivingHudSnapshot)
    expect(camera.position.y).toBeLessThan(1.2)
  })

  test('onto a pavement they stand at its height', async () => {
    const { camera } = await drive([box([3, 0.3, 60], [-2.6, 0.15, 0])])
    key('KeyE')
    let highest = 0
    for (let i = 0; i < 130 && mode() === 'drive'; i++) {
      await settle(1)
      highest = Math.max(highest, camera.position.y)
    }
    expect(mode()).toBe('walk')
    expect(highest).toBeCloseTo(0.3 + STANDING_EYE_HEIGHT, 2)
    expect(camera.position.x).toBeLessThan(-1)
  })

  test('and with room on one side they get out there', async () => {
    const { camera } = await drive([wall(-1.68)])
    key('KeyE')
    await settle(130)
    expect(mode()).toBe('walk')
    expect(camera.position.x).toBeGreaterThan(1)
  })
})

describe('keys that are not the drive’s', () => {
  test('Escape closes the sky panel first, and only the next one ends the drive', async () => {
    await drive()
    const taken: string[] = []
    afterUnmount(
      registerWalkthroughKeys(({ code }) => {
        if (code === 'Escape' && useSkyPanel.getState().open) {
          useSkyPanel.setState({ open: false })
          return true
        }
        if (code !== 'KeyN' && code !== 'KeyB') return false
        taken.push(code)
        return true
      }),
    )
    useSkyPanel.setState({ open: true })
    key('Escape')
    await settle(2)
    expect([useSkyPanel.getState().open, mode()]).toEqual([false, 'drive'])
    key('KeyN')
    key('KeyB')
    expect(taken).toEqual(['KeyN', 'KeyB'])
    key('Escape')
    await settle(2)
    expect(mode()).toBe('orbit')
  })

  test('under an overlay of the host no key drives, gets out or leaves', async () => {
    const { car, set } = await drive()
    key('KeyW')
    await settle(30)
    const start = car.position.z
    expect(start).toBeLessThan(-0.05)
    await set({ externalOverlayActive: true })
    // Held since before the overlay, and it stops being so without a word.
    await settle(150)
    const stopped = car.position.z
    for (const code of ['KeyW', 'KeyE', 'KeyC', 'KeyL', 'Escape']) key(code)
    await settle(60)
    expect(car.position.z).toBeCloseTo(stopped, 6)
    expect(mode()).toBe('drive')
    expect(hud()).toMatchObject({ phase: 'driving', cameraView: 'cockpit', headlightsOn: false })
    await set({ externalOverlayActive: false })
    key('KeyW')
    await settle(60)
    expect(car.position.z).toBeLessThan(stopped - 0.5)
  })
})

describe('while the host takes a still', () => {
  test('the car, the view and the keys wait for it', async () => {
    const { camera, car, set } = await drive()
    key('KeyW')
    await settle(60)
    await set({ paused: true })
    const before = [car.position.toArray(), camera.position.toArray(), camera.quaternion.toArray()]
    const { speedKmh } = hud()
    expect(speedKmh).toBeGreaterThan(1)
    key('KeyC')
    key('KeyE')
    documentEvents.pointerLockElement = null
    await settle(60)
    expect([
      car.position.toArray(),
      camera.position.toArray(),
      camera.quaternion.toArray(),
    ]).toEqual(before)
    await set({ paused: false })
    await settle(30)
    expect(car.position.z).toBeLessThan(before[0]![2]! - 0.3)
    expect(hud()).toMatchObject({ phase: 'driving', cameraView: 'cockpit' })
  })
})
