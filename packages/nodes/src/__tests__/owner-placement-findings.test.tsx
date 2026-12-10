import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  emitter,
  evaluateSurface,
  ItemNode,
  LevelNode,
  nodeRegistry,
  SiteNode,
  sceneRegistry,
  useScene,
  WallNode,
  worldPoses,
} from '@pascal-app/core'
import {
  FloorplanNodePreview,
  PlacementFamilyTool,
  useEditor,
  useInteractionScope,
  usePlacementPreview,
} from '@pascal-app/editor'
import { NodeRenderer, useViewer } from '@pascal-app/viewer'
import { events, type RootStore, useThree } from '@react-three/fiber'
import { act, type create } from '@react-three/test-renderer'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  BoxGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  Quaternion,
  Vector3,
} from 'three'
import { PlacementReason3DLayer } from '../../../editor/src/components/editor/placement-reason-3d-layer'
import { useGridEvents } from '../../../editor/src/hooks/use-grid-events'
import { createPlacementFamilyGesture } from '../../../editor/src/lib/placement-family'
import { ItemGLTFLoader } from '../item/model-loader'
import {
  installMountedScene,
  LevelScene,
  mount,
  RegisteredSystems,
  SceneSystems,
  settle,
} from './harness'

const site = SiteNode.parse({})
const building = BuildingNode.parse({ parentId: site.id })
const level = LevelNode.parse({ parentId: building.id })
// Off the origin and turned, so a frame applied twice shows up as a visible offset.
const wall = WallNode.parse({ parentId: level.id, start: [2, 1], end: [2, 7], height: 2.6 })

let htmlChildren: ReactNode[] = []
installMountedScene({
  html: (props) => {
    htmlChildren.push(props.children)
    return null
  },
  modelSize: (url) => (url.includes('shelf') ? [0.74, 0.04, 0.32] : [0.2, 0.3, 0.2]),
})

function Grid() {
  const canvas = useThree((s) => s.gl.domElement)
  if (!(canvas as { __native?: EventTarget }).__native) {
    const target = Object.assign(new EventTarget(), {
      setPointerCapture() {},
      releasePointerCapture() {},
    })
    Object.assign(canvas, {
      __native: target,
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 1000 }),
    })
  }
  useGridEvents(0)
  return null
}

function Scene({ levelEvents = false }: { levelEvents?: boolean }) {
  const armed = useEditor((s) => s.mode === 'build' && !!s.tool)
  return (
    <>
      {/* The level's own renderer listens for pointer events, as hits bubble to it in the app. */}
      {levelEvents ? (
        <NodeRenderer nodeId={level.id} />
      ) : (
        <LevelScene building={building} level={level} />
      )}
      <Grid />
      {armed && <PlacementFamilyTool />}
      <PlacementReason3DLayer />
      <SceneSystems />
      <RegisteredSystems />
    </>
  )
}

function seed(entries: AnyNode[], tool: string) {
  htmlChildren = []
  Object.assign(window, { location: { search: '' } })
  const nodes = Object.fromEntries(
    [site, building, level, wall, ...entries].map((n) => [n.id, { ...n, children: [] }]),
  ) as Record<AnyNodeId, AnyNode>
  for (const n of Object.values(nodes))
    if (n.parentId) (nodes[n.parentId] as AnyNode & { children: string[] })?.children?.push(n.id)
  useScene.setState({
    nodes,
    rootNodeIds: [site.id],
    dirtyNodes: new Set([wall, ...entries].map((n) => n.id)),
    readOnly: false,
    materials: {},
    collections: {},
    installedPlugins: [],
  })
  useScene.temporal.getState().clear()
  useInteractionScope.getState().end()
  useEditor.setState({
    mode: 'build',
    tool,
    movingNodeOrigin: '3d',
    placementDragMode: false,
    isFloorplanHovered: false,
    viewLayouts: {},
  })
  useEditor.getState().setSnappingMode('item', 'off')
  useEditor.getState().setSnappingMode('wall', 'off')
  useEditor.getState().setContinuation('point', 'single')
  useViewer.setState({
    textures: false,
    cameraDragging: false,
    inputDragging: false,
    showZones: false,
    showMeasurements: false,
    selection: { buildingId: building.id, levelId: level.id, zoneId: null, selectedIds: [] },
  })
}

