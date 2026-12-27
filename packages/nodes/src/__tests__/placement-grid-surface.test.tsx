import { expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  emitter,
  evaluateSurface,
  FenceNode,
  hiddenWallPointerEventsHeld,
  ItemNode,
  LevelNode,
  nodeRegistry,
  type PlacedDefinition,
  RoofNode,
  RoofSegmentNode,
  roofSurfaceFeatureAt,
  SceneDocument,
  SiteNode,
  SkylightNode,
  SlabNode,
  sceneRegistry,
  useScene,
  WallNode,
  worldPoses,
} from '@pascal-app/core'
import { composeFrames } from '@pascal-app/core/procedural-items'
import {
  clearPlacementSurface,
  getPlacementSurface,
  PlacementFamilyTool,
  placeNode,
  useEditor,
  useInteractionScope,
  usePlacementPreview,
} from '@pascal-app/editor'
import { NodeRenderer, useViewer } from '@pascal-app/viewer'
import { CompilerStandIn, RenderCompiler } from '@pascal-app/viewer/engine'
import { events, type RootStore, useThree } from '@react-three/fiber'
import { act } from '@react-three/test-renderer'
import { Group, type Object3D, Vector3 } from 'three'
import { EDITOR_GRID_INPUT_NAME, Grid } from '../../../editor/src/components/editor/grid'
import { SurfacePlacementFamilyTool } from '../../../editor/src/components/tools/families/placement-family-tool'
import { useGridEvents } from '../../../editor/src/hooks/use-grid-events'
import { usesOrientedPlacementPlane } from '../../../editor/src/lib/active-placement-surface'
import {
  isFreeRotatable,
  ownsRotationKey,
  resolveRotationKey,
} from '../../../editor/src/lib/node-rotation'
import { syncPlacementGridSurface } from '../../../editor/src/lib/placement-grid-surface'
import {
  installMountedScene,
  LevelScene,
  mountCompiled as mount,
  RegisteredSystems,
  SceneSystems,
  settle,
} from './harness'

const site = SiteNode.parse({})
const building = BuildingNode.parse({ parentId: site.id })
const level = LevelNode.parse({ parentId: building.id })
const wall = WallNode.parse({
  parentId: level.id,
  start: [2, 1],
  end: [2, 7],
  height: 2.8,
  thickness: 0.2,
})
const slab = SlabNode.parse({
  parentId: level.id,
  elevation: 0,
  polygon: [
    [0, 0],
    [8, 0],
    [8, 8],
    [0, 8],
  ],
})

const floorCabinetAsset = {
  id: 'floor-cabinet',
  name: 'Floor Cabinet',
  category: 'furniture',
  thumbnail: '',
  src: '/cabinet.glb',
  dimensions: [1.2, 0.8, 0.5] as [number, number, number],
}

const wallCabinetAsset = {
  id: 'wall-cabinet',
  name: 'Wall Cabinet',
  category: 'furniture',
  thumbnail: '',
  src: '/wall-cabinet.glb',
  dimensions: [1.2, 0.4, 0.35] as [number, number, number],
  attachTo: 'wall-side' as const,
}

installMountedScene({
  modelSize: (url) => (url.includes('wall-cabinet') ? [1.2, 0.4, 0.35] : [1.2, 0.8, 0.5]),
})

function GridEventsMount() {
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
  const moving = useInteractionScope((s) => s.scope.kind === 'moving')
  return (
    <>
      {levelEvents ? (
        <NodeRenderer nodeId={level.id} />
      ) : (
        <LevelScene building={building} level={level} />
      )}
      <GridEventsMount />
      {(armed || moving) && <PlacementFamilyTool />}
      <SceneSystems />
      <RegisteredSystems />
    </>
  )
}

