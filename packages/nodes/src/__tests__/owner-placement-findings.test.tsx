import { expect, jest, spyOn, test } from 'bun:test'
import * as core from '@pascal-app/core'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CeilingNode,
  emitter,
  evaluateSurface,
  ItemNode,
  LevelNode,
  nodeRegistry,
  type PlacedDefinition,
  RockNode,
  ShelfNode,
  SiteNode,
  SlabNode,
  sceneRegistry,
  useScene,
  WallNode,
  WindowNode,
  worldPoses,
} from '@pascal-app/core'
import { ProceduralItemNode, transformPoint } from '@pascal-app/core/procedural-items'
import {
  FloorplanNodePreview,
  getPlacementSurface,
  holeEditScope,
  PlacementFamilyTool,
  SelectionManager,
  ToolManager,
  useEditor,
  useInteractionScope,
  useMovingNode,
  usePlacementPreview,
} from '@pascal-app/editor'
import { NodeRenderer, useViewer } from '@pascal-app/viewer'
import { events, type RootStore, useFrame, useThree } from '@react-three/fiber'
import { act, type create } from '@react-three/test-renderer'
import { Window } from 'happy-dom'
import { type ReactNode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  Box3,
  BoxGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  Quaternion,
  Vector3,
} from 'three'
import { radiatorRecipe } from '../../../core/src/procedural-items/fixtures'
import { PlacementReason3DLayer } from '../../../editor/src/components/editor/placement-reason-3d-layer'
import { FloorplanPlacementPreviewLayer } from '../../../editor/src/components/editor-2d/renderers/floorplan-placement-preview-layer'
import { SurfacePlacementFamilyTool } from '../../../editor/src/components/tools/families/placement-family-tool'
import { useGridEvents } from '../../../editor/src/hooks/use-grid-events'
import { createPlacementFamilyGesture } from '../../../editor/src/lib/placement-family'
import { placeNode } from '../../../editor/src/lib/placement-land'
import { renderCurrentMarkup } from '../../../editor/src/test-utils/render-current-markup'
import { ItemGLTFLoader } from '../item/model-loader'
import {
  boxAsset,
  installMountedScene,
  LevelScene,
  mountCompiled as mount,
  RegisteredSystems,
  SceneSystems,
  settle,
} from './harness'
import { click as clickOn, pressDown } from './press-click'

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

function Grid({ follow = false }: { follow?: boolean }) {
  const [y, setY] = useState(0)
  // The editor's grid lies on the surface in hand.
  useFrame(() => follow && setY(getPlacementSurface()?.point.y ?? 0))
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
  useGridEvents(y)
  return null
}