function pointer(
  camera: [number, number, number],
  target: [number, number, number],
  // The canvas listener can see a pointer event before the mesh handlers, or alone.
  order: 'mesh-first' | 'canvas-first' | 'canvas-only' = 'mesh-first',
) {
  const object = sceneRegistry.nodes.get(level.id)! as Object3D & { __r3f: { root: RootStore } }
  const store = object.__r3f.root
  const manager = events(store)
  store.setState({ events: manager })
  const state = store.getState()
  state.setSize(1000, 1000)
  state.camera.position.set(...camera)
  state.camera.up.set(0, 1, 0)
  state.camera.lookAt(...target)
  state.camera.updateMatrixWorld()
  state.raycaster.layers.enableAll()
  return async (point: Vector3, click = false) => {
    state.scene.updateMatrixWorld(true)
    const ndc = point.clone().project(state.camera)
    const native = Object.assign(new Event(click ? 'pointerup' : 'pointermove'), {
      offsetX: (ndc.x + 1) * 500,
      offsetY: (1 - ndc.y) * 500,
      clientX: (ndc.x + 1) * 500,
      clientY: (1 - ndc.y) * 500,
      pointerId: 1,
      button: 0,
    })
    const mesh = () => manager.handlers![click ? 'onPointerUp' : 'onPointerMove'](native as never)
    await act(async () => {
      if (order === 'mesh-first') mesh()
      state.gl.domElement.dispatchEvent(native)
      if (click)
        state.gl.domElement.dispatchEvent(
          Object.assign(new Event('click'), {
            clientX: native.clientX,
            clientY: native.clientY,
            button: 0,
          }),
        )
      await Promise.resolve()
      if (order === 'canvas-first') mesh()
    })
  }
}

function previewMesh(renderer: Awaited<ReturnType<typeof create>>) {
  const group = renderer.scene.findAll((entry) => entry.instance?.name === 'placement-preview')[0]
    ?.instance as Object3D | undefined
  if (!group) throw new Error('Expected a placement preview')
  return group.children[0]!
}

function worldTransform(object: Object3D) {
  object.updateWorldMatrix(true, false)
  return {
    position: object.getWorldPosition(new Vector3()),
    quaternion: object.getWorldQuaternion(new Quaternion()),
  }
}

for (const kind of ['window', 'door'] as const)
  for (const view of ['3d', '2d'] as const)
    test(`${kind} ghost over a wall (${view}) is drawn exactly where the click commits it`, async () => {
      seed([], kind)
      const renderer = await mount(<Scene />)
      await settle(renderer)
      if (view === '3d') {
        const send = pointer([6, 1.4, 4], [2, 1.2, 4])
        const at = new Vector3(2.1, 1.2, 3.5)
        await send(at)
        await settle(renderer)
        const ghost = worldTransform(previewMesh(renderer))
        await send(at, true)
        await settle(renderer)
        const placed = useScene.document.byKind(kind)[0]!
        expect(placed.parentId).toBe(wall.id)
        const committed = worldTransform(sceneRegistry.nodes.get(placed.id)!)
        expect(ghost.position.distanceTo(committed.position)).toBeLessThan(1e-6)
        expect(Math.abs(ghost.quaternion.dot(committed.quaternion))).toBeCloseTo(1, 6)
      } else {
        const Element = class {
          closest() {
            return this
          }
        }
        const saved = Object.getOwnPropertyDescriptor(globalThis, 'Element')
        Object.defineProperty(globalThis, 'Element', { configurable: true, value: Element })
        try {
          const event = (position: [number, number, number]) =>
            ({
              position,
              localPosition: position,
              nativeEvent: { target: new Element(), altKey: false },
            }) as never
          await act(async () => emitter.emit('grid:move', event([2.05, 0, 4.5])))
          await settle(renderer)
          const ghost = worldTransform(previewMesh(renderer))
          await act(async () => emitter.emit('grid:click', event([2.05, 0, 4.5])))
          await settle(renderer)
          const placed = useScene.document.byKind(kind)[0]!
          expect(placed.parentId).toBe(wall.id)
          const committed = worldTransform(sceneRegistry.nodes.get(placed.id)!)
          expect(ghost.position.distanceTo(committed.position)).toBeLessThan(1e-6)
          expect(Math.abs(ghost.quaternion.dot(committed.quaternion))).toBeCloseTo(1, 6)
        } finally {
          if (saved) Object.defineProperty(globalThis, 'Element', saved)
          else Reflect.deleteProperty(globalThis, 'Element')
        }
      }
      await renderer.unmount()
    })

