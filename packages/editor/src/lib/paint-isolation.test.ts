import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  clearSceneHistory,
  createZone,
  generateId,
  type ItemNode,
  initSpaceDetectionSync,
  LevelNode,
  roomFloorElevation,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import {
  BoxGeometry,
  Group,
  Mesh,
  OrthographicCamera,
  PerspectiveCamera,
  PlaneGeometry,
} from 'three'
import { resolveFloorRegion3D } from '../components/editor/floor-region-controls'
import useEditor from '../store/use-editor'
import { installImmediateAnimationFrames } from '../test-utils/immediate-animation-frames'
import {
  bindPaintIsolationEscape,
  isolatedPaintScopes,
  paintIsolationAllowsFloorRegion,
  paintIsolationBoundaryChanged,
  paintIsolationBounds,
  paintIsolationRestoreZoom,
  usePaintIsolation,
  withinPaintIsolation,
} from './paint-isolation'
import { commitPaintScopeFanout, type PaintScope, resolvePaintScopeTargets } from './paint-scope'
import { applyRoomPlan } from './room-structure-commands'

const LEVEL = 'level_paint_isolation'
const BUILDING = 'building_paint_isolation'

let stop = () => {}
let restoreFrames = () => {}
let zoneId = ''

function chair(id: string): ItemNode {
  return {
    id,
    type: 'item',
    parentId: LEVEL,
    asset: { id: 'chair-asset' },
    slots: { seat: 'library:original' },
  } as unknown as ItemNode
}

beforeEach(() => {
  restoreFrames = installImmediateAnimationFrames()
  const building = BuildingNode.parse({ id: BUILDING, children: [LEVEL] })
  const level = LevelNode.parse({ id: LEVEL, parentId: building.id })
  useScene.setState({
    nodes: { [building.id]: building, [level.id]: level } as Record<AnyNodeId, AnyNode>,
    rootNodeIds: [building.id as AnyNodeId],
    dirtyNodes: new Set(),
    materials: {},
    collections: {},
    readOnly: false,
  })
  stop = initSpaceDetectionSync(useScene, { getState: () => ({ spaces: {}, setSpaces: () => {} }) })
  const plan = createZone(useScene.getState().nodes, {
    levelId: LEVEL,
    polygon: [
      [0, 0],
      [8, 0],
      [8, 4],
      [0, 4],
    ],
    enclose: true,
    mintId: generateId,
  })
  applyRoomPlan(plan)
  zoneId = plan.zoneId
  const a = chair('item_chair_a')
  const b = chair('item_chair_b')
  useScene.setState((state) => ({
    nodes: { ...state.nodes, [a.id]: a, [b.id]: b } as Record<AnyNodeId, AnyNode>,
  }))
  useViewer
    .getState()
    .setSelection({ buildingId: BUILDING, levelId: LEVEL, selectedIds: [], zoneId: null })
  useEditor.setState({ mode: 'material-paint' })
  clearSceneHistory()
})

afterEach(() => {
  usePaintIsolation.setState({ enabled: false, targetId: null })
  sceneRegistry.clear()
  stop()
  restoreFrames()
  useEditor.setState({ mode: 'select' })
})