function seed(entries: AnyNode[], tool: string | null, extraHosts: AnyNode[] = [wall, slab]) {
  clearPlacementSurface()
  Object.assign(window, { location: { search: '' } })
  const nodes = Object.fromEntries(
    [site, building, level, ...extraHosts, ...entries].map((n) => [n.id, { ...n, children: [] }]),
  ) as Record<AnyNodeId, AnyNode>
  for (const n of Object.values(nodes))
    if (n.parentId) (nodes[n.parentId] as AnyNode & { children: string[] })?.children?.push(n.id)
  useScene.setState({
    nodes,
    rootNodeIds: [site.id],
    dirtyNodes: new Set([...extraHosts, ...entries].map((n) => n.id)),
    readOnly: false,
    materials: {},
    collections: {},
    installedPlugins: [],
  })
  useScene.temporal.getState().clear()
  useInteractionScope.getState().end()
  useEditor.setState({
    mode: tool ? 'build' : 'select',
    tool,
    movingNodeOrigin: '3d',
    placementDragMode: false,
    isFloorplanHovered: false,
    viewLayouts: {},
    gridSnapStep: 0.5,
  })
  useEditor.getState().setSnappingMode('item', 'grid')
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
  order: 'mesh-first' | 'canvas-first' = 'mesh-first',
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

function wallFacePoint(host: WallNode, u: number, v: number, face: 'a' | 'b' = 'a') {
  const nodes = useScene.getState().nodes
  const pose = worldPoses(nodes, { explicitParents: true }).pose(host.id)!
  const local = evaluateSurface(host, face, u, v, (id) => nodes[id])
  const worldPos = new Vector3(...pose.position)
    .addScaledVector(new Vector3(...pose.axes[0]), local.position[0])
    .addScaledVector(new Vector3(...pose.axes[1]), local.position[1])
    .addScaledVector(new Vector3(...pose.axes[2]), local.position[2])
  const worldNormal = new Vector3(0, 0, 0)
    .addScaledVector(new Vector3(...pose.axes[0]), local.axes[1][0])
    .addScaledVector(new Vector3(...pose.axes[1]), local.axes[1][1])
    .addScaledVector(new Vector3(...pose.axes[2]), local.axes[1][2])
    .normalize()
  return { point: worldPos, normal: worldNormal }
}

for (const kind of ['door', 'window'] as const)
  for (const moving of [false, true])
    test(`${kind} (${moving ? 'move' : 'place'}) orients the placement grid vertically on the wall plane and horizontally off-wall`, async () => {
      const def = nodeRegistry.get(kind)!
      const existing = def.schema.parse({
        ...def.defaults(),
        parentId: wall.id,
        wallId: wall.id,
        position: [1.5, kind === 'door' ? 1.05 : 1.5, 0],
      }) as AnyNode
      seed(moving ? [existing] : [], moving ? null : kind)
      if (moving) useEditor.getState().setMovingNode(existing)
      const renderer = await mount(<Scene />)
      await settle(renderer)
      const { point: onWall, normal: wallNormal } = wallFacePoint(wall, 3.1, 1.4, 'a')
      const send = pointer(
        onWall
          .clone()
          .addScaledVector(wallNormal, 4)
          .add(new Vector3(0, 1, 0))
          .toArray(),
        onWall.toArray(),
      )
      await send(onWall)
      await settle(renderer)
      const wallSurface = getPlacementSurface()
      expect(wallSurface).not.toBeNull()
      expect(usesOrientedPlacementPlane(wallSurface!.normal)).toBe(true)
      expect(Math.abs(wallSurface!.normal.y)).toBeLessThan(1e-4)
      expect(Math.abs(wallSurface!.normal.dot(wallNormal))).toBeCloseTo(1, 4)
      expect(wallSurface!.anchor).toBeDefined()

      // Moving off the wall onto open ground (outside any slab) returns the grid to horizontal
      // and lands the cursor on the floor plane rather than projecting onto the old wall plane.
      const offWall = new Vector3(-2, 0, 4)
      const sendFloor = pointer([-2, 6, 8], [-2, 0, 4])
      await sendFloor(offWall)
      await settle(renderer)
      const floorSurface = getPlacementSurface()
      expect(floorSurface).not.toBeNull()
      expect(usesOrientedPlacementPlane(floorSurface!.normal)).toBe(false)
      expect(floorSurface!.normal.y).toBeCloseTo(1, 4)
      expect(usePlacementPreview.getState().valid).toBe(false)
      expect(usePlacementPreview.getState().reasonAt?.[0]).toBeCloseTo(-2, 1)
      expect(usePlacementPreview.getState().reasonAt?.[1]).toBeCloseTo(0, 1)
      await renderer.unmount()
      expect(getPlacementSurface()).toBeNull()
    })

test('fence-gate on a fence orients the placement grid vertically on the fence plane', async () => {
  const fence = FenceNode.parse({ parentId: level.id, start: [1, 1], end: [6, 4] })
  seed([], 'fence-gate', [fence, slab])
  const renderer = await mount(<Scene />)
  await settle(renderer)
  await act(async () =>
    emitter.emit('node:move', {
      node: fence,
      position: [3.5, 0.8, 2.5],
      nativeEvent: { altKey: false },
      stopPropagation() {},
    } as never),
  )
  await settle(renderer)
  const surface = getPlacementSurface()
  expect(surface).not.toBeNull()
  expect(usesOrientedPlacementPlane(surface!.normal)).toBe(true)
  expect(Math.abs(surface!.normal.y)).toBeLessThan(1e-4)
  await renderer.unmount()
})

for (const mode of ['place', 'move-from-floor', 'move-from-wall'] as const)
  for (const order of ['mesh-first', 'canvas-first'] as const)
    test(`floor catalog item (${mode}, ${order}) swept along a wall snaps back-against-wall on the floor with horizontal grid and zero floor/wall alternation`, async () => {
      const existingOnFloor = ItemNode.parse({
        parentId: level.id,
        position: [5, 0, 4],
        asset: floorCabinetAsset,
      })
      const existingOnWall = ItemNode.parse({
        parentId: level.id,
        position: [2 - 0.1 - 0.25, 0, 3],
        rotation: [0, -Math.PI / 2, 0],
        asset: floorCabinetAsset,
      })
      const movingNode =
        mode === 'move-from-floor'
          ? existingOnFloor
          : mode === 'move-from-wall'
            ? existingOnWall
            : null
      seed(movingNode ? [movingNode] : [], mode === 'place' ? 'item' : null)
      if (mode === 'place') useEditor.setState({ selectedItem: floorCabinetAsset as never })
      if (movingNode) useEditor.getState().setMovingNode(movingNode)

      const renderer = await mount(<Scene levelEvents />)
      await settle(renderer)

      const { point: midWall, normal: wallNormal } = wallFacePoint(wall, 3, 1.5, 'a')
      const send = pointer(
        midWall
          .clone()
          .addScaledVector(wallNormal, 5)
          .add(new Vector3(0, 1.8, 0))
          .toArray(),
        midWall.toArray(),
        order,
      )

      let storeWrites = 0
      const stopWrites = useScene.subscribe(() => storeWrites++)
      let transientPublishes = 0
      const stopTransient = useScene.document.transient.subscribe(() => transientPublishes++)
      const proposals: Array<{
        hasBinding: boolean
        wallId: string | undefined
        x: number
        y: number
        z: number
      }> = []
      const stopPreview = usePlacementPreview.subscribe((state, previous) => {
        if (state.node === previous.node) return
        const draft = state.node as ItemNode | null
        if (!draft) return
        proposals.push({
          hasBinding: Boolean(draft.surfaceBinding),
          wallId: draft.wallId,
          x: draft.position[0],
          y: draft.position[1],
          z: draft.position[2],
        })
      })

      try {
        // Sweep across 8 points along the wall, alternating mid-wall (1.5m) and cabinet height (0.6m)
        // so the ray crosses the moved cabinet's own body in front of the wall.
        const faceOrigin = wallFacePoint(wall, 0, 0, 'a').point
        for (let i = 0; i < 8; i++) {
          const { point } = wallFacePoint(wall, 1.5 + i * 0.45, i % 2 === 0 ? 1.5 : 0.6, 'a')
          const beforeCount = proposals.length
          const beforeTransient = transientPublishes
          await send(point)
          await settle(renderer)
          // At most one proposal per pointer move.
          expect(proposals.length - beforeCount).toBeLessThanOrEqual(1)
          expect(transientPublishes - beforeTransient).toBeLessThanOrEqual(1)
          const draft = usePlacementPreview.getState().node as ItemNode
          expect(draft).toBeDefined()
          expect(draft.parentId).toBe(level.id)
          // Wall contact is placement-time only: NEVER stores a surfaceBinding or wallId.
          expect(draft.surfaceBinding).toBeUndefined()
          expect(draft.wallId).toBeUndefined()
          // Stands on the floor — NEVER jumps up onto the wall at y = 1.5m.
          expect(draft.position[1]).toBeCloseTo(0, 5)
          // Back sits flush against the wall face (center offset = depth / 2 along outward normal).
          const itemCenter = new Vector3(...draft.position)
          const outDist = itemCenter.clone().sub(faceOrigin).dot(wallNormal)
          expect(outDist).toBeCloseTo(floorCabinetAsset.dimensions[2] / 2, 5)
          // Faces outward along wallNormal.
          expect(draft.rotation[1]).toBeCloseTo(Math.atan2(wallNormal.x, wallNormal.z), 4)
          // Wall contact keeps the construction grid on the floor.
          const surface = getPlacementSurface()
          expect(surface).not.toBeNull()
          expect(usesOrientedPlacementPlane(surface!.normal)).toBe(false)
          expect(surface!.normal.y).toBeCloseTo(1, 4)
          expect(surface!.point.y).toBeCloseTo(0, 4)
        }

        // Zero floor/wall alternation across the entire sweep.
        expect(proposals.length).toBeGreaterThanOrEqual(8)
        for (const p of proposals) {
          expect(p.hasBinding).toBe(false)
          expect(p.wallId).toBeUndefined()
          expect(p.y).toBeCloseTo(0, 5)
          const outDist = new Vector3(p.x, p.y, p.z).sub(faceOrigin).dot(wallNormal)
          expect(outDist).toBeCloseTo(floorCabinetAsset.dimensions[2] / 2, 5)
        }
        // Zero authored store writes during the preview sweep.
        expect(storeWrites).toBe(0)

        // Leaving the wall onto the floor switches back to horizontal grid and floor placement without residual offset lift.
        const onFloor = new Vector3(5, 0, 4)
        const sendFloor = pointer([5, 6, 8], [5, 0, 4], order)
        await sendFloor(onFloor)
        await settle(renderer)
        const floorDraft = usePlacementPreview.getState().node as ItemNode
        expect(floorDraft.surfaceBinding?.target).not.toBe(wall.id)
        expect(floorDraft.position[1]).toBeCloseTo(0, 5)
        const floorSurface = getPlacementSurface()
        expect(floorSurface).not.toBeNull()
        expect(usesOrientedPlacementPlane(floorSurface!.normal)).toBe(false)
        expect(floorSurface!.normal.y).toBeCloseTo(1, 4)
      } finally {
        stopPreview()
        stopTransient()
        stopWrites()
        await renderer.unmount()
      }
    })

test('wall-attach catalog item still mounts up on the wall plane at cursor height with vertical grid', async () => {
  seed([], 'item')
  useEditor.setState({ selectedItem: wallCabinetAsset as never })
  const renderer = await mount(<Scene levelEvents />)
  await settle(renderer)
  const { point, normal: wallNormal } = wallFacePoint(wall, 3.0, 1.5, 'a')
  const send = pointer(
    point
      .clone()
      .addScaledVector(wallNormal, 4)
      .add(new Vector3(0, 0.5, 0))
      .toArray(),
    point.toArray(),
  )
  await send(point)
  await settle(renderer)
  const draft = usePlacementPreview.getState().node as ItemNode
  expect(draft.parentId).toBe(wall.id)
  expect(draft.surfaceBinding?.target).toBe(wall.id)
  expect(draft.surfaceBinding?.v).toBeCloseTo(1.5, 4)
  const surface = getPlacementSurface()
  expect(surface).not.toBeNull()
  expect(usesOrientedPlacementPlane(surface!.normal)).toBe(true)
  expect(Math.abs(surface!.normal.dot(wallNormal))).toBeCloseTo(1, 4)
  await renderer.unmount()
})

test('2D: moving a floor item along a wall through SurfacePlacementFamilyTool retains wall-contact snap and releases when leaving the wall', async () => {
  const xWall = WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [6, 0],
    height: 2.8,
    thickness: 0.2,
  })
  const wideSlab = SlabNode.parse({
    parentId: level.id,
    elevation: 0,
    polygon: [
      [-1, -2],
      [8, -2],
      [8, 8],
      [-1, 8],
    ],
  })
  const cabinet = ItemNode.parse({
    parentId: level.id,
    position: [2, 0, 0.35],
    rotation: [0, 0, 0],
    asset: floorCabinetAsset,
  })
  seed([cabinet], null, [xWall, wideSlab])
  useEditor.getState().setMovingNode(cabinet)

  const renderer = await mount(<Scene />)
  await settle(renderer)
  const PlanElement = class {
    closest(selector: string) {
      return selector === 'svg' ? this : null
    }
  }
  const savedElement = Object.getOwnPropertyDescriptor(globalThis, 'Element')
  Object.defineProperty(globalThis, 'Element', { configurable: true, value: PlanElement })
  const svg = new PlanElement()
  try {
    // 1. Plan grid:move explicitly naming the wall keeps wall-contact snap and 25cm back clearance.
    await act(async () => {
      emitter.emit('grid:move', {
        position: [3, 0, 0.1],
        localPosition: [3, 0, 0.1],
        surfaceHit: { kind: 'wall', hostId: xWall.id, face: 'a', levelId: level.id },
        nativeEvent: { target: svg, altKey: false },
      } as never)
      await Promise.resolve()
    })
    await settle(renderer)
    const alongExplicit = usePlacementPreview.getState().node as ItemNode
    expect(usePlacementPreview.getState().valid).toBe(true)
    expect(alongExplicit.parentId).toBe(level.id)
    expect(alongExplicit.surfaceBinding).toBeUndefined()
    expect(alongExplicit.wallId).toBeUndefined()
    expect(alongExplicit.position[0]).toBeCloseTo(3, 4)
    expect(alongExplicit.position[1]).toBeCloseTo(0, 5)
    expect(alongExplicit.position[2]).toBeCloseTo(0.35, 4)
    const explicitSurface = getPlacementSurface()
    expect(explicitSurface).not.toBeNull()
    expect(usesOrientedPlacementPlane(explicitSurface!.normal)).toBe(false)
    expect(explicitSurface!.normal.y).toBeCloseTo(1, 4)

    // 2. Plan move along the wall without surfaceHit (as 2D SVG drag emits) also keeps wall contact.
    await act(async () => {
      emitter.emit('grid:move', {
        position: [4, 0, 0.35],
        localPosition: [4, 0, 0.35],
        nativeEvent: { target: svg, altKey: false },
      } as never)
      await Promise.resolve()
    })
    await settle(renderer)
    const alongBand = usePlacementPreview.getState().node as ItemNode
    expect(usePlacementPreview.getState().valid).toBe(true)
    expect(alongBand.surfaceBinding).toBeUndefined()
    expect(alongBand.position[0]).toBeCloseTo(4, 4)
    expect(alongBand.position[2]).toBeCloseTo(0.35, 4)
    expect(usesOrientedPlacementPlane(getPlacementSurface()!.normal)).toBe(false)

    // 3. Moving away from the wall releases wall contact onto the floor/slab with horizontal grid.
    await act(async () => {
      emitter.emit('grid:move', {
        position: [4, 0, 2.5],
        localPosition: [4, 0, 2.5],
        nativeEvent: { target: svg, altKey: false },
      } as never)
      await Promise.resolve()
    })
    await settle(renderer)
    const offWall = usePlacementPreview.getState().node as ItemNode
    expect(usePlacementPreview.getState().valid).toBe(true)
    expect(offWall.position[0]).toBeCloseTo(4, 4)
    expect(offWall.position[1]).toBeCloseTo(0, 5)
    expect(offWall.position[2]).toBeCloseTo(2.5, 4)
    expect(usesOrientedPlacementPlane(getPlacementSurface()!.normal)).toBe(false)
    expect(getPlacementSurface()!.normal.y).toBeCloseTo(1, 4)
  } finally {
    if (savedElement) Object.defineProperty(globalThis, 'Element', savedElement)
    else Reflect.deleteProperty(globalThis, 'Element')
    await renderer.unmount()
  }
})