function Scene({
  followSurface = false,
  levelEvents = false,
}: {
  followSurface?: boolean
  levelEvents?: boolean
}) {
  const moving = useMovingNode()
  const armed = useEditor((s) => s.mode === 'build' && !!s.tool) || !!moving
  return (
    <>
      {/* The level's own renderer listens for pointer events, as hits bubble to it in the app. */}
      {levelEvents ? (
        <NodeRenderer nodeId={level.id} />
      ) : (
        <LevelScene building={building} level={level} />
      )}
      <Grid follow={followSurface} />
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
      if (click) pressDown()
      if (order === 'mesh-first') mesh()
      state.gl.domElement.dispatchEvent(native)
    })
    const at = { clientX: native.clientX, clientY: native.clientY }
    await act(async () => {
      if (click) {
        const native = Object.assign(new Event('click'), { ...at, button: 0 })
        // The window hears a click before the canvas does, and may keep it.
        let kept = false
        native.stopPropagation = () => {
          kept = true
        }
        window.dispatchEvent(native)
        if (!kept) state.gl.domElement.dispatchEvent(native)
      }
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
          await act(async () => clickOn('grid:click', event([2.05, 0, 4.5])))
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
    definition: nodeRegistry.get('item')!.placement! as PlacedDefinition,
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
  for (const view of ['3d', '2d'])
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
      const draft = preview.node as AnyNode & { height?: number; position: number[] }
      const expectedHeight =
        kind === 'door' ? draft.height! / 2 : kind === 'window' ? 0.5 + draft.height! / 2 : 0
      expect(ghost.y).toBeCloseTo(cursor[1] + expectedHeight, 6)
      expect(draft.position[1]).toBeCloseTo(cursor[1] + expectedHeight, 6)
      // 3D says why beside the cursor; the plan layer draws the same reason and anchor.
      expect(shownReason()).toContain(reason)
      if (view === '2d') {
        const plan = renderToStaticMarkup(
          <svg>
            <FloorplanNodePreview
              node={preview.node!}
              parentNode={preview.parentNode}
              refused={!preview.valid}
            />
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
      else await inPlan(() => act(async () => clickOn('grid:click', planEvent(cursor))))
      await settle(renderer)
      expect(useScene.document.byKind(kind)).toHaveLength(0)
      await renderer.unmount()
    })

for (const kind of ['door', 'window', 'item', 'fence-gate', 'fence-opening'] as const)
  for (const view of ['3d', '2d'] as const)
    test(`refused ${kind} rests above an elevated surface (${view}) without writing the scene`, async () => {
      const slab = SlabNode.parse({
        parentId: level.id,
        elevation: 0.6,
        polygon: [
          [-4, 2],
          [0, 2],
          [0, 6],
          [-4, 6],
        ],
      })
      seed([slab], kind)
      if (kind === 'item') useEditor.setState({ selectedItem: pictureAsset as never })
      const renderer = await mount(<Scene />)
      await settle(renderer)
      const saved = useScene.getState().nodes
      const cursor: [number, number, number] = [-2, 0.6, 4]
      if (view === '3d') await pointer([-2, 6, 9], cursor)(new Vector3(...cursor))
      else await inPlan(() => act(async () => emitter.emit('grid:move', planEvent(cursor))))
      await settle(renderer)
      const preview = usePlacementPreview.getState()
      expect(preview.valid).toBe(false)
      const mesh = previewMesh(renderer)
      mesh.updateWorldMatrix(true, true)
      const bounds = new Box3().setFromObject(mesh)
      expect(bounds.isEmpty()).toBe(false)
      if (kind === 'window') {
        // The casing extends slightly below the opening's half-metre sill.
        const draft = preview.node as AnyNode & { position: number[]; height: number }
        expect(draft.position[1]! - draft.height / 2).toBeCloseTo(cursor[1] + 0.5, 6)
        expect(bounds.min.y).toBeGreaterThan(cursor[1] + 0.4)
      } else expect(bounds.min.y).toBeCloseTo(cursor[1], 2)
      const origin = worldTransform(mesh.parent!).position
      expect(origin.x).toBeCloseTo(cursor[0], 1)
      expect(origin.z).toBeCloseTo(cursor[2], 1)
      expect(preview.reasonAt?.[1]).toBeCloseTo(cursor[1], 6)
      expect(getPlacementSurface()?.point.y).toBeCloseTo(cursor[1], 6)
      expect(useScene.getState().nodes).toBe(saved)
      if (view === '2d') {
        const plan = renderToStaticMarkup(
          <svg>
            <FloorplanNodePreview
              node={preview.node!}
              parentNode={preview.parentNode}
              refused={!preview.valid}
            />
          </svg>,
        )
        expect(plan).toMatch(/<(?:path|polygon|rect|line)\b/)
      }
      await renderer.unmount()
    })

for (const refusal of ['unsupported face', '2d other surface', 'parent chain'] as const)
  test(`refused rock preserves its Site footprint at the cursor: ${refusal}`, () => {
    const offsetBuilding = BuildingNode.parse({
      ...building,
      position: [10, 2, -8],
      rotation: [0, Math.PI / 2, 0],
    })
    const upperLevel = LevelNode.parse({ ...level, baseElevation: 3, level: 1 })
    const rock = RockNode.parse({
      parentId: site.id,
      polygon: [
        [12, 6],
        [14, 6],
        [14, 8],
        [12, 8],
      ],
    })
    seed([offsetBuilding, upperLevel, rock], 'rock')
    const nodes = useScene.getState().nodes
    const draft =
      refusal === '2d other surface'
        ? { ...rock, surfaceBinding: { target: wall.id, feature: 'a', u: 1, v: 1 } }
        : rock
    const proposal = placeNode(
      draft,
      nodeRegistry.get('rock')!.placement! as PlacedDefinition,
      {
        point: [13, 0, 7],
        parentId: refusal === 'parent chain' ? null : level.id,
        unsupported: refusal === 'unsupported face',
        view: refusal === '2d other surface' ? '2d' : '3d',
        moving: true,
        gridStep: 0,
      },
      nodes,
    )
    expect(proposal.valid).toBe(false)
    expect(proposal.reason).toBe(
      refusal === '2d other surface'
        ? 'Switch to 3D to move this onto another surface.'
        : 'This can’t be placed on this surface.',
    )
    expect(proposal.node.parentId).toBe(site.id)
    expect('position' in proposal.node).toBe(false)
    expect((proposal.node as RockNode).polygon).toEqual(rock.polygon)
    const pose = worldPoses({ ...nodes, [rock.id]: proposal.node }, { explicitParents: true }).pose(
      rock.id,
    )!
    expect(transformPoint(pose, [13, 0, 7])).toEqual([13, 0, 7])
    expect(useScene.getState().nodes).toBe(nodes)
  })

test('refused rock ghost keeps its Site geometry through an offset detached level', async () => {
  const offsetBuilding = BuildingNode.parse({
    ...building,
    parentId: null,
    position: [10, 2, -8],
    rotation: [0, Math.PI / 2, 0],
  })
  const upperLevel = LevelNode.parse({ ...level, baseElevation: 3, level: 1 })
  const rock = RockNode.parse({
    parentId: site.id,
    polygon: [
      [12, 6],
      [14, 6],
      [14, 8],
      [12, 8],
    ],
  })
  seed([offsetBuilding, upperLevel, rock], 'rock')
  const nodes = useScene.getState().nodes
  const renderer = await mount(
    <group position={offsetBuilding.position} rotation={offsetBuilding.rotation}>
      <SurfacePlacementFamilyTool source={rock} />
    </group>,
  )
  try {
    await act(async () =>
      emitter.emit('grid:move', {
        position: [13, 0, 7],
        localPosition: [13, 0, 7],
        nativeEvent: { altKey: false },
      } as never),
    )
    await settle(renderer)
    const preview = usePlacementPreview.getState()
    expect(preview.valid).toBe(false)
    expect(preview.node?.parentId).toBe(site.id)
    expect('position' in preview.node!).toBe(false)
    expect((preview.node as RockNode).polygon).toEqual(rock.polygon)
    const ghost = previewMesh(renderer).parent!
    ghost.updateWorldMatrix(true, false)
    const center = new Vector3(13, 0, 7).applyMatrix4(ghost.matrixWorld)
    expect(center.x).toBeCloseTo(13, 6)
    expect(center.y).toBeCloseTo(0, 6)
    expect(center.z).toBeCloseTo(7, 6)
    expect(useScene.getState().nodes).toBe(nodes)
  } finally {
    await renderer.unmount()
  }
})

test('hostless gate fallback follows yaw and is shown only for refused plan previews', async () => {
  seed([], 'fence-gate')
  jest.useRealTimers()
  const dom = new Window()
  const globals = [
    'window',
    'document',
    'HTMLElement',
    'navigator',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  const saved = globals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key))
  for (const key of globals)
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: key === 'window' ? dom : key === 'IS_REACT_ACT_ENVIRONMENT' ? true : dom[key],
    })
  const container = document.createElement('div')
  const root = createRoot(container)
  const definition = nodeRegistry.get('fence-gate')!
  const gate = definition.schema.parse({ ...definition.defaults(), parentId: level.id }) as AnyNode
  try {
    await act(async () =>
      root.render(
        <svg>
          <FloorplanPlacementPreviewLayer />
        </svg>,
      ),
    )
    for (const yaw of [0, Math.PI / 4, -Math.PI / 2]) {
      const draft = { ...gate, position: [3, 0, 5], rotation: [0, yaw, 0] } as AnyNode
      await act(async () => {
        usePlacementPreview.getState().set(draft)
        usePlacementPreview.getState().setValidity(false)
      })
      const rect = container.querySelector('rect')!
      expect(rect).not.toBeNull()
      expect(rect.getAttribute('width')).toBe('1.1')
      expect(rect.parentElement!.getAttribute('transform')).toBe(
        `translate(3 5) rotate(${(-yaw * 180) / Math.PI})`,
      )
      await act(async () => usePlacementPreview.getState().setValidity(true))
      expect(container.querySelector('rect')).toBeNull()
      // A stateless host preview also preserves a builder's intentional null result.
      expect(renderToStaticMarkup(<FloorplanNodePreview node={draft} />)).toBe('')
    }
  } finally {
    await act(async () => root.unmount())
    globals.forEach((key, index) => {
      const descriptor = saved[index]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    })
    await dom.happyDOM.close()
    jest.useFakeTimers()
  }
})