function placeShelf() {
  const node = ItemNode.parse({
    parentId: level.id,
    asset: {
      id: 'kitchen-shelf',
      name: 'Shelf',
      category: 'furniture',
      thumbnail: '',
      src: '/shelf.glb',
      dimensions: [0.74, 0.04, 0.32],
      attachTo: 'wall-side',
      surface: { height: 0.04 },
    },
  })
  const nodes = useScene.getState().nodes
  const storedWall = nodes[wall.id]!
  const at = evaluateSurface(storedWall, 'a', 3, 1.4, (id) => nodes[id]).position
  const gesture = createPlacementFamilyGesture({
    node,
    definition: nodeRegistry.get('item')!.placement!,
  })
  const running = gesture.start()
  running.preview({
    host: storedWall,
    feature: 'a',
    point: at,
    parentId: level.id,
    view: '3d',
    gridStep: 0,
  })
  if (!gesture.proposal()?.valid) throw new Error('Expected the shelf to mount on the wall')
  running.commit()
  useScene.temporal.getState().clear()
  return useScene.document.get(gesture.committedId() as AnyNodeId)!
}

const plantAsset = {
  id: 'plant',
  name: 'Plant',
  category: 'decor',
  thumbnail: '',
  src: '/plant.glb',
  dimensions: [0.2, 0.3, 0.2] as [number, number, number],
}

for (const authored of ['flat', 'z-up'] as const)
  test(`a floor item over a wall shelf (${authored} model) lands on the shelf, not the wall`, async () => {
    if (authored === 'z-up')
      // Exported models often turn their meshes to swap Z-up for Y-up: face normals are mesh-local.
      (
        ItemGLTFLoader.prototype.load as unknown as { mockImplementation: Function }
      ).mockImplementation((url: string, onLoad: (gltf: unknown) => void) => {
        const size: [number, number, number] =
          url === '/plant.glb' ? [0.2, 0.3, 0.2] : [0.74, 0.04, 0.32]
        const mesh = new Mesh(
          new BoxGeometry(size[0], size[2], size[1]).translate(0, 0, size[1] / 2),
          new MeshBasicMaterial(),
        )
        mesh.rotation.x = -Math.PI / 2
        const scene = new Group()
        scene.add(mesh)
        onLoad({ scene, scenes: [scene], animations: [], cameras: [], asset: {}, parser: {} })
      })
    seed([], 'item')
    // The shelf is mounted through the real wall placement, as a user would hang it.
    const shelfSeed = placeShelf()
    useEditor.setState({ selectedItem: plantAsset as never })
    const renderer = await mount(<Scene />)
    await settle(renderer)
    const shelfPose = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(
      shelfSeed.id,
    )!
    // The shelf top, seen from the room side and above.
    const outward = shelfPose.axes[2]
    const top = new Vector3(...shelfPose.position)
      .addScaledVector(new Vector3(...outward), 0.08)
      .add(new Vector3(0, 0.04, 0))
    const send = pointer(
      [top.x + outward[0] * 3, top.y + 2, top.z + outward[2] * 3],
      [top.x, top.y, top.z],
    )
    await send(top)
    await settle(renderer)
    await send(top, true)
    await settle(renderer)
    const plant = useScene.document.byKind('item').find((n) => n.id !== shelfSeed.id)!
    expect(plant).toBeDefined()
    expect(plant.parentId).toBe(shelfSeed.id)
    await renderer.unmount()
  })