describe('isolated painting stays inside its object', () => {
  test('"All matching" is not offered and never repaints the hidden copy', () => {
    usePaintIsolation.setState({ enabled: true, targetId: 'item_chair_a' as AnyNodeId })
    const nodes = useScene.getState().nodes
    const node = nodes['item_chair_a' as AnyNodeId]!
    const targetsFor = (scope: PaintScope) =>
      resolvePaintScopeTargets({
        node,
        role: 'seat',
        scope,
        nodes,
        spaces: {},
        slotRolesOf: () => ['seat'],
      })
    // Without isolation both copies are in reach.
    expect(
      targetsFor('matching')
        .map((target) => target.nodeId)
        .sort(),
    ).toEqual(['item_chair_a', 'item_chair_b'])
    expect(isolatedPaintScopes<PaintScope>(['single', 'matching'], targetsFor)).toEqual(['single'])

    // Even a carried-over "matching" commit is bounded by isolation.
    commitPaintScopeFanout(withinPaintIsolation(targetsFor('matching')), undefined, 'library:new')
    const after = useScene.getState().nodes as Record<
      string,
      ItemNode & { slots?: Record<string, string> }
    >
    expect(after.item_chair_a?.slots?.seat).toBe('library:new')
    expect(after.item_chair_b?.slots?.seat).toBe('library:original')
  })

  test('"All matching" stays available when isolation is off', () => {
    const nodes = useScene.getState().nodes
    const node = nodes['item_chair_a' as AnyNodeId]!
    const targetsFor = (scope: PaintScope) =>
      resolvePaintScopeTargets({
        node,
        role: 'seat',
        scope,
        nodes,
        spaces: {},
        slotRolesOf: () => ['seat'],
      })
    expect(isolatedPaintScopes<PaintScope>(['single', 'matching'], targetsFor)).toEqual([
      'single',
      'matching',
    ])
  })

  test('a rectangle over a hidden room floor is not claimed in 3D', () => {
    // The level and the isolated chair, as the viewer registers them.
    const root = new Group()
    const level = new Group()
    root.add(level)
    const chairMesh = new Mesh(new BoxGeometry(0.5, 0.8, 0.5))
    chairMesh.position.set(6, 0.4, 2)
    level.add(chairMesh)
    root.updateMatrixWorld(true)
    sceneRegistry.nodes.set(LEVEL, level)
    sceneRegistry.byType.level?.add(LEVEL)
    sceneRegistry.nodes.set('item_chair_a', chairMesh)

    // Straight down onto the room's floor at (2, 2), away from the chair.
    const camera = new PerspectiveCamera(40, 1, 0.1, 100)
    camera.position.set(2, 10, 2)
    camera.lookAt(2, 0, 2)
    camera.updateMatrixWorld(true)
    const element = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    } as HTMLElement
    const press = { clientX: 50, clientY: 50 } as PointerEvent

    expect(resolveFloorRegion3D(press, element, camera)?.room.zoneId).toBe(zoneId)

    usePaintIsolation.setState({ enabled: true, targetId: 'item_chair_a' as AnyNodeId })
    expect(resolveFloorRegion3D(press, element, camera)).toBeNull()
  })

  test('an isolated rug on the floor does not open the hidden floor under it', () => {
    const root = new Group()
    const level = new Group()
    root.add(level)
    // A rug: flat, lying right on the room's floor plane.
    const elevation = roomFloorElevation(useScene.getState().nodes, zoneId)
    const rug = new Mesh(new PlaneGeometry(2, 2))
    rug.rotation.x = -Math.PI / 2
    rug.position.set(2, elevation, 2)
    level.add(rug)
    root.updateMatrixWorld(true)
    sceneRegistry.nodes.set(LEVEL, level)
    sceneRegistry.byType.level?.add(LEVEL)
    sceneRegistry.nodes.set('item_chair_a', rug)

    const camera = new PerspectiveCamera(40, 1, 0.1, 100)
    camera.position.set(2, 10, 2)
    camera.lookAt(2, 0, 2)
    camera.updateMatrixWorld(true)
    const element = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    } as HTMLElement
    const press = { clientX: 50, clientY: 50 } as PointerEvent
    usePaintIsolation.setState({ enabled: true, targetId: 'item_chair_a' as AnyNodeId })
    expect(resolveFloorRegion3D(press, element, camera)).toBeNull()

    // An isolated object not mounted (yet, or any more) opens nothing either.
    sceneRegistry.nodes.delete('item_chair_a')
    expect(resolveFloorRegion3D(press, element, camera)).toBeNull()
  })

  test('an isolated surface 1 cm off its plane still takes a shallow view', () => {
    const root = new Group()
    const level = new Group()
    root.add(level)
    // The isolated surface, like a ceiling's mesh against its paint plane: 1 cm off.
    const elevation = roomFloorElevation(useScene.getState().nodes, zoneId)
    const surface = new Mesh(new PlaneGeometry(8, 4))
    surface.rotation.x = -Math.PI / 2
    surface.position.set(4, elevation + 0.01, 2)
    level.add(surface)
    root.updateMatrixWorld(true)
    sceneRegistry.nodes.set(LEVEL, level)
    sceneRegistry.byType.level?.add(LEVEL)
    sceneRegistry.nodes.set(zoneId, surface)
    usePaintIsolation.setState({ enabled: true, targetId: zoneId as AnyNodeId })

    // About 6.5° down onto (6, 2): 1 cm of height is ~9 cm along the ray.
    const camera = new PerspectiveCamera(40, 1, 0.1, 100)
    camera.position.set(-2.8, elevation + 1, 2)
    camera.lookAt(6, elevation, 2)
    camera.updateMatrixWorld(true)
    const element = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    } as HTMLElement
    const press = { clientX: 50, clientY: 50 } as PointerEvent
    expect(resolveFloorRegion3D(press, element, camera)?.room.zoneId).toBe(zoneId)
  })

  test('a wall isolation hides does not block the isolated floor behind it', () => {
    const root = new Group()
    const level = new Group()
    root.add(level)
    const elevation = roomFloorElevation(useScene.getState().nodes, zoneId)
    const floor = new Mesh(new PlaneGeometry(8, 4))
    floor.rotation.x = -Math.PI / 2
    floor.position.set(4, elevation, 2)
    level.add(floor)
    // One of the room's own walls, standing between the camera and the floor.
    const wallId = Object.values(useScene.getState().nodes).find(
      (node) => node.type === 'wall' && node.parentId === LEVEL,
    )!.id
    const wall = new Mesh(new BoxGeometry(0.2, 3, 8))
    wall.position.set(1, 1.5, 2)
    level.add(wall)
    root.updateMatrixWorld(true)
    sceneRegistry.nodes.set(LEVEL, level)
    sceneRegistry.byType.level?.add(LEVEL)
    sceneRegistry.nodes.set(zoneId, floor)
    sceneRegistry.nodes.set(wallId, wall)
    sceneRegistry.byType.wall?.add(wallId)

    const camera = new PerspectiveCamera(40, 1, 0.1, 100)
    camera.position.set(-1, 2.5, 2)
    camera.lookAt(5, elevation, 2)
    camera.updateMatrixWorld(true)
    const element = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    } as HTMLElement
    const press = { clientX: 50, clientY: 50 } as PointerEvent
    // Without isolation the wall is in front: no floor under the pointer.
    expect(resolveFloorRegion3D(press, element, camera)).toBeNull()
    usePaintIsolation.setState({ enabled: true, targetId: zoneId as AnyNodeId })
    expect(resolveFloorRegion3D(press, element, camera)?.room.zoneId).toBe(zoneId)
  })

  test('the plan refuses a floor region outside the isolated object', () => {
    const room = { zoneId, levelId: LEVEL }
    expect(paintIsolationAllowsFloorRegion(room, [2, 2])).toBe(true)
    usePaintIsolation.setState({ enabled: true, targetId: 'item_chair_a' as AnyNodeId })
    expect(paintIsolationAllowsFloorRegion(room, [2, 2])).toBe(false)
    usePaintIsolation.setState({ targetId: zoneId as AnyNodeId })
    expect(paintIsolationAllowsFloorRegion(room, [2, 2])).toBe(true)
  })

  test('in plan, a hole in an isolated floor plate is not plate', () => {
    const slab = {
      id: 'slab_isolated',
      type: 'slab',
      parentId: LEVEL,
      boundary: 'auto',
      zoneIds: ['zone_elsewhere'],
      elevation: 0,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      holes: [
        [
          [1, 1],
          [2, 1],
          [2, 2],
          [1, 2],
        ],
      ],
    } as unknown as AnyNode
    const nodes = { ...useScene.getState().nodes, [slab.id]: slab } as Record<string, AnyNode>
    const room = { zoneId: 'zone_elsewhere', levelId: LEVEL }
    usePaintIsolation.setState({ enabled: true, targetId: slab.id as AnyNodeId })
    expect(paintIsolationAllowsFloorRegion(room, [3, 3], nodes)).toBe(true)
    expect(paintIsolationAllowsFloorRegion(room, [1.5, 1.5], nodes)).toBe(false)
  })

  test('deleting the isolated object lets it go instead of hiding everything', () => {
    usePaintIsolation.setState({ enabled: true, targetId: 'item_chair_a' as AnyNodeId })
    useScene.getState().deleteNode('item_chair_a' as AnyNodeId)
    const { enabled, targetId } = usePaintIsolation.getState()
    // Still isolating: the next click picks another object.
    expect({ enabled, targetId }).toEqual({ enabled: true, targetId: null })
  })

  test('another edit keeps the isolated object', () => {
    usePaintIsolation.setState({ enabled: true, targetId: 'item_chair_a' as AnyNodeId })
    useScene.getState().deleteNode('item_chair_b' as AnyNodeId)
    expect(usePaintIsolation.getState().targetId).toBe('item_chair_a' as AnyNodeId)
  })

  test('a paint draft drops when isolation turns on, before any object is picked', () => {
    const off = { enabled: false, targetId: null }
    const picking = { enabled: true, targetId: null }
    const isolated = { enabled: true, targetId: 'item_chair_a' as AnyNodeId }
    expect(paintIsolationBoundaryChanged(picking, off)).toBe(true)
    expect(paintIsolationBoundaryChanged(isolated, picking)).toBe(true)
    expect(paintIsolationBoundaryChanged(off, isolated)).toBe(true)
    // Only the view changed: the draft stays.
    expect(paintIsolationBoundaryChanged({ ...isolated }, isolated)).toBe(false)
  })
})