for (const kind of ['item', 'shelf'] as const)
  test(`the ${kind} plan preview reads no siblings per move at 2,000 nodes`, () => {
    const make = () =>
      kind === 'item'
        ? ItemNode.parse({ parentId: level.id, asset: boxAsset })
        : ShelfNode.parse({ parentId: level.id })
    seed(Array.from({ length: 1996 }, make), kind)
    expect(useScene.document.nodeCount).toBe(2000)
    const draft = make()
    const draw = (x: number) =>
      renderCurrentMarkup(<FloorplanNodePreview node={{ ...draft, position: [x, 0, 2] }} />)
    const first = draw(1)
    const queries = spyOn(core, 'queryNodes')
    const parents = spyOn(useScene.document, 'byParent')
    try {
      expect(draw(2)).not.toEqual(first)
      expect(draw(3)).not.toEqual(first)
      const reads = [...queries.mock.results, ...parents.mock.results]
      expect(reads.flatMap(({ value }) => value).length).toBe(0)
    } finally {
      parents.mockRestore()
      queries.mockRestore()
    }
  })

test('a wall plan preview only sees siblings on its own parent', () => {
  seed([], 'wall')
  const draft = WallNode.parse({ parentId: level.id, start: [2, 1], end: [5, 1] })
  const levelData = spyOn(nodeRegistry.get('wall')!, 'computeFloorplanLevelData')
  try {
    renderCurrentMarkup(<FloorplanNodePreview node={draft} />)
    expect(levelData.mock.calls.at(-1)![0].siblings.map((n) => n.id)).toEqual([draft.id, wall.id])
    Reflect.deleteProperty(draft, 'parentId')
    renderCurrentMarkup(<FloorplanNodePreview node={draft} />)
    expect(levelData.mock.calls.at(-1)![0].siblings.map((n) => n.id)).toEqual([draft.id])
  } finally {
    levelData.mockRestore()
  }
})

