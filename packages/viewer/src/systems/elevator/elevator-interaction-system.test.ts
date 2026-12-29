import { afterEach, describe, expect, test } from 'bun:test'
import {
  BuildingNode,
  ElevatorNode,
  LevelNode,
  sceneRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { _roots, createRoot, type Instance } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import { createElement } from 'react'
import {
  BoxGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Vector3,
} from 'three'
import { createPascalPointerEvents, type ViewerBreadcrumb } from '../../lib/pointer-events'
import { useFirstPersonHud } from '../../store/use-first-person-hud'
import useViewer from '../../store/use-viewer'
import {
  collectElevatorButtons,
  ElevatorInteractionSystem,
  pickElevatorButton,
} from './elevator-interaction-system'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

/** A wall caught mid paint preview: its groups draw palette entry 4 of a one-entry array. */
function tornWall() {
  const torn = new Mesh(new BoxGeometry(2, 2, 0.2), [new MeshBasicMaterial()])
  torn.geometry.clearGroups()
  torn.geometry.addGroup(0, Number.POSITIVE_INFINITY, 4)
  torn.position.z = 1
  return torn
}

function elevatorButton() {
  const panel = new Group()
  const button = new Mesh(new BoxGeometry(0.1, 0.1, 0.05), new MeshBasicMaterial())
  panel.userData.elevatorButton = { action: 'open-door', disabled: false, elevatorId: 'e' }
  panel.add(button)
  return { panel, button }
}

/**
 * The viewer's pointer manager on a bare R3F root, its camera looking down -z
 * at the scene centre, with `onPointerMove` handlers on `roots` in order.
 */
async function pointerRoot(roots: Object3D[], onBreadcrumb: (b: ViewerBreadcrumb) => void) {
  const noop = () => {}
  const canvas = {
    addEventListener: noop,
    removeEventListener: noop,
    setPointerCapture: noop,
    releasePointerCapture: noop,
  } as unknown as HTMLCanvasElement
  const root = createRoot(canvas)
  cleanups.push(() => _roots.delete(canvas))
  const camera = new PerspectiveCamera(60, 1, 0.1, 100)
  camera.position.z = 10
  camera.updateMatrixWorld()
  await root.configure({
    gl: { render: noop, setSize: noop, setPixelRatio: noop } as never,
    camera,
    events: (store) => createPascalPointerEvents(store, onBreadcrumb),
    frameloop: 'never',
    dpr: 1,
    size: { width: 100, height: 100, top: 0, left: 0 },
  })
  const store = _roots.get(canvas)!.store
  const state = store.getState()
  state.raycaster = new Raycaster()
  const moved: Object3D[] = []
  for (const object of roots) {
    state.scene.add(object)
    Object.assign(object, {
      __r3f: {
        root: store,
        type: 'primitive',
        parent: null,
        children: [],
        props: { object },
        object,
        eventCount: 1,
        handlers: { onPointerMove: (event: { object: Object3D }) => moved.push(event.object) },
        isHidden: false,
      } satisfies Partial<Instance<Object3D>>,
    })
    state.internal.interaction.push(object)
  }
  state.scene.updateMatrixWorld(true)
  const move = () =>
    state.events.handlers!.onPointerMove({
      type: 'pointermove',
      offsetX: 50,
      offsetY: 50,
      pointerId: 1,
      buttons: 0,
      target: canvas,
    } as unknown as PointerEvent)
  return { move, moved }
}

describe('elevator buttons', () => {
  test('a click raycasts only the buttons, past a mesh whose groups have no material', () => {
    const scene = new Scene()
    // Three throws on any raycast of the torn wall in front of the button.
    const torn = tornWall()
    const { panel, button } = elevatorButton()
    scene.add(torn, new Group().add(panel))
    scene.updateMatrixWorld(true)

    const buttons = collectElevatorButtons(scene)
    expect(buttons).toEqual([panel])
    const raycaster = new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1))
    expect(() => raycaster.intersectObjects(scene.children, true)).toThrow()
    expect(raycaster.intersectObjects(buttons, true).map((hit) => hit.object)).toContain(button)
  })

  for (const path of ['cached', 'stock'] as const)
    test(`a pointer move over the same scene skips the torn wall on the ${path} path and records it`, async () => {
      const torn = tornWall()
      const { panel, button } = elevatorButton()
      const wallRoot = new Group().add(torn, panel)
      sceneRegistry.nodes.set('wall_torn', torn)
      const nodes = useScene.getState().nodes
      useScene.setState({
        nodes: {
          ...nodes,
          wall_torn: { id: 'wall_torn', type: 'wall', containedIn: null },
        } as never,
      })
      cleanups.push(() => {
        sceneRegistry.nodes.delete('wall_torn')
        useScene.setState({ nodes })
      })

      const roots: Object3D[] = [wallRoot]
      if (path === 'stock') {
        // An untagged two-argument raycast sends the whole event down three's own recursion.
        const handle = new Mesh()
        handle.raycast = function untaggedRaycast(_raycaster, _hits) {}
        roots.unshift(handle)
      }
      const breadcrumbs: ViewerBreadcrumb[] = []
      const { move, moved } = await pointerRoot(roots, (b) => breadcrumbs.push(b))

      expect(() => move()).not.toThrow()
      expect(() => move()).not.toThrow()
      expect(moved).toEqual([button, button])
      expect(breadcrumbs).toEqual([
        {
          category: 'raycast_invalid_material',
          message: 'Pointer raycast skipped a mesh whose geometry groups have no material',
          level: 'warning',
          data: { nodeType: 'wall', nodeId: 'wall_torn', objectName: '' },
        },
      ])
    })
})