test('deleting the wall leaves a wall-snapped floor cabinet pose unchanged on an elevated slab', () => {
  const elevatedSlab = SlabNode.parse({
    parentId: level.id,
    elevation: 0.2,
    polygon: [
      [-1, -1],
      [8, -1],
      [8, 8],
      [-1, 8],
    ],
  })
  const xWall = WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [6, 0],
    height: 2.8,
    thickness: 0.2,
  })
  const draft = ItemNode.parse({
    parentId: level.id,
    position: [0, 0, 0],
    asset: floorCabinetAsset,
  })
  const initialNodes = {
    [site.id]: site,
    [building.id]: building,
    [level.id]: level,
    [elevatedSlab.id]: elevatedSlab,
    [xWall.id]: xWall,
  }
  const proposal = placeNode(
    draft,
    nodeRegistry.get('item')!.placement! as PlacedDefinition,
    {
      host: xWall,
      feature: 'a',
      point: [2, 1.2, 0.1],
      parentId: level.id,
      view: '3d',
      gridStep: 0.5,
    },
    initialNodes,
  )
  expect(proposal.valid).toBe(true)
  const placed = proposal.node as ItemNode
  expect(placed.parentId).toBe(level.id)
  expect(placed.surfaceBinding).toBeUndefined()
  expect(placed.wallId).toBeUndefined()
  expect(placed.position[1]).toBeCloseTo(0, 5)

  const doc = new SceneDocument()
  doc.transact({ kind: 'test-create' }, (tx) => {
    tx.createNode(site, null)
    tx.createNode(building, site.id)
    tx.createNode(level, building.id)
    tx.createNode(elevatedSlab, level.id)
    tx.createNode(xWall, level.id)
    tx.createNode(placed, level.id)
  })

  const beforePose = worldPoses(doc.snapshot().nodes, { builtinOnly: true }).pose(placed.id)!
  expect((doc.get(placed.id) as ItemNode).position[1]).toBeCloseTo(0, 5)
  expect(beforePose.position[1]).toBeCloseTo(0.2, 5)

  doc.transact({ kind: 'test-delete-wall' }, (tx) => {
    tx.deleteNode(xWall.id)
  })

  const afterNode = doc.get(placed.id) as ItemNode
  const afterPose = worldPoses(doc.snapshot().nodes, { builtinOnly: true }).pose(placed.id)!
  expect(afterNode.surfaceBinding).toBeUndefined()
  expect(afterNode.wallId).toBeUndefined()
  expect(afterNode.position).toEqual(placed.position)
  expect(afterPose.position[0]).toBeCloseTo(beforePose.position[0], 5)
  expect(afterPose.position[1]).toBeCloseTo(0.2, 5)
  expect(afterPose.position[2]).toBeCloseTo(beforePose.position[2], 5)
})