test('the plan ghost of a column keeps drawing in the frame its node reaches the scene', async () => {
  seed([], 'column')
  const renderer = await mount(<Scene />)
  await settle(renderer)
  await inPlan(() => act(async () => emitter.emit('grid:move', planEvent([-2, 0, 4]))))
  await settle(renderer)
  const ghost = usePlacementPreview.getState().node!
  const draw = () => renderCurrentMarkup(<FloorplanNodePreview node={ghost} />)
  expect(draw()).toContain('<polygon')
  await inPlan(() => act(async () => clickOn('grid:click', planEvent([-2, 0, 4]))))
  expect(useScene.document.byKind('column').map(({ id }) => id)).toEqual([ghost.id as never])
  expect(draw()).toContain('<polygon')
  await renderer.unmount()
})

const behind = {
  'the floor': () =>
    SlabNode.parse({
      parentId: level.id,
      elevation: 0.05,
      polygon: [
        [-6, 0],
        [2, 0],
        [2, 8],
        [-6, 8],
      ],
    }),
  'another wall': () =>
    WallNode.parse({ parentId: level.id, start: [-1, 1], end: [-1, 7], height: 2.6 }),
}
for (const kind of ['door', 'window'] as const)
  for (const [name, make] of Object.entries(behind))
    test(`a ${kind} shown in a wall is placed there by the first click, with ${name} seen through its hole`, async () => {
      seed([make()], kind)
      const renderer = await mount(<Scene />)
      await settle(renderer)
      const send = pointer(
        name === 'the floor' ? [6, 5, 4] : [6, 1.6, 4],
        [2, 1.2, 4],
        'mesh-first',
      )
      const at = new Vector3(2.1, 1.2, 3.5)
      const shown = () => usePlacementPreview.getState()
      await send(at)
      await settle(renderer)
      expect(shown().node?.parentId).toBe(wall.id)
      // The wall is cut by now: the pointer sees through it, and still points at it.
      await send(at)
      await settle(renderer)
      expect(shown()).toMatchObject({ valid: true, node: { parentId: wall.id } })
      await send(at, true)
      await settle(renderer)
      expect(useScene.document.byKind(kind).map(({ parentId }) => parentId)).toEqual([wall.id])
      await renderer.unmount()
    })