test('buttons behind opaque walls or hidden elevator groups cannot be clicked', () => {
  const scene = new Scene()
  const panel = new Group()
  panel.userData.elevatorButton = {
    action: 'open-door',
    disabled: false,
    elevatorId: 'e',
    kind: 'cab',
  }
  panel.add(new Mesh(new BoxGeometry(1, 1, 0.1), new MeshBasicMaterial()))
  const wall = new Mesh(new BoxGeometry(2, 2, 0.1), new MeshBasicMaterial())
  wall.position.z = 1
  scene.add(panel, wall)
  scene.updateMatrixWorld(true)
  const ray = new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1))
  expect(pickElevatorButton(scene, ray)).toBeNull()
  wall.visible = false
  expect(pickElevatorButton(scene, ray)?.elevatorId).toBe('e')
  panel.visible = false
  expect(pickElevatorButton(scene, ray)).toBeNull()
  panel.visible = true
  wall.visible = true
  wall.material = [new MeshBasicMaterial()]
  wall.geometry.clearGroups()
  wall.geometry.addGroup(0, Number.POSITIVE_INFINITY, 4)
  expect(() => pickElevatorButton(scene, ray)).not.toThrow()
  expect(pickElevatorButton(scene, ray)?.elevatorId).toBe('e')
})

test('a merged panel redirects the hit to its logical landing and respects opaque blockers', () => {
  const scene = new Scene()
  const anchor = new Group()
  anchor.userData.elevatorButton = {
    action: 'request-level',
    disabled: false,
    elevatorId: 'lift',
    kind: 'landing',
    levelId: 'level_27',
  }
  const batch = new Mesh(new BoxGeometry(1, 1, 0.1), new MeshBasicMaterial())
  batch.userData.elevatorButtonBatch = true
  batch.raycast = (ray, hits) => {
    const start = hits.length
    Mesh.prototype.raycast.call(batch, ray, hits)
    for (let i = start; i < hits.length; i++) hits[i]!.object = anchor
  }
  const wall = new Mesh(new BoxGeometry(2, 2, 0.1), new MeshBasicMaterial())
  wall.position.z = 1
  scene.add(batch, anchor, wall)
  scene.updateMatrixWorld(true)
  const ray = new Raycaster(new Vector3(0, 0, 2), new Vector3(0, 0, -1))
  expect(pickElevatorButton(scene, ray)).toBeNull()
  wall.visible = false
  expect(pickElevatorButton(scene, ray)).toEqual(anchor.userData.elevatorButton)
  batch.visible = false
  expect(pickElevatorButton(scene, ray)).toBeNull()
  batch.geometry.dispose()
  batch.material.dispose()
  wall.geometry.dispose()
  wall.material.dispose()
})

test('a cab button carries a walker through the walk, and anybody else through the elevator', async () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const page = { pointerLockElement: null as unknown }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: page })
  const canvas = new EventTarget()
  const panel = new Group()
  panel.userData.elevatorButton = {
    action: 'request-level',
    disabled: false,
    elevatorId: 'elevator_1',
    kind: 'cab',
    levelId: 'level_2',
  }
  panel.add(new Mesh(new BoxGeometry(1, 1, 0.1), new MeshBasicMaterial()))
  const camera = new PerspectiveCamera(60, 1, 0.1, 100)
  camera.position.z = 5
  camera.updateMatrixWorld()
  const renderer = await create(
    [
      createElement(ElevatorInteractionSystem, { key: 'system' }),
      createElement('primitive', { key: 'panel', object: panel }),
    ],
    {
      camera,
      beforeReturn: (element) => {
        Object.assign(element, {
          addEventListener: canvas.addEventListener.bind(canvas),
          removeEventListener: canvas.removeEventListener.bind(canvas),
          getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
        })
        Object.assign(canvas, { element })
      },
    },
  )
  const nodes = [
    BuildingNode.parse({ id: 'building_1', children: ['level_1', 'level_2'] }),
    LevelNode.parse({ id: 'level_1', parentId: 'building_1', level: 0 }),
    LevelNode.parse({ id: 'level_2', parentId: 'building_1', level: 1 }),
    ElevatorNode.parse({ id: 'elevator_1', parentId: 'building_1' }),
  ]
  const scene = useScene.getState().nodes
  useScene.setState({ nodes: Object.fromEntries(nodes.map((n) => [n.id, n])) })
  const interactive = useInteractive.getState()
  interactive.initElevator('elevator_1', 'level_1', 0)
  const viewer = useViewer.getState()
  cleanups.push(() => {
    interactive.removeElevator('elevator_1')
    useScene.setState({ nodes: scene })
    viewer.setWalkthroughMode(false)
    useFirstPersonHud.getState().clearElevatorTeleport()
    if (before) Object.defineProperty(globalThis, 'document', before)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  const press = async () => {
    useFirstPersonHud.getState().clearElevatorTeleport()
    interactive.setElevatorState('elevator_1', { targetLevelId: null, queue: [] })
    await act(async () => {
      canvas.dispatchEvent(
        Object.assign(new Event('pointerdown'), { button: 0, clientX: 50, clientY: 50 }),
      )
    })
    const { queue } = useInteractive.getState().elevators['elevator_1']!
    return [useFirstPersonHud.getState().pendingElevatorTeleport?.levelId ?? null, queue.length]
  }
  expect(await press()).toEqual([null, 1])
  viewer.setWalkthroughMovement('walk')
  viewer.setWalkthroughMode(true)
  expect(await press()).toEqual(['level_2', 0])
  // The crosshair of a locked pointer is the walk's own business.
  page.pointerLockElement = (canvas as unknown as { element: unknown }).element
  expect(await press()).toEqual([null, 0])
  await renderer.unmount()
})