describe('Escape while an object is isolated', () => {
  const realDocument = (globalThis as { document?: unknown }).document
  let overlayOpen = false
  let drafting = false
  beforeEach(() => {
    overlayOpen = false
    drafting = false
    // The page's overlays: one open dialog when `overlayOpen`, and always a
    // dialog closing (still in the page while it animates out).
    const overlay = (state: 'open' | 'closed') => ({
      getAttribute: (name: string) => (name === 'data-state' ? state : null),
      getClientRects: () => [{}],
    })
    ;(globalThis as { document?: unknown }).document = {
      // The first match in page order: the closing dialog.
      querySelector: () => overlay('closed'),
      querySelectorAll: () =>
        overlayOpen ? [overlay('closed'), overlay('open')] : [overlay('closed')],
    }
  })
  afterEach(() => {
    ;(globalThis as { document?: unknown }).document = realDocument
    usePaintIsolation.setState({ enabled: false, targetId: null })
  })

  const pressEscape = (target: EventTarget) => {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' })
    target.dispatchEvent(event)
    return event
  }

  test('lets the object go with no paint panel mounted', () => {
    const host = new EventTarget()
    const release = bindPaintIsolationEscape(host, () => drafting)
    usePaintIsolation.setState({ enabled: true, targetId: 'item_chair' as AnyNodeId })
    expect(pressEscape(host).defaultPrevented).toBe(true)
    expect(usePaintIsolation.getState().targetId).toBeNull()
    release()
  })

  test('the release spends the key: a later window listener never sees it', () => {
    const host = new EventTarget()
    const release = bindPaintIsolationEscape(host, () => drafting)
    let panelSaw = false
    host.addEventListener(
      'keydown',
      () => {
        panelSaw = true
      },
      true,
    )
    usePaintIsolation.setState({ enabled: true, targetId: 'item_chair' as AnyNodeId })
    pressEscape(host)
    expect(usePaintIsolation.getState().targetId).toBeNull()
    expect(panelSaw).toBe(false)
    release()
  })

  test('leaves Escape to an open dialog', () => {
    const host = new EventTarget()
    const release = bindPaintIsolationEscape(host, () => drafting)
    usePaintIsolation.setState({ enabled: true, targetId: 'item_chair' as AnyNodeId })
    overlayOpen = true
    expect(pressEscape(host).defaultPrevented).toBe(false)
    expect(usePaintIsolation.getState().targetId).toBe('item_chair' as AnyNodeId)
    release()
  })

  test('leaves Escape to a paint draft in progress, which it cancels', () => {
    const host = new EventTarget()
    const release = bindPaintIsolationEscape(host, () => drafting)
    usePaintIsolation.setState({ enabled: true, targetId: 'item_chair' as AnyNodeId })
    drafting = true
    expect(pressEscape(host).defaultPrevented).toBe(false)
    expect(usePaintIsolation.getState().targetId).toBe('item_chair' as AnyNodeId)
    release()
  })

  test('does nothing with nothing isolated, so the editor keeps its Escape', () => {
    const host = new EventTarget()
    const release = bindPaintIsolationEscape(host, () => drafting)
    usePaintIsolation.setState({ enabled: true, targetId: null })
    expect(pressEscape(host).defaultPrevented).toBe(false)
    release()
  })
})