for (const how of ['its handle', 'the Move button'] as const)
  test(`a window taken by ${how} stays under the pointer, with the floor seen through its hole`, async () => {
    const window = WindowNode.parse({
      parentId: wall.id,
      wallId: wall.id,
      position: [3, 1.4, 0],
      width: 1.2,
      height: 1.2,
    })
    seed([behind['the floor'](), window], 'select')
    useEditor.setState({ mode: 'select', tool: null })
    const renderer = await mount(<Scene />)
    await settle(renderer)
    const send = pointer([7, 3, 4], [2, 1.4, 4])
    const now = () => usePlacementPreview.getState()
    await act(async () => {
      if (how === 'its handle') useEditor.getState().setPlacementDragMode(true)
      useEditor.getState().setMovingNode(useScene.document.get(window.id)!)
    })
    await settle(renderer)
    // The wall runs along z from 1: the middle of the window is at z = 4, its face toward +x.
    // Its handle carries it by where it was taken; the button centers it on the pointer.
    const taken = how === 'its handle' ? 0.4 : 0
    for (const z of [4.4, 4.45, 4.6, 4.9]) {
      await send(new Vector3(2.05, 1.4, z))
      await settle(renderer)
      expect(now()).toMatchObject({ valid: true, node: { parentId: wall.id } })
      const [along, height] = (now().node as WindowNode).position
      expect(Math.abs(along - (z - 1 - taken))).toBeLessThan(0.1)
      expect(Math.abs(height - 1.4)).toBeLessThan(0.1)
    }
    await act(async () => useEditor.getState().setMovingNode(null))
    await renderer.unmount()
  })

const plate = {
  polygon: [
    [-1, -1],
    [9, -1],
    [9, 9],
    [-1, 9],
  ] as [number, number][],
}
for (const [kind, surface, camera] of [
  ['slab', SlabNode.parse({ ...plate, parentId: level.id }), [5, 14, 12]],
  ['ceiling', CeilingNode.parse({ ...plate, parentId: level.id, height: 2.6 }), [5, 14, 12]],
] as [string, SlabNode | CeilingNode, [number, number, number]][]) {
  test(`${kind}: a hole is drawn in 3D on the selected surface, which stays put`, async () => {
    seed([surface], 'select')
    useEditor.setState({ mode: 'select', tool: null, phase: 'building' })
    useViewer.getState().setSelection({ selectedIds: [surface.id] })
    // The plate's finish asks for its texture.
    Object.assign(globalThis, { ProgressEvent: class extends Event {} })
    const renderer = await mount(
      <>
        <Scene followSurface />
        <SelectionManager />
        <ToolManager />
      </>,
    )
    await settle(renderer)
    await act(async () =>
      useInteractionScope.getState().begin(holeEditScope({ nodeId: surface.id, holeIndex: -1 })),
    )
    await settle(renderer)
    const live = () => useScene.getState().nodes[surface.id] as typeof surface
    const at = pointer(camera, [5, 0, 4], 'mesh-first', () => settle(renderer))
    const y = kind === 'slab' ? 0.05 : 2.6
    for (const [x, z] of [
      [5, 3],
      [7, 3],
      [7, 5],
      [5, 5],
      [5, 3],
    ] as const) {
      await at(new Vector3(x, y, z))
      await settle(renderer)
      await at(new Vector3(x, y, z), true)
      await settle(renderer)
      expect(useInteractionScope.getState().scope.kind).not.toBe('moving')
      expect(live().polygon).toEqual(surface.polygon)
    }
    expect(live().holes).toHaveLength(1)
    const xs = live().holes[0]!.map(([x]) => x)
    expect([Math.min(...xs), Math.max(...xs)]).toEqual([5, 7])
    // Drawn, the surface is still in hand for the next edit.
    expect(useViewer.getState().selection.selectedIds).toEqual([surface.id])
    await renderer.unmount()
  })
}

/** A preset as its card takes it up: a stored draft that waits on the storey, in hand. */
async function takeUp(draft: AnyNode) {
  seed([], draft.type)
  useEditor.setState({ mode: 'select', tool: null } as never)
  const renderer = await mount(<Scene />)
  await settle(renderer)
  await act(async () => {
    useScene.temporal.getState().pause()
    useScene.getState().createNode(draft, level.id as AnyNodeId)
    useScene.temporal.getState().resume()
    useEditor.getState().setMovingNode(useScene.getState().nodes[draft.id as AnyNodeId] as never)
  })
  await settle(renderer)
  useScene.temporal.getState().clear()
  return renderer
}
const waiting = { parentId: level.id, metadata: { isNew: true } }
const overWall: [number, number, number] = [2.05, 0, 4]
const inThePlan = (name: 'grid:move' | 'grid:click', at = overWall) =>
  inPlan(() => act(async () => emitter.emit(name, planEvent(at))))