test('R and T on a wall-snapped floor cabinet rotate 45° in place instead of flipping through the wall', async () => {
  const xWall = WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [6, 0],
    height: 2.8,
    thickness: 0.2,
  })
  const baseCabinet = ItemNode.parse({
    parentId: level.id,
    position: [0, 0, 0],
    asset: floorCabinetAsset,
  })
  const nodes = {
    [site.id]: site,
    [building.id]: building,
    [level.id]: level,
    [xWall.id]: xWall,
    [slab.id]: slab,
  }
  const snapped = placeNode(
    baseCabinet,
    nodeRegistry.get('item')!.placement! as PlacedDefinition,
    {
      host: xWall,
      feature: 'a',
      point: [2, 1.0, 0.1],
      parentId: level.id,
      view: '3d',
      gridStep: 0.5,
    },
    nodes,
  ).node as ItemNode

  // 1. Committed/selected floor cabinet stays freely rotatable (R/T turn 45° in place, no wall flip).
  seed([snapped], null, [xWall, slab])
  const allNodes = useScene.getState().nodes
  expect(snapped.surfaceBinding).toBeUndefined()
  expect(snapped.wallId).toBeUndefined()
  expect(isFreeRotatable(snapped)).toBe(true)
  expect(ownsRotationKey(snapped)).toBe(false)
  const rCmd = resolveRotationKey(snapped, 'r', allNodes)
  expect(rCmd?.kind).toBe('rotate')
  if (rCmd?.kind === 'rotate') {
    const rot = (rCmd.patch as Partial<ItemNode>).rotation!
    expect(rot[1]).toBeCloseTo(snapped.rotation[1] + Math.PI / 4, 5)
    expect((rCmd.patch as Partial<ItemNode>).position).toBeUndefined()
  }
  const tCmd = resolveRotationKey(snapped, 't', allNodes)
  expect(tCmd?.kind).toBe('rotate')
  if (tCmd?.kind === 'rotate') {
    const rot = (tCmd.patch as Partial<ItemNode>).rotation!
    expect(rot[1]).toBeCloseTo(snapped.rotation[1] - Math.PI / 4, 5)
  }

  // 2. During placement while hovering a wall face, pressing R turns 45° in place instead of flipping through the wall.
  seed([], 'item', [wall, slab])
  useEditor.setState({ selectedItem: floorCabinetAsset as never })
  const renderer = await mount(<Scene levelEvents />)
  try {
    await settle(renderer)
    const { point: onWall, normal: wallNormal } = wallFacePoint(wall, 3.0, 1.4, 'a')
    const send = pointer(
      onWall
        .clone()
        .addScaledVector(wallNormal, 4)
        .add(new Vector3(0, 1, 0))
        .toArray(),
      onWall.toArray(),
    )
    await send(onWall)
    await settle(renderer)
    const beforeR = usePlacementPreview.getState().node as ItemNode
    const initialPos = [...beforeR.position]
    const initialYaw = beforeR.rotation[1]

    await act(async () => {
      window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'r' }))
      await Promise.resolve()
    })
    await settle(renderer)
    const afterR = usePlacementPreview.getState().node as ItemNode
    expect(afterR.position[0]).toBeCloseTo(initialPos[0]!, 5)
    expect(afterR.position[1]).toBeCloseTo(initialPos[1]!, 5)
    expect(afterR.position[2]).toBeCloseTo(initialPos[2]!, 5)
    expect(afterR.rotation[1]).toBeCloseTo(initialYaw + Math.PI / 4, 5)
  } finally {
    await renderer.unmount()
  }
})

test('yawed hip roof grid lines coincide with quantized skylight placement points, and a 10° gable slope gets a coplanar grid', async () => {
  Object.assign(window, { location: { search: '' } })
  clearPlacementSurface()
  useInteractionScope.getState().end()
  useEditor.getState().setMovingNode(null)
  function RoofGridScene({
    hostBuilding,
    hostLevel,
  }: {
    hostBuilding: BuildingNode
    hostLevel: LevelNode
  }) {
    return (
      <>
        <LevelScene building={hostBuilding} level={hostLevel} />
        <GridEventsMount />
        <Grid />
        <SceneSystems />
        <RegisteredSystems />
      </>
    )
  }

  // 1. Hip roof in a building yawed 0.4 rad: snapped skylight point lies on 0.5m grid lines in grid-local XY.
  const yawedBuilding = BuildingNode.parse({
    parentId: site.id,
    rotation: [0, 0.4, 0],
  })
  const yawedLevel = LevelNode.parse({ parentId: yawedBuilding.id })
  const hipRoof = RoofNode.parse({ parentId: yawedLevel.id })
  const hipSegment = RoofSegmentNode.parse({
    parentId: hipRoof.id,
    roofType: 'hip',
    width: 8,
    depth: 6,
    pitch: 30,
    wallHeight: 3,
  })
  const skylightDef = nodeRegistry.get('skylight')!
  const draftSkylight = SkylightNode.parse({
    ...skylightDef.defaults(),
    parentId: hipSegment.id,
  })
  const hipNodes: Record<AnyNodeId, AnyNode> = {
    [site.id]: { ...site, children: [yawedBuilding.id] },
    [yawedBuilding.id]: { ...yawedBuilding, children: [yawedLevel.id] },
    [yawedLevel.id]: { ...yawedLevel, children: [hipRoof.id] },
    [hipRoof.id]: { ...hipRoof, children: [hipSegment.id] },
    [hipSegment.id]: { ...hipSegment, children: [] },
  }
  useScene.setState({
    nodes: hipNodes,
    rootNodeIds: [site.id],
    dirtyNodes: new Set(),
    readOnly: false,
    materials: {},
    collections: {},
    installedPlugins: [],
  })
  useEditor.setState({
    mode: 'build',
    tool: 'skylight',
    gridSnapStep: 0.5,
  })
  useEditor.getState().setSnappingMode('item', 'grid')
  useViewer.setState({
    selection: {
      buildingId: yawedBuilding.id,
      levelId: yawedLevel.id,
      zoneId: null,
      selectedIds: [],
    },
  })

  const hipRenderer = await mount(
    <RoofGridScene hostBuilding={yawedBuilding} hostLevel={yawedLevel} />,
  )
  try {
    await settle(hipRenderer)
    const poses = worldPoses(hipNodes, { explicitParents: true })
    const segmentPose = poses.pose(hipSegment.id)!
    const slopeSamples: Array<[string, [number, number, number]]> = [
      ['slope:left', [-2.6, 3.2, 0.3]],
      ['slope:right', [2.6, 3.2, -0.4]],
      ['slope:front', [0.7, 3.2, 2.1]],
      ['slope:back', [-0.9, 3.2, -2.1]],
    ]
    for (const [feature, samplePoint] of slopeSamples) {
      const proposal = placeNode(
        draftSkylight,
        skylightDef.placement! as PlacedDefinition,
        {
          host: hipSegment,
          feature,
          point: samplePoint,
          parentId: yawedLevel.id,
          view: '3d',
          gridStep: 0.5,
        },
        hipNodes,
      )
      expect(proposal.valid).toBe(true)
      const placed = proposal.node as SkylightNode
      expect(placed.surfaceBinding?.feature).toBe(feature)
      syncPlacementGridSurface(placed, hipNodes, poses)
      await hipRenderer.advanceFrames(1, 0.016)
      const gridMesh = hipRenderer.scene.findAll(
        (entry) => entry.instance?.name === EDITOR_GRID_INPUT_NAME,
      )[0]?.instance as Object3D
      expect(gridMesh).toBeDefined()

      const binding = placed.surfaceBinding!
      const localSurface = evaluateSurface(hipSegment, binding.feature, binding.u, binding.v)
      const worldPoint = new Vector3(...composeFrames(segmentPose, localSurface).position)
      const localOnGrid = worldPoint
        .clone()
        .sub(gridMesh.position)
        .applyQuaternion(gridMesh.quaternion.clone().invert())

      // Coplanar with the roof grid plane.
      expect(localOnGrid.z).toBeCloseTo(0, 4)
      // Lies directly on the 0.5m lattice intersections in both grid axes.
      expect(Math.abs(localOnGrid.x / 0.5 - Math.round(localOnGrid.x / 0.5))).toBeLessThan(1e-4)
      expect(Math.abs(localOnGrid.y / 0.5 - Math.round(localOnGrid.y / 0.5))).toBeLessThan(1e-4)
    }
  } finally {
    clearPlacementSurface()
    await hipRenderer.unmount()
  }

  // 2. 10° gable slope gets a coplanar oriented grid (not flattened to horizontal).
  const shallowRoof = RoofNode.parse({ parentId: level.id })
  const shallowSegment = RoofSegmentNode.parse({
    parentId: shallowRoof.id,
    roofType: 'gable',
    width: 8,
    depth: 6,
    pitch: 10,
    wallHeight: 3,
  })
  const shallowNodes: Record<AnyNodeId, AnyNode> = {
    [site.id]: { ...site, children: [building.id] },
    [building.id]: { ...building, children: [level.id] },
    [level.id]: { ...level, children: [shallowRoof.id] },
    [shallowRoof.id]: { ...shallowRoof, children: [shallowSegment.id] },
    [shallowSegment.id]: { ...shallowSegment, children: [] },
  }
  useScene.setState({
    nodes: shallowNodes,
    rootNodeIds: [site.id],
    dirtyNodes: new Set(),
    readOnly: false,
    materials: {},
    collections: {},
    installedPlugins: [],
  })
  useViewer.setState({
    selection: { buildingId: building.id, levelId: level.id, zoneId: null, selectedIds: [] },
  })
  const shallowProposal = placeNode(
    draftSkylight,
    skylightDef.placement! as PlacedDefinition,
    {
      host: shallowSegment,
      feature: 'slope:front',
      point: [1, 3.2, 1.5],
      parentId: level.id,
      view: '3d',
      gridStep: 0.5,
    },
    shallowNodes,
  )
  expect(shallowProposal.valid).toBe(true)
  const shallowRenderer = await mount(<RoofGridScene hostBuilding={building} hostLevel={level} />)
  try {
    await settle(shallowRenderer)
    const poses = worldPoses(shallowNodes, { explicitParents: true })
    syncPlacementGridSurface(shallowProposal.node, shallowNodes, poses)
    const published = getPlacementSurface()!
    expect(usesOrientedPlacementPlane(published.normal)).toBe(true)
    await shallowRenderer.advanceFrames(1, 0.016)
    const gridMesh = shallowRenderer.scene.findAll(
      (entry) => entry.instance?.name === EDITOR_GRID_INPUT_NAME,
    )[0]?.instance as Object3D
    const gridNormal = new Vector3(0, 0, 1).applyQuaternion(gridMesh.quaternion).normalize()
    const slopeNormal = new Vector3(
      ...evaluateSurface(shallowSegment, 'slope:front', 0, 0).axes[1],
    ).normalize()
    expect(Math.abs(gridNormal.dot(slopeNormal))).toBeCloseTo(1, 4)
    expect(Math.abs(gridNormal.z)).toBeGreaterThan(0.17)
  } finally {
    clearPlacementSurface()
    await shallowRenderer.unmount()
  }
})