test('a floor item over the top of a shelf hung upside down never drops to the floor below', async () => {
  seed([], 'item')
  const shelfSeed = placeShelf()
  // Spun half a turn on the wall, as scenes made before wall items were kept upright store it:
  // the face that points up is the shelf's underside, which is not a surface it offers.
  useScene.getState().updateNode(shelfSeed.id, { surfaceRotation: Math.PI } as Partial<AnyNode>)
  useScene.temporal.getState().clear()
  useEditor.setState({ selectedItem: plantAsset as never })
  const renderer = await mount(<Scene levelEvents />)
  await settle(renderer)
  const shelfPose = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(
    shelfSeed.id,
  )!
  expect(shelfPose.axes[1][1]).toBeLessThan(-0.99)
  const outward = shelfPose.axes[2]
  const face = new Vector3(...shelfPose.position)
    .addScaledVector(new Vector3(...outward), 0.08)
    .add(new Vector3(0, -0.002, 0))
  const send = pointer(
    [face.x + outward[0] * 3, face.y + 2, face.z + outward[2] * 3],
    [face.x, face.y, face.z],
  )
  await send(face)
  await settle(renderer)
  await send(face, true)
  await settle(renderer)
  const plant = useScene.document.byKind('item').find((n) => n.id !== shelfSeed.id)
  // Before, the level took the shelf's face as its own floor and dropped the plant under it.
  if (plant) {
    expect(plant.parentId).not.toBe(level.id)
    const at = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(plant.id)!
    expect(at.position[1]).toBeGreaterThan(shelfPose.position[1] - 0.5)
  }
  await renderer.unmount()
})

test('a shelf hung through the tool keeps its top up and takes a plant on it', async () => {
  seed([], 'item')
  useEditor.setState({
    selectedItem: {
      id: 'kitchen-shelf',
      name: 'Shelf',
      category: 'furniture',
      thumbnail: '',
      src: '/shelf.glb',
      dimensions: [0.74, 0.04, 0.32],
      attachTo: 'wall-side',
      surface: { height: 0.04 },
    } as never,
  })
  const renderer = await mount(<Scene levelEvents />)
  await settle(renderer)
  // Hung from the room side of the wall, looking along -x, as the user does it.
  const hang = pointer([6, 2, 4], [2, 1.4, 4])
  await hang(new Vector3(2.1, 1.4, 4))
  await settle(renderer)
  await hang(new Vector3(2.1, 1.4, 4), true)
  await settle(renderer)
  const shelf = useScene.document.byKind('item')[0]!
  expect(shelf.parentId).toBe(wall.id)
  const shelfPose = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(shelf.id)!
  expect(shelfPose.axes[1][1]).toBeGreaterThan(0.99)
  useEditor.setState({ mode: 'build', tool: 'item', selectedItem: plantAsset as never })
  await settle(renderer)
  const outward = shelfPose.axes[2]
  const top = new Vector3(...shelfPose.position)
    .addScaledVector(new Vector3(...outward), 0.08)
    .add(new Vector3(0, 0.04, 0))
  const send = pointer(
    [top.x + outward[0] * 3, top.y + 2, top.z + outward[2] * 3],
    [top.x, top.y, top.z],
  )
  await send(top)
  await settle(renderer)
  await send(top, true)
  await settle(renderer)
  const plant = useScene.document.byKind('item').find((n) => n.id !== shelf.id)!
  expect(plant).toBeDefined()
  expect(plant.parentId).toBe(shelf.id)
  await renderer.unmount()
})

for (const order of ['canvas-first', 'canvas-only', 'mesh-first'] as const)
  test(`a floor item over a wall shelf lands on its top and refuses its front, never the wall (${order})`, async () => {
    seed([], 'item')
    const shelfSeed = placeShelf()
    useEditor.setState({ selectedItem: plantAsset as never })
    const renderer = await mount(<Scene levelEvents />)
    await settle(renderer)
    const shelfPose = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(
      shelfSeed.id,
    )!
    const outward = new Vector3(...shelfPose.axes[2])
    const base = new Vector3(...shelfPose.position)
    // The front face: seen from straight ahead, the canvas surface query names the wall.
    const front = base
      .clone()
      .addScaledVector(outward, 0.16)
      .add(new Vector3(0, 0.02, 0))
    const ahead = pointer(
      [front.x + outward.x * 3, front.y, front.z + outward.z * 3],
      [front.x, front.y, front.z],
      order,
    )
    await ahead(front)
    await settle(renderer)
    expect(usePlacementPreview.getState().valid).toBe(false)
    await ahead(front, true)
    await settle(renderer)
    expect(useScene.document.byKind('item').filter((n) => n.id !== shelfSeed.id)).toHaveLength(0)
    const top = base
      .clone()
      .addScaledVector(outward, 0.08)
      .add(new Vector3(0, 0.04, 0))
    const send = pointer(
      [top.x + outward.x * 3, top.y + 2, top.z + outward.z * 3],
      [top.x, top.y, top.z],
      order,
    )
    await send(top)
    await settle(renderer)
    await send(top, true)
    await settle(renderer)
    const plant = useScene.document.byKind('item').find((n) => n.id !== shelfSeed.id)!
    expect(plant).toBeDefined()
    expect(plant.parentId).toBe(shelfSeed.id)
    await renderer.unmount()
  })

