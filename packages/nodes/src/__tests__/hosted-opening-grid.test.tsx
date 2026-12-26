import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  emitter,
  evaluateSurface,
  FenceNode,
  type GridEvent,
  LevelNode,
  nodeRegistry,
  type PlacedDefinition,
  RoofNode,
  RoofSegmentNode,
  SiteNode,
  type SkylightNode,
  sceneRegistry,
  useScene,
  WallNode,
  worldPoses,
} from '@pascal-app/core'
import {
  PlacementFamilyTool,
  placeNode,
  useEditor,
  useInteractionScope,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { events, type RootStore, useThree } from '@react-three/fiber'
import { act, type create } from '@react-three/test-renderer'
import { type Object3D, Quaternion, Vector3 } from 'three'
import { useGridEvents } from '../../../editor/src/hooks/use-grid-events'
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
// Off the origin and turned, so a frame applied twice shows up as a visible offset.
const wall = WallNode.parse({
  parentId: level.id,
  start: [2.13, 1.17],
  end: [2.13, 7.17],
  height: 2.6,
})

installMountedScene()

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

function Scene() {
  const armed = useEditor((s) => s.mode === 'build' && !!s.tool)
  const moving = useInteractionScope((s) => s.scope.kind === 'moving')
  return (
    <>
      <LevelScene building={building} level={level} />
      <Grid />
      {(armed || moving) && <PlacementFamilyTool />}
      <SceneSystems />
      <RegisteredSystems />
    </>
  )
}

function seed(entries: AnyNode[], tool: string, host = wall) {
  Object.assign(window, { location: { search: '' } })
  const nodes = Object.fromEntries(
    [site, building, level, host, ...entries].map((n) => [n.id, { ...n, children: [] }]),
  ) as Record<AnyNodeId, AnyNode>
  for (const n of Object.values(nodes))
    if (n.parentId) (nodes[n.parentId] as AnyNode & { children: string[] })?.children?.push(n.id)
  useScene.setState({
    nodes,
    rootNodeIds: [site.id],
    dirtyNodes: new Set([host, ...entries].map((n) => n.id)),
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
  // The canvas listener can see a pointer event before the mesh handlers, or alone.
  order: 'mesh-first' | 'canvas-first' | 'canvas-only' = 'mesh-first',
  bubbleToLevel = false,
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
    let gridHit: GridEvent | undefined
    const capture = (event: GridEvent) => {
      gridHit = event
    }
    if (bubbleToLevel) emitter.on('grid:move', capture)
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
      if (bubbleToLevel && gridHit)
        emitter.emit('node:move', {
          node: level,
          position: gridHit.position,
          localPosition: gridHit.localPosition,
          nativeEvent: { nativeEvent: native },
          stopPropagation() {},
        } as never)
      if (order === 'canvas-first') mesh()
    })
    if (bubbleToLevel) emitter.off('grid:move', capture)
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

for (const direction of [
  [0, 6],
  [4.8, 3.6],
] as const)
  for (const side of ['front', 'back'] as const)
    for (const kind of ['door', 'window'] as const)
      for (const view of ['2d', '3d'] as const)
        for (const moving of [false, true])
          for (const order of view === '3d'
            ? (['mesh-first', 'canvas-first', 'canvas-only'] as const)
            : (['canvas-only'] as const))
            test(`grid ${kind}: ${direction} ${side} ${view} ${moving ? 'move' : 'place'} ${order} stays in the host chart`, async () => {
              const host = WallNode.parse({
                ...wall,
                start: [2.13, 1.17],
                end: [2.13 + direction[0], 1.17 + direction[1]],
                height: 4,
              })
              seed([], kind, host)
              const definition = nodeRegistry.get(kind)!
              const original = definition.schema.parse({
                ...definition.defaults(),
                parentId: host.id,
                wallId: host.id,
                position: [1, 1.25, 0],
                rotation: [0, side === 'front' ? 0 : Math.PI, 0],
                side,
              }) as AnyNode
              if (moving) {
                seed([original], kind, host)
                useEditor.getState().setMode('select')
                useEditor.getState().setTool(null)
                useEditor.getState().setMovingNode(original)
              }
              const renderer = await mount(<Scene />)
              await settle(renderer)
              const hostPose = worldPoses(useScene.getState().nodes, {
                explicitParents: true,
              }).pose(host.id)!
              const normal = side === 'front' ? 1 : -1
              const at = new Vector3(...hostPose.position)
                .addScaledVector(new Vector3(...hostPose.axes[0]), 2.26)
                .addScaledVector(
                  new Vector3(...hostPose.axes[2]),
                  (normal * (host.thickness ?? 0.1)) / 2,
                )
                .add(new Vector3(0, view === '3d' ? 1.43 : 0, 0))
              const camera = at
                .clone()
                .addScaledVector(new Vector3(...hostPose.axes[2]), normal)
                .addScaledVector(new Vector3(...hostPose.axes[0]), -3)
                .add(new Vector3(0, 2, 0))
              const send3d = pointer(camera.toArray(), at.toArray(), order)
              const send = async (click = false) => {
                if (view === '3d') return send3d(at, click)
                const saved = Object.getOwnPropertyDescriptor(globalThis, 'Element')
                const Element = class {
                  closest() {
                    return this
                  }
                }
                Object.defineProperty(globalThis, 'Element', { configurable: true, value: Element })
                try {
                  await act(async () =>
                    emitter.emit(click ? 'grid:click' : 'grid:move', {
                      position: at.toArray(),
                      localPosition: at.toArray(),
                      nativeEvent: { target: new Element(), altKey: false },
                    } as never),
                  )
                } finally {
                  if (saved) Object.defineProperty(globalThis, 'Element', saved)
                  else Reflect.deleteProperty(globalThis, 'Element')
                }
              }
              const proposals: AnyNode[] = []
              const stop = usePlacementPreview.subscribe((state) => {
                if (state.node) proposals.push(state.node)
              })
              // Repeat after the live cutout has rebuilt, as a real pointer stream does.
              for (let i = 0; i < 3; i++) {
                await send()
                await settle(renderer)
                const draft = usePlacementPreview.getState().node as typeof original & {
                  position: [number, number, number]
                  height: number
                }
                expect(draft.parentId).toBe(host.id)
                expect(draft.position[0]).toBeCloseTo(2.5, 6)
                expect(draft.position[2]).toBeCloseTo(0, 6)
                if (kind === 'window' && view === '3d')
                  expect(draft.position[1] - draft.height / 2).toBeCloseTo(0.5, 6)
                const ghost = worldTransform(previewMesh(renderer)).position
                const offset = ghost.clone().sub(new Vector3(...hostPose.position))
                expect(offset.dot(new Vector3(...hostPose.axes[2]))).toBeCloseTo(0, 6)
              }
              stop()
              const firstHost = proposals.findIndex((draft) => draft.parentId === host.id)
              expect(firstHost).toBeGreaterThanOrEqual(0)
              // Once the host owns the pointer, later canvas/ancestor callbacks must not detach it.
              for (const draft of proposals.slice(firstHost)) expect(draft.parentId).toBe(host.id)
              const ghost = worldTransform(previewMesh(renderer))
              await send(true)
              await settle(renderer)
              const placed = useScene.document.byKind(kind)[0]!
              expect(placed.parentId).toBe(host.id)
              const committed = worldTransform(sceneRegistry.nodes.get(placed.id)!)
              expect(ghost.position.distanceTo(committed.position)).toBeLessThan(1e-6)
              expect(Math.abs(ghost.quaternion.dot(committed.quaternion))).toBeCloseTo(1, 6)
              await renderer.unmount()
            })

for (const view of ['2d', '3d'] as const)
  for (const moving of [false, true]) {
    for (const kind of ['fence-gate', 'fence-opening'] as const)
      for (const side of ['front', 'back'] as const)
        test(`grid ${kind} ${view} ${side} ${moving ? 'move' : 'place'} snaps distance along a diagonal fence`, () => {
          const host = FenceNode.parse({
            parentId: level.id,
            start: [1.13, 0.17],
            end: [5.93, 3.77],
          })
          const definition = nodeRegistry.get(kind)!
          const node = definition.schema.parse({
            ...definition.defaults(),
            parentId: host.id,
          }) as AnyNode
          const sign = side === 'front' ? 1 : -1
          const point: [number, number, number] = [
            1.13 + 0.8 * 2.26 - sign * 0.6 * 0.1,
            0,
            0.17 + 0.6 * 2.26 + sign * 0.8 * 0.1,
          ]
          const proposal = placeNode(
            node,
            definition.placement! as PlacedDefinition,
            {
              host,
              feature: 'centerline',
              point,
              parentId: level.id,
              side,
              view,
              moving,
              gridStep: 0.5,
            },
            {
              [site.id]: site,
              [building.id]: building,
              [level.id]: level,
              [host.id]: host,
            },
          )
          expect(proposal.valid).toBe(true)
          expect(proposal.node).toMatchObject({ parentId: host.id, center: 2.5 })
        })
    for (const feature of ['slope:front', 'slope:back'])
      test(`grid skylight ${view} ${feature} ${moving ? 'move' : 'place'} stays on the sloping surface`, () => {
        const roof = RoofNode.parse({ parentId: level.id })
        const host = RoofSegmentNode.parse({ parentId: roof.id, pitch: 30, width: 8, depth: 8 })
        const definition = nodeRegistry.get('skylight')!
        const node = definition.schema.parse({
          ...definition.defaults(),
          parentId: host.id,
        }) as AnyNode
        const point = evaluateSurface(
          host,
          feature,
          1.26,
          feature === 'slope:front' ? 1.26 : -1.26,
        ).position
        const proposal = placeNode(
          node,
          definition.placement! as PlacedDefinition,
          {
            host,
            feature,
            point,
            parentId: level.id,
            view,
            moving,
            gridStep: 0.5,
          },
          {
            [site.id]: site,
            [building.id]: building,
            [level.id]: level,
            [roof.id]: roof,
            [host.id]: host,
          },
        )
        expect(proposal.valid).toBe(true)
        const binding = (proposal.node as SkylightNode).surfaceBinding!
        expect(binding.target).toBe(host.id)
        expect(binding.feature).toBe(feature)
        const origin = evaluateSurface(host, feature, 0, 0)
        const at = evaluateSurface(host, feature, binding.u, binding.v)
        const delta = new Vector3(...at.position).sub(new Vector3(...origin.position))
        expect(delta.dot(new Vector3(...origin.axes[1]))).toBeCloseTo(0, 6)
        for (const axis of [origin.axes[0], origin.axes[2]]) {
          const distance = delta.dot(new Vector3(...axis)) / 0.5
          expect(distance).toBeCloseTo(Math.round(distance), 6)
        }
      })
  }

test('changing modes at a stationary wall hit selects grid, alignment or raw host coordinates', async () => {
  const definition = nodeRegistry.get('window')!
  const host = { ...wall, height: 4 }
  const neighbor = definition.schema.parse({
    ...definition.defaults(),
    parentId: host.id,
    wallId: host.id,
    position: [2.53, 3.5, 0],
    height: 0.3,
  }) as AnyNode
  seed([neighbor], 'window', host)
  const renderer = await mount(<Scene />)
  await settle(renderer)
  const pose = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(host.id)!
  const at = new Vector3(...pose.position)
    .addScaledVector(new Vector3(...pose.axes[0]), 2.51)
    .addScaledVector(new Vector3(...pose.axes[2]), 0.05)
    .add(new Vector3(0, 1.43, 0))
  const camera = at.clone().addScaledVector(new Vector3(...pose.axes[2]), 4)
  await pointer(camera.toArray(), at.toArray())(at)
  for (const [mode, u] of [
    ['lines', 2.53],
    ['off', 2.51],
    ['grid', 2.5],
  ] as const) {
    await act(async () => useEditor.getState().setSnappingMode('item', mode))
    await settle(renderer)
    const draft = usePlacementPreview.getState().node as AnyNode & { position: number[] }
    expect(draft.position[0]).toBeCloseTo(u, 6)
    expect(draft.position[2]).toBe(0)
  }
  await renderer.unmount()
})

test('a batched wall hit bubbling through the level cannot detach the claimed opening', async () => {
  seed([], 'door')
  const renderer = await mount(<Scene />)
  await settle(renderer)
  const pose = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(wall.id)!
  const at = new Vector3(...pose.position)
    .addScaledVector(new Vector3(...pose.axes[0]), 2.26)
    .addScaledVector(new Vector3(...pose.axes[2]), 0.05)
    .add(new Vector3(0, 1.43, 0))
  const camera = at.clone().addScaledVector(new Vector3(...pose.axes[2]), 4)
  const proposals: AnyNode[] = []
  const stop = usePlacementPreview.subscribe((state) => {
    if (state.node) proposals.push(state.node)
  })
  await pointer(camera.toArray(), at.toArray(), 'canvas-first', true)(at)
  stop()
  expect(proposals.length).toBeGreaterThan(0)
  for (const draft of proposals) {
    expect(draft.parentId).toBe(wall.id)
    expect((draft as AnyNode & { position: number[] }).position).toEqual([2.5, 1.05, 0])
  }
  await renderer.unmount()
})