const hung = {
  'a catalog picture': ItemNode.parse({ ...waiting, asset: pictureAsset, position: [0, 1, 0] }),
  'a procedural radiator': ProceduralItemNode.parse({
    ...waiting,
    recipe: radiatorRecipe,
    position: [0, 1, 0],
  }),
}
for (const [name, draft] of Object.entries(hung)) {
  test(`${name} preset put on a wall in plan hangs with its middle at eye level`, async () => {
    const renderer = await takeUp(draft as AnyNode)
    await inThePlan('grid:move')
    await settle(renderer)
    expect(usePlacementPreview.getState()).toMatchObject({ valid: true, reason: null })
    await inThePlan('grid:click')
    await settle(renderer)
    const [placed] = useScene.document.byKind(draft.type)
    const height = nodeRegistry.forNode(draft as AnyNode)!.capabilities.floorPlaced!.footprint!(
      draft as AnyNode,
      { nodes: {} },
    ).dimensions[1]
    expect(placed).toMatchObject({ parentId: wall.id })
    expect((placed as typeof draft).position[1]).toBeCloseTo(1.5 - height / 2, 2)
    await renderer.unmount()
  })

  test(`${name} that hangs already keeps its height when the plan moves it`, async () => {
    const placed = { ...draft, parentId: wall.id, wallId: wall.id, side: 'front', metadata: {} }
    seed([{ ...placed, position: [1.5, 1, 0.05] } as AnyNode], draft.type)
    useEditor.setState({ mode: 'select', tool: null } as never)
    const renderer = await mount(<Scene />)
    await settle(renderer)
    const stored = () => useScene.getState().nodes[draft.id as AnyNodeId] as typeof draft
    await act(async () => useEditor.getState().setMovingNode(stored() as never))
    await settle(renderer)
    await inThePlan('grid:move', [2.05, 0, 4.5])
    await settle(renderer)
    expect(usePlacementPreview.getState().valid).toBe(true)
    await inThePlan('grid:click', [2.05, 0, 4.5])
    await settle(renderer)
    expect(stored().parentId).toBe(wall.id)
    expect(stored().position[0]).toBeCloseTo(3.5, 1)
    expect(stored().position[1]).toBeCloseTo(1, 6)
    await renderer.unmount()
  })
}

for (const kind of ['door', 'window'] as const)
  for (const view of ['3d', '2d'] as const)
    test(`a ${kind} preset put on a wall (${view}) leaves the storey for the wall, through undo and redo`, async () => {
      const draft = nodeRegistry.get(kind)!.schema.parse(waiting) as AnyNode
      const renderer = await takeUp(draft)
      const children = (id: string) =>
        (useScene.getState().nodes[id as AnyNodeId] as AnyNode & { children: string[] }).children
      if (view === '3d') {
        const send = pointer([6, 1.4, 4], [2, 1.2, 4])
        const at = new Vector3(2.1, 1.2, 4)
        await send(at)
        await settle(renderer)
        await send(at, true)
      } else {
        await inThePlan('grid:move')
        await settle(renderer)
        await inThePlan('grid:click')
      }
      await settle(renderer)
      const placed = useScene.document.byKind(kind)
      expect(placed).toHaveLength(1)
      const there = () => {
        expect(placed[0]!.id).not.toBe(draft.id)
        expect(useScene.getState().nodes[placed[0]!.id]).toMatchObject({ parentId: wall.id })
        expect(children(wall.id)).toEqual([placed[0]!.id])
        expect(children(level.id)).toEqual([wall.id])
        expect(useScene.getState().nodes[draft.id as AnyNodeId]).toBeUndefined()
      }
      there()
      // The plan gives no height: a window gets a sill, as one from the plain tool does.
      if (view === '2d') {
        const { position, height } = placed[0] as typeof draft & {
          position: number[]
          height: number
        }
        expect(position[1]! - height / 2).toBeCloseTo(kind === 'window' ? 0.5 : 0, 6)
      }
      await act(async () => useScene.temporal.getState().undo())
      expect(useScene.document.byKind(kind)).toHaveLength(0)
      expect(children(wall.id)).toEqual([])
      expect(children(level.id)).toEqual([wall.id])
      await act(async () => useScene.temporal.getState().redo())
      there()
      await renderer.unmount()
    })