test('initialization failure in SurfacePlacementFamilyTool never leaves picking suppressed or childadded listeners leaked', async () => {
  const existing = ItemNode.parse({
    parentId: level.id,
    position: [3, 0, 3],
    asset: floorCabinetAsset,
  })
  seed([existing], null)
  const root = new Group()
  const originalRaycast = root.raycast
  sceneRegistry.nodes.set(existing.id, root)
  useEditor.getState().setMovingNode(existing)

  const itemDef = nodeRegistry.get('item')!
  const originalDragBounds = itemDef.capabilities.dragBounds
  itemDef.capabilities.dragBounds = () => {
    throw new Error('simulated-dragBounds-failure')
  }
  const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
  const reportSpy = spyOn(globalThis, 'reportError').mockImplementation(() => {})
  let renderer: Awaited<ReturnType<typeof mount>> | null = null
  try {
    try {
      renderer = await mount(<SurfacePlacementFamilyTool />)
      await settle(renderer)
    } catch {
      // Expected initialization failure from throwing dragBounds capability.
    }
    expect(root.raycast).toBe(originalRaycast)
    const child = new Group()
    const childOriginalRaycast = child.raycast
    root.add(child)
    expect(child.raycast).toBe(childOriginalRaycast)
    expect(hiddenWallPointerEventsHeld()).toBe(false)

    // Also verify a failure after picking suppression and surface publication inside the guarded block releases both.
    const wallBound = ItemNode.parse({
      parentId: wall.id,
      wallId: wall.id,
      position: [2, 1.4, 0.1],
      surfaceBinding: { target: wall.id, feature: 'a', u: 2, v: 1.4, offset: 0, pose: 'normal' },
      asset: wallCabinetAsset,
    })
    seed([wallBound], null)
    const wallRoot = new Group()
    const wallOriginalRaycast = wallRoot.raycast
    sceneRegistry.nodes.set(wallBound.id, wallRoot)
    useEditor.getState().setMovingNode(wallBound)
    itemDef.capabilities.dragBounds = originalDragBounds
    const addListenerSpy = spyOn(window, 'addEventListener').mockImplementationOnce(() => {
      throw new Error('simulated-listener-failure')
    })
    try {
      const failedRenderer = await mount(<SurfacePlacementFamilyTool />)
      await settle(failedRenderer)
      expect(reportSpy).toHaveBeenCalled()
      expect(wallRoot.raycast).toBe(wallOriginalRaycast)
      const child2 = new Group()
      const child2Original = child2.raycast
      wallRoot.add(child2)
      expect(child2.raycast).toBe(child2Original)
      expect(hiddenWallPointerEventsHeld()).toBe(false)
      expect(getPlacementSurface()).toBeNull()
      await failedRenderer.unmount()
    } finally {
      addListenerSpy.mockRestore()
      sceneRegistry.nodes.delete(wallBound.id)
    }
  } finally {
    itemDef.capabilities.dragBounds = originalDragBounds
    errorSpy.mockRestore()
    reportSpy.mockRestore()
    if (renderer) await renderer.unmount()
    sceneRegistry.nodes.delete(existing.id)
  }
})

test('moving a wall-snapped floor cabinet, pressing R, and committing preserves the rotated yaw', async () => {
  clearPlacementSurface()
  Object.assign(window, { location: { search: '' } })
  const yawedBuilding = BuildingNode.parse({
    parentId: site.id,
    rotation: [0, 0.4, 0],
  })
  const yawedLevel = LevelNode.parse({ parentId: yawedBuilding.id })
  const elevatedSlab = SlabNode.parse({
    parentId: yawedLevel.id,
    elevation: 0.2,
    polygon: [
      [-1, -1],
      [8, -1],
      [8, 8],
      [-1, 8],
    ],
  })
  const xWall = WallNode.parse({
    parentId: yawedLevel.id,
    start: [0, 0],
    end: [6, 0],
    height: 2.8,
    thickness: 0.2,
  })
  const cabinet = ItemNode.parse({
    parentId: yawedLevel.id,
    position: [3, 0, 3],
    rotation: [0, 0, 0],
    asset: floorCabinetAsset,
  })
  const nodes: Record<AnyNodeId, AnyNode> = {
    [site.id]: { ...site, children: [yawedBuilding.id] },
    [yawedBuilding.id]: { ...yawedBuilding, children: [yawedLevel.id] },
    [yawedLevel.id]: { ...yawedLevel, children: [elevatedSlab.id, xWall.id, cabinet.id] },
    [elevatedSlab.id]: { ...elevatedSlab, children: [] },
    [xWall.id]: { ...xWall, children: [] },
    [cabinet.id]: { ...cabinet, children: [] },
  }
  useScene.setState({
    nodes,
    rootNodeIds: [site.id],
    dirtyNodes: new Set([elevatedSlab.id, xWall.id, cabinet.id]),
    readOnly: false,
    materials: {},
    collections: {},
    installedPlugins: [],
  })
  useScene.temporal.getState().clear()
  useInteractionScope.getState().end()
  useEditor.setState({
    mode: 'select',
    tool: null,
    movingNodeOrigin: '3d',
    placementDragMode: false,
    isFloorplanHovered: false,
    viewLayouts: {},
    gridSnapStep: 0.5,
  })
  useEditor.getState().setSnappingMode('item', 'grid')
  useEditor.getState().setSnappingMode('wall', 'off')
  useEditor.getState().setContinuation('point', 'single')
  useViewer.setState({
    textures: false,
    cameraDragging: false,
    inputDragging: false,
    showZones: false,
    showMeasurements: false,
    selection: {
      buildingId: yawedBuilding.id,
      levelId: yawedLevel.id,
      zoneId: null,
      selectedIds: [],
    },
  })
  useEditor.getState().setMovingNode(cabinet)

  function YawedMoveScene() {
    const moving = useInteractionScope((s) => s.scope.kind === 'moving')
    return (
      <>
        <LevelScene building={yawedBuilding} level={yawedLevel} />
        <GridEventsMount />
        {moving && <PlacementFamilyTool />}
        <SceneSystems />
        <RegisteredSystems />
      </>
    )
  }

  const renderer = await mount(<YawedMoveScene />)
  try {
    await settle(renderer)
    const { point: onWall, normal: wallNormal } = wallFacePoint(xWall, 3.0, 1.2, 'a')
    const levelObject = sceneRegistry.nodes.get(yawedLevel.id)! as Object3D & {
      __r3f: { root: RootStore }
    }
    const store = levelObject.__r3f.root
    const manager = events(store)
    store.setState({ events: manager })
    const state = store.getState()
    state.setSize(1000, 1000)
    const camPos = onWall
      .clone()
      .addScaledVector(wallNormal, 4)
      .add(new Vector3(0, 1, 0))
    state.camera.position.copy(camPos)
    state.camera.up.set(0, 1, 0)
    state.camera.lookAt(onWall)
    state.camera.updateMatrixWorld()
    state.raycaster.layers.enableAll()

    const send = async (point: Vector3, click = false) => {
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
      await act(async () => {
        manager.handlers![click ? 'onPointerUp' : 'onPointerMove'](native as never)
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
      })
    }

    await send(onWall)
    await settle(renderer)
    const beforeR = usePlacementPreview.getState().node as ItemNode
    expect(beforeR.surfaceBinding).toBeUndefined()
    expect(beforeR.wallId).toBeUndefined()
    expect(beforeR.rotation[1]).toBeCloseTo(0, 5)

    await act(async () => {
      window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'r' }))
      await Promise.resolve()
    })
    await settle(renderer)
    const afterR = usePlacementPreview.getState().node as ItemNode
    expect(afterR.rotation[1]).toBeCloseTo(Math.PI / 4, 5)

    await send(onWall, true)
    await settle(renderer)
    const saved = useScene.document.get(cabinet.id) as ItemNode
    expect(saved.rotation[1]).toBeCloseTo(Math.PI / 4, 5)
    expect(saved.surfaceBinding).toBeUndefined()
    expect(saved.wallId).toBeUndefined()
    expect(saved.position[1]).toBeCloseTo(0, 5)
    const worldPose = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(
      cabinet.id,
    )!
    expect(worldPose.position[1]).toBeCloseTo(0.2, 5)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect((useScene.document.get(cabinet.id) as ItemNode).rotation[1]).toBeCloseTo(0, 5)
  } finally {
    await renderer.unmount()
  }
})