const pictureAsset = {
  id: 'picture',
  name: 'Picture',
  category: 'decor',
  thumbnail: '',
  src: '/picture.glb',
  dimensions: [0.2, 0.3, 0.2] as [number, number, number],
  attachTo: 'wall-side' as const,
}

function planEvent(position: [number, number, number]) {
  return {
    position,
    localPosition: position,
    nativeEvent: { target: { closest: () => true }, altKey: false },
  } as never
}

async function inPlan<T>(run: () => Promise<T>) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'Element')
  Object.defineProperty(globalThis, 'Element', { configurable: true, value: Object })
  try {
    return await run()
  } finally {
    if (saved) Object.defineProperty(globalThis, 'Element', saved)
    else Reflect.deleteProperty(globalThis, 'Element')
  }
}

function shownReason(): string {
  return htmlChildren
    .map((children) => renderToStaticMarkup(<>{children}</>))
    .filter((html) => html.includes('data-placement-reason'))
    .join('')
}

const cases = [
  { kind: 'item', reason: 'Point at a wall to place this.' },
  { kind: 'window', reason: 'Point at a wall to place this.' },
  { kind: 'door', reason: 'Point at a wall to place this.' },
] as const
for (const { kind, reason } of cases)
  for (const view of ['3d', '2d'] as const)
    test(`a ${kind === 'item' ? 'wall-only item' : kind} away from any wall (${view}) is a red ghost at the cursor with its reason`, async () => {
      seed([], kind)
      if (kind === 'item') useEditor.setState({ selectedItem: pictureAsset as never })
      const renderer = await mount(<Scene />)
      await settle(renderer)
      const cursor: [number, number, number] = [-2, 0, 4]
      if (view === '3d') {
        const send = pointer([-2, 6, 9], [-2, 0, 4])
        await send(new Vector3(...cursor))
      } else await inPlan(() => act(async () => emitter.emit('grid:move', planEvent(cursor))))
      await settle(renderer)
      const preview = usePlacementPreview.getState()
      expect(preview.valid).toBe(false)
      expect(preview.reason).toBe(reason)
      expect(preview.reasonAt?.[0]).toBeCloseTo(cursor[0], 1)
      expect(preview.reasonAt?.[2]).toBeCloseTo(cursor[2], 1)
      // The ghost follows the cursor instead of waiting where the node was made.
      const ghost = worldTransform(previewMesh(renderer).parent!).position
      expect(Math.hypot(ghost.x - cursor[0], ghost.z - cursor[2])).toBeLessThan(0.1)
      // 3D says why beside the cursor; the plan layer draws the same reason and anchor.
      expect(shownReason()).toContain(reason)
      if (view === '2d') {
        const plan = renderToStaticMarkup(
          <svg>
            <FloorplanNodePreview node={preview.node!} parentNode={preview.parentNode} />
          </svg>,
        )
        // Check the visible plan glyph, not the hidden 3D preview.
        expect(plan).toMatch(/<(?:path|polygon|rect|line)\b/)
        if (kind !== 'item') {
          const points = plan.match(/<polygon[^>]*points="([^"]+)"/)?.[1]
          expect(points).toBeDefined()
          const pairs = points!
            .trim()
            .split(/\s+/)
            .map((p) => p.split(',').map(Number))
          for (const [axis, cursorAxis] of [
            [0, 0],
            [1, 2],
          ] as const) {
            const coordinates = pairs.map((p) => p[axis]!)
            const center = (Math.min(...coordinates) + Math.max(...coordinates)) / 2
            expect(Math.abs(center - cursor[cursorAxis])).toBeLessThan(1)
          }
        }
      }
      if (view === '3d') await pointer([-2, 6, 9], [-2, 0, 4])(new Vector3(...cursor), true)
      else await inPlan(() => act(async () => emitter.emit('grid:click', planEvent(cursor))))
      await settle(renderer)
      expect(useScene.document.byKind(kind)).toHaveLength(0)
      await renderer.unmount()
    })