describe('choosing the isolation mode', () => {
  afterEach(() => usePaintIsolation.setState({ enabled: false, targetId: null }))

  test('choosing Isolated again keeps the isolated object', () => {
    usePaintIsolation.setState({ enabled: true, targetId: 'item_chair' as AnyNodeId })
    usePaintIsolation.getState().setEnabled(true)
    expect(usePaintIsolation.getState().targetId).toBe('item_chair' as AnyNodeId)
  })

  test('switching to Regular lets the object go', () => {
    usePaintIsolation.setState({ enabled: true, targetId: 'item_chair' as AnyNodeId })
    usePaintIsolation.getState().setEnabled(false)
    const { enabled, targetId } = usePaintIsolation.getState()
    expect({ enabled, targetId }).toEqual({ enabled: false, targetId: null })
  })
})

describe('the zoom put back when isolation ends', () => {
  test('goes back onto the projection it was saved on', () => {
    const camera = new OrthographicCamera()
    camera.zoom = 3
    expect(paintIsolationRestoreZoom({ zoom: 1.5, orthographic: true }, camera)).toBe(1.5)
  })

  test('is left alone when the projection changed while isolated', () => {
    const perspective = new PerspectiveCamera()
    expect(paintIsolationRestoreZoom({ zoom: 40, orthographic: true }, perspective)).toBeNull()
    const orthographic = new OrthographicCamera()
    orthographic.zoom = 12
    expect(paintIsolationRestoreZoom({ zoom: 1, orthographic: false }, orthographic)).toBeNull()
  })
})

describe('isolation framing bounds', () => {
  test('a hidden helper under the object does not widen the frame', () => {
    const object = new Group()
    object.add(new Mesh(new BoxGeometry(1, 1, 1)))
    const helper = new Group()
    helper.visible = false
    helper.add(new Mesh(new BoxGeometry(10, 10, 10)))
    object.add(helper)
    const bounds = paintIsolationBounds(object, 0)
    expect(bounds?.size.x).toBeCloseTo(1)
    expect(bounds?.size.y).toBeCloseTo(1)
  })

  test('an object hidden itself, or with nothing drawn, still frames', () => {
    const object = new Group()
    object.visible = false
    const hidden = new Mesh(new BoxGeometry(2, 2, 2))
    hidden.visible = false
    object.add(hidden)
    expect(paintIsolationBounds(object, 0)?.size.x).toBeCloseTo(2)
  })
})