test('R then T on a diagonal wall leaves the free-floor yaw unchanged after leaving the wall', async () => {
  const diagWall = WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [6, 3],
    height: 2.8,
    thickness: 0.2,
  })
  const cabinet = ItemNode.parse({
    parentId: level.id,
    position: [4, 0, 5],
    rotation: [0, 0, 0],
    asset: floorCabinetAsset,
  })
  seed([cabinet], null, [diagWall, slab])
  useEditor.getState().setMovingNode(cabinet)

  const renderer = await mount(<Scene levelEvents />)
  try {
    await settle(renderer)
    const { point: onWall, normal: wallNormal } = wallFacePoint(diagWall, 3.0, 1.2, 'a')
    const expectedWallYaw = Math.atan2(wallNormal.x, wallNormal.z)
    const sendWall = pointer(
      onWall
        .clone()
        .addScaledVector(wallNormal, 4)
        .add(new Vector3(0, 1, 0))
        .toArray(),
      onWall.toArray(),
    )
    await sendWall(onWall)
    await settle(renderer)
    expect((usePlacementPreview.getState().node as ItemNode).rotation[1]).toBeCloseTo(
      expectedWallYaw,
      5,
    )

    await act(async () => {
      window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'r' }))
      await Promise.resolve()
    })
    await settle(renderer)
    expect((usePlacementPreview.getState().node as ItemNode).rotation[1]).toBeCloseTo(
      expectedWallYaw + Math.PI / 4,
      5,
    )

    await act(async () => {
      window.dispatchEvent(Object.assign(new Event('keydown'), { key: 't' }))
      await Promise.resolve()
    })
    await settle(renderer)
    expect((usePlacementPreview.getState().node as ItemNode).rotation[1]).toBeCloseTo(
      expectedWallYaw,
      5,
    )

    // Move away onto the open floor: released floor preview returns to original yaw 0 (no −0.6435 drift).
    const onFloor = new Vector3(5, 0, 6)
    const sendFloor = pointer([5, 6, 10], [5, 0, 6])
    await sendFloor(onFloor)
    await settle(renderer)
    const onFloorPreview = usePlacementPreview.getState().node as ItemNode
    expect(onFloorPreview.rotation[1]).toBeCloseTo(0, 5)
  } finally {
    await renderer.unmount()
  }
})

test('flat roof grid aligns with translated and yawed roof chart tangents and anchor', async () => {
  Object.assign(window, { location: { search: '' } })
  clearPlacementSurface()
  useInteractionScope.getState().end()
  useEditor.getState().setMovingNode(null)

  const yawedBuilding = BuildingNode.parse({
    parentId: site.id,
    rotation: [0, 0.4, 0],
  })
  const yawedLevel = LevelNode.parse({ parentId: yawedBuilding.id })
  const flatRoof = RoofNode.parse({ parentId: yawedLevel.id })
  const flatSegment = RoofSegmentNode.parse({
    parentId: flatRoof.id,
    roofType: 'flat',
    width: 8,
    depth: 6,
    position: [0.2, 0, 0.1],
    rotation: 0.3,
    wallHeight: 3,
  })
  const skylightDef = nodeRegistry.get('skylight')!
  const draftSkylight = SkylightNode.parse({
    ...skylightDef.defaults(),
    parentId: flatSegment.id,
  })
  const flatNodes: Record<AnyNodeId, AnyNode> = {
    [site.id]: { ...site, children: [yawedBuilding.id] },
    [yawedBuilding.id]: { ...yawedBuilding, children: [yawedLevel.id] },
    [yawedLevel.id]: { ...yawedLevel, children: [flatRoof.id] },
    [flatRoof.id]: { ...flatRoof, children: [flatSegment.id] },
    [flatSegment.id]: { ...flatSegment, children: [] },
  }
  useScene.setState({
    nodes: flatNodes,
    rootNodeIds: [site.id],
    dirtyNodes: new Set(),
    readOnly: false,
    materials: {},
    collections: {},
    installedPlugins: [],
  })
  useEditor.setState({
    mode: 'build',
    tool: 'skylight',
    gridSnapStep: 0.5,
  })
  useEditor.getState().setSnappingMode('item', 'grid')
  useViewer.setState({
    selection: {
      buildingId: yawedBuilding.id,
      levelId: yawedLevel.id,
      zoneId: null,
      selectedIds: [],
    },
  })

  function FlatRoofGridScene() {
    return (
      <>
        <LevelScene building={yawedBuilding} level={yawedLevel} />
        <GridEventsMount />
        <Grid />
        <SceneSystems />
        <RegisteredSystems />
      </>
    )
  }

  const renderer = await mount(<FlatRoofGridScene />)
  try {
    await settle(renderer)
    const poses = worldPoses(flatNodes, { explicitParents: true })
    const segmentPose = poses.pose(flatSegment.id)!
    const feature = roofSurfaceFeatureAt(flatSegment, [1, 3, 1])!
    expect(feature).toBeDefined()
    const proposal = placeNode(
      draftSkylight,
      skylightDef.placement! as PlacedDefinition,
      {
        host: flatSegment,
        feature,
        point: [1, 3, 1],
        parentId: yawedLevel.id,
        view: '3d',
        gridStep: 0.5,
      },
      flatNodes,
    )
    expect(proposal.valid).toBe(true)
    const placed = proposal.node as SkylightNode
    const binding = placed.surfaceBinding!
    expect(binding.u).toBeCloseTo(1, 5)
    expect(binding.v).toBeCloseTo(1, 5)

    syncPlacementGridSurface(placed, flatNodes, poses)
    await renderer.advanceFrames(1, 0.016)
    const gridMesh = renderer.scene.findAll(
      (entry) => entry.instance?.name === EDITOR_GRID_INPUT_NAME,
    )[0]?.instance as Object3D
    expect(gridMesh).toBeDefined()

    const localSurface = evaluateSurface(flatSegment, binding.feature, binding.u, binding.v)
    const worldPoint = new Vector3(...composeFrames(segmentPose, localSurface).position)
    const localOnGrid = worldPoint
      .clone()
      .sub(gridMesh.position)
      .applyQuaternion(gridMesh.quaternion.clone().invert())

    const gridNormal = new Vector3(0, 0, 1).applyQuaternion(gridMesh.quaternion).normalize()
    expect(gridNormal.y).toBeCloseTo(1, 4)
    expect(Math.abs(localOnGrid.z)).toBeLessThanOrEqual(0.002)
    expect(Math.abs(localOnGrid.x / 0.5 - Math.round(localOnGrid.x / 0.5))).toBeLessThan(1e-4)
    expect(Math.abs(localOnGrid.y / 0.5 - Math.round(localOnGrid.y / 0.5))).toBeLessThan(1e-4)

    // Without published tangents (unbound floor), Grid falls back to the building's horizontal lattice.
    const floorCabinet = ItemNode.parse({
      parentId: yawedLevel.id,
      position: [1, 0, 1],
      asset: floorCabinetAsset,
    })
    syncPlacementGridSurface(floorCabinet, flatNodes)
    expect(getPlacementSurface()?.tangentU).toBeUndefined()
    await renderer.advanceFrames(1, 0.016)
    const floorGridNormal = new Vector3(0, 0, 1).applyQuaternion(gridMesh.quaternion).normalize()
    expect(floorGridNormal.y).toBeCloseTo(1, 4)
    expect(gridMesh.position.x).toBeCloseTo(0, 5)
    expect(gridMesh.position.z).toBeCloseTo(0, 5)
  } finally {
    clearPlacementSurface()
    await renderer.unmount()
  }
})

test('real Grid mesh orients vertically on a wall plane for door and window, and horizontally for a wall-snapped floor item', async () => {
  function GridScene() {
    const armed = useEditor((s) => s.mode === 'build' && !!s.tool)
    return (
      <>
        <LevelScene building={building} level={level} />
        <GridEventsMount />
        <Grid />
        {armed && <PlacementFamilyTool />}
        <SceneSystems />
        <RegisteredSystems />
      </>
    )
  }

  for (const kind of ['door', 'window', 'item'] as const) {
    seed([], kind)
    if (kind === 'item') useEditor.setState({ selectedItem: floorCabinetAsset as never })
    const renderer = await mount(<GridScene />)
    await settle(renderer)
    const { point: onWall, normal: wallNormal } = wallFacePoint(wall, 3.0, 1.4, 'a')
    const sendWall = pointer(
      onWall
        .clone()
        .addScaledVector(wallNormal, 4)
        .add(new Vector3(0, 1, 0))
        .toArray(),
      onWall.toArray(),
    )
    await sendWall(onWall)
    await settle(renderer)
    await renderer.advanceFrames(1, 0.016)
    const gridMesh = renderer.scene.findAll(
      (entry) => entry.instance?.name === EDITOR_GRID_INPUT_NAME,
    )[0]?.instance as Object3D | undefined
    expect(gridMesh).toBeDefined()
    const gridNormalOnWall = new Vector3(0, 0, 1).applyQuaternion(gridMesh!.quaternion).normalize()
    if (kind === 'item') expect(gridNormalOnWall.y).toBeCloseTo(1, 4)
    else {
      expect(Math.abs(gridNormalOnWall.y)).toBeLessThan(1e-4)
      expect(Math.abs(gridNormalOnWall.dot(wallNormal))).toBeCloseTo(1, 4)
    }

    // Move onto floor -> Grid mesh lays horizontal (normal → +Y).
    const onFloor = new Vector3(5, 0, 4)
    const sendFloor = pointer([5, 6, 8], [5, 0, 4])
    await sendFloor(onFloor)
    await settle(renderer)
    await renderer.advanceFrames(1, 0.016)
    const gridNormalOnFloor = new Vector3(0, 0, 1).applyQuaternion(gridMesh!.quaternion).normalize()
    expect(gridNormalOnFloor.y).toBeCloseTo(1, 4)
    await renderer.unmount()
  }
})

test('floor item wall sweep never materializes a CompilerStandIn', async () => {
  const existing = ItemNode.parse({
    parentId: level.id,
    position: [5, 0, 4],
    asset: floorCabinetAsset,
  })
  seed([existing], null)
  const standIn = new CompilerStandIn(new RenderCompiler(new Group()), existing.id, existing.type)
  const materialize = spyOn(standIn, 'materialize')
  sceneRegistry.nodes.set(existing.id, standIn)
  useEditor.getState().setMovingNode(existing)
  const renderer = await mount(<Scene levelEvents />)
  try {
    await settle(renderer)
    // Keep the stand-in registered for the moved node to confirm preview never traverses/materializes it.
    sceneRegistry.nodes.set(existing.id, standIn)
    const { point: onWall, normal: wallNormal } = wallFacePoint(wall, 3.0, 1.5, 'a')
    const send = pointer(
      onWall
        .clone()
        .addScaledVector(wallNormal, 4)
        .add(new Vector3(0, 1, 0))
        .toArray(),
      onWall.toArray(),
    )
    for (let i = 0; i < 4; i++) {
      await send(wallFacePoint(wall, 2 + i * 0.5, 1.5, 'a').point)
      await settle(renderer)
    }
    expect(materialize).not.toHaveBeenCalled()
  } finally {
    materialize.mockRestore()
    sceneRegistry.nodes.delete(existing.id)
    await renderer.unmount()
  }
})

for (const start of ['floor', 'wall', 'wall-fit-refusal'] as const)
  for (const view of (start === 'wall-fit-refusal' ? ['2d'] : ['2d', '3d']) as ('2d' | '3d')[])
    for (const key of ['r', 't'] as const)
      test(`off-grid gesture turns from ${start} with ${key} in ${view} stay stepped across surfaces and reverse exactly`, async () => {
        const diagonal = WallNode.parse({
          parentId: level.id,
          start: [0, 0],
          end: [6, 3],
          height: 2.8,
          thickness: 0.2,
        })
        const shortWall = WallNode.parse({
          parentId: level.id,
          start: [0, 3],
          end: [0.6, 3.3],
          height: 2.8,
          thickness: 0.2,
        })
        const cabinet = ItemNode.parse({
          parentId: level.id,
          position: [5, 0, 6],
          rotation: [0, 0.2, 0],
          asset: floorCabinetAsset,
        })
        seed([cabinet], null, [diagonal, shortWall, slab])
        useEditor.getState().setMovingNode(cabinet)
        const renderer = await mount(<Scene />)
        const PlanElement = class {
          closest(selector: string) {
            return selector === 'svg' ? this : null
          }
        }
        const savedElement = Object.getOwnPropertyDescriptor(globalThis, 'Element')
        Object.defineProperty(globalThis, 'Element', { configurable: true, value: PlanElement })
        const svg = new PlanElement()
        const savedNodes = useScene.getState().nodes
        const yaw = () => (usePlacementPreview.getState().node as ItemNode).rotation[1]
        const hover = async (host?: WallNode) => {
          const point = host
            ? wallFacePoint(host, host === shortWall ? 0.3 : 3, 0).point
            : new Vector3(5, 0, 6)
          await act(async () => {
            emitter.emit('grid:move', {
              position: point.toArray(),
              localPosition: point.toArray(),
              ...(view === '2d' ? { nativeEvent: { target: svg, altKey: false } } : {}),
              ...(host
                ? { surfaceHit: { kind: 'wall', hostId: host.id, face: 'a', levelId: level.id } }
                : {}),
            } as never)
          })
          await settle(renderer)
        }
        const press = async (value: string) => {
          await act(async () => {
            window.dispatchEvent(Object.assign(new Event('keydown'), { key: value }))
          })
          await settle(renderer)
        }
        try {
          await settle(renderer)
          const host = start === 'floor' ? undefined : start === 'wall' ? diagonal : shortWall
          await hover(host)
          expect(usePlacementPreview.getState().valid).toBe(start !== 'wall-fit-refusal')
          const normal = wallFacePoint(diagonal, 3, 0).normal
          const wallYaw = Math.atan2(normal.x, normal.z)
          const original = host ? wallYaw : 0.2
          const direction = key === 'r' ? 1 : -1
          expect(yaw()).toBeCloseTo(original, 10)
          const initial = yaw()
          await press(key)
          expect(yaw()).toBeCloseTo((host ? wallYaw : 0) + (direction * Math.PI) / 4, 10)
          await press(key === 'r' ? 't' : 'r')
          expect(yaw()).toBe(initial)
          await press(key)
          await press(key)
          expect(yaw()).toBeCloseTo((host ? wallYaw : 0) + (direction * Math.PI) / 2, 10)
          await hover(diagonal)
          expect(usePlacementPreview.getState().valid).toBe(true)
          expect(yaw()).toBeCloseTo(wallYaw + (direction * Math.PI) / 2, 10)
          await hover()
          expect(yaw()).toBeCloseTo((direction * Math.PI) / 2, 10)
          expect(useScene.getState().nodes).toBe(savedNodes)
          await act(async () => {
            emitter.emit('grid:click', { position: [5, 0, 6], localPosition: [5, 0, 6] } as never)
          })
          await settle(renderer)
          expect((useScene.document.get(cabinet.id) as ItemNode).rotation[1]).toBeCloseTo(
            (direction * Math.PI) / 2,
            10,
          )
          useScene.temporal.getState().undo()
          expect((useScene.document.get(cabinet.id) as ItemNode).rotation[1]).toBe(0.2)
        } finally {
          if (savedElement) Object.defineProperty(globalThis, 'Element', savedElement)
          else Reflect.deleteProperty(globalThis, 'Element')
          await renderer.unmount()
        }
      })

test('unsupported-surface ghosts show each gesture turn and recover the exact original yaw', () => {
  const cabinet = ItemNode.parse({
    parentId: level.id,
    rotation: [0, 0.2, 0],
    asset: floorCabinetAsset,
  })
  seed([cabinet], null)
  const definition = nodeRegistry.get('item')!.placement!
  for (const [turn, expected] of [
    [1, Math.PI / 4],
    [2, Math.PI / 2],
    [-1, -Math.PI / 4],
    [0, 0.2],
  ]) {
    const proposal = placeNode(
      cabinet,
      definition,
      {
        point: [5, 0, 6],
        parentId: level.id,
        gridStep: 0,
        view: '3d',
        unsupported: true,
        turn,
      },
      useScene.getState().nodes,
    )
    expect(proposal.valid).toBe(false)
    expect((proposal.node as ItemNode).rotation[1]).toBe(expected!)
  }
})

for (const attachTo of ['wall', 'wall-side', undefined] as const)
  for (const moving of attachTo ? [false, true] : [true])
    for (const order of ['mesh-first', 'canvas-first'] as const)
      test(`wall lattice ${attachTo ?? 'binding only'} ${moving ? 'move' : 'place'} ${order} follows both cursor coordinates`, async () => {
        const host = WallNode.parse({ ...wall, start: [2.13, 1.17], end: [6.93, 4.77] })
        const asset = { ...wallCabinetAsset, attachTo }
        const existing = ItemNode.parse({
          parentId: host.id,
          asset,
          surfaceBinding: {
            target: host.id,
            feature: 'a',
            u: 1,
            v: 0.5,
            offset: 0,
            pose: 'normal',
          },
          position: [1, 0.5, 0.1],
        })
        seed(moving ? [existing] : [], moving ? null : 'item', [host, slab])
        if (moving) useEditor.getState().setMovingNode(existing)
        else useEditor.setState({ selectedItem: asset as never })
        const renderer = await mount(
          <>
            <Scene levelEvents />
            <Grid cellSize={0.5} />
          </>,
        )
        await settle(renderer)
        const saved = useScene.getState().nodes
        const { point: center, normal } = wallFacePoint(host, 3, 1.5)
        const send = pointer(
          center.clone().addScaledVector(normal, 5).toArray(),
          center.toArray(),
          order,
        )
        for (const [u, v] of [
          [2.26, 0.73],
          [3.24, 1.77],
          [3.76, 1.24],
        ]) {
          const { point } = wallFacePoint(host, u!, v!)
          await send(point)
          await settle(renderer)
          const draft = usePlacementPreview.getState().node as ItemNode
          expect(usePlacementPreview.getState().valid).toBe(true)
          expect(draft.surfaceBinding).toMatchObject({
            target: host.id,
            u: Math.round(u! / 0.5) * 0.5,
            v: Math.round(v! / 0.5) * 0.5,
          })
          const grid = getPlacementSurface()!
          const at = wallFacePoint(host, draft.surfaceBinding!.u, draft.surfaceBinding!.v).point
          const delta = at.sub(grid.anchor!)
          for (const axis of [grid.tangentU!, grid.tangentV!]) {
            const cells = delta.dot(axis) / 0.5
            expect(cells).toBeCloseTo(Math.round(cells), 6)
          }
          await renderer.advanceFrames(1, 0.016)
          const gridMesh = renderer.scene.findAll(
            (entry) => entry.instance?.name === EDITOR_GRID_INPUT_NAME,
          )[0]!.instance as Object3D
          const onGrid = wallFacePoint(host, draft.surfaceBinding!.u, draft.surfaceBinding!.v)
            .point.sub(gridMesh.position)
            .applyQuaternion(gridMesh.quaternion.clone().invert())
          expect(onGrid.z).toBeCloseTo(0, 6)
          for (const coordinate of [onGrid.x, onGrid.y])
            expect(coordinate / 0.5).toBeCloseTo(Math.round(coordinate / 0.5), 6)
          expect(useScene.getState().nodes).toBe(saved)
        }
        const last = wallFacePoint(host, 3.76, 1.24).point
        await send(last, true)
        await settle(renderer)
        const placed = useScene.document.byKind('item')[0] as ItemNode
        expect(placed.surfaceBinding).toMatchObject({ u: 4, v: 1 })
        expect(placed.position[1]).toBeCloseTo(1, 6)
        await renderer.unmount()
      })

for (const attachTo of ['wall-side', undefined] as const)
  test(`wall lattice 2d retains the mounted height (${attachTo ?? 'binding only'})`, async () => {
    const existing = ItemNode.parse({
      parentId: wall.id,
      asset: { ...wallCabinetAsset, attachTo },
      surfaceBinding: { target: wall.id, feature: 'a', u: 1, v: 1.5, offset: 0, pose: 'normal' },
      position: [1, 1.5, 0.1],
    })
    seed([existing], null)
    useEditor.getState().setMovingNode(existing)
    const renderer = await mount(<Scene />)
    await settle(renderer)
    const savedElement = Object.getOwnPropertyDescriptor(globalThis, 'Element')
    class PlanTarget {
      closest() {
        return this
      }
    }
    Object.defineProperty(globalThis, 'Element', { configurable: true, value: PlanTarget })
    try {
      const point = wallFacePoint(wall, 2.26, 0).point.toArray()
      await act(async () =>
        emitter.emit('grid:move', {
          position: point,
          localPosition: point,
          nativeEvent: { target: new PlanTarget() },
        } as never),
      )
      await settle(renderer)
      const draft = usePlacementPreview.getState().node as ItemNode
      expect(draft.surfaceBinding).toMatchObject({ target: wall.id, u: 2.5, v: 1.5 })
      expect(draft.position[1]).toBeCloseTo(1.5, 6)
    } finally {
      if (savedElement) Object.defineProperty(globalThis, 'Element', savedElement)
      else Reflect.deleteProperty(globalThis, 'Element')
      await renderer.unmount()
    }
  })

for (const kind of ['door', 'window', 'fence-gate'] as const)
  for (const face of ['a', 'b'] as const)
    test(`floor item over hosted ${kind} face ${face} lands flush against the wall on the slab`, async () => {
      const opening = nodeRegistry.get(kind)!.schema.parse({
        ...nodeRegistry.get(kind)!.defaults(),
        parentId: wall.id,
        position: [3, 1, 0],
      }) as AnyNode
      seed([opening], 'item')
      useEditor.setState({ selectedItem: floorCabinetAsset as never })
      const renderer = await mount(<PlacementFamilyTool />)
      const { point, normal } = wallFacePoint(wall, 3, 1.5, face)
      const event = {
        node: opening,
        position: point.toArray(),
        localPosition: [0, 0, 0],
        normal: face === 'a' ? [0, 0, 1] : [0, 0, -1],
        nativeEvent: {},
        stopPropagation() {},
      } as never
      await act(async () =>
        emitter.emit('node:move', { ...(event as object), node: wall } as never),
      )
      const wallValidity = usePlacementPreview.getState().valid
      const wallReason = usePlacementPreview.getState().reason
      await act(async () => emitter.emit('node:move', event))
      const draft = usePlacementPreview.getState().node as ItemNode
      expect(draft).not.toBeNull()
      expect(usePlacementPreview.getState().valid).toBe(wallValidity)
      expect(usePlacementPreview.getState().reason).toBe(wallReason)
      expect(draft.parentId).toBe(level.id)
      expect(draft.surfaceBinding).toBeUndefined()
      expect(draft.position[1]).toBeCloseTo(0, 5)
      expect(new Vector3(...draft.position).sub(point).dot(normal)).toBeCloseTo(0.25, 5)
      expect(draft.rotation[1]).toBeCloseTo(Math.atan2(normal.x, normal.z), 5)
      expect(getPlacementSurface()!.normal.y).toBeCloseTo(1, 5)
      await act(async () =>
        emitter.emit('node:click', {
          ...(event as object),
          nativeEvent: { altKey: true },
        } as never),
      )
      const placed = Object.values(useScene.getState().nodes).find(
        (n) => n.type === 'item',
      ) as ItemNode
      expect(placed.position).toEqual(draft.position)
      await renderer.unmount()
    })
