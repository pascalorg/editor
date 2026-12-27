import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  emitter,
  LevelNode,
  SiteNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  worldPoses,
} from '@pascal-app/core'
import { PlacementFamilyTool, useEditor, useInteractionScope } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { events, type RootStore, useThree } from '@react-three/fiber'
import { act } from '@react-three/test-renderer'
import { Profiler } from 'react'
import { type Object3D, Vector3 } from 'three'
import { useGridEvents } from '../../../editor/src/hooks/use-grid-events'
import {
  installMountedScene,
  LevelScene,
  mountCompiled as mount,
  RegisteredSystems,
  SceneSystems,
  settle,
} from './harness'

// A placement preview follows the cursor at pointer rate. These pin what one pointer move may
// cost: one proposal, no React render of the tool while the ghost keeps its shape, and the host
// wall's override kept while the opening slides along it.

const site = SiteNode.parse({})
const building = BuildingNode.parse({ parentId: site.id })
const level = LevelNode.parse({ parentId: building.id })
const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [8, 0], height: 3 })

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

let toolCommits = 0
function Scene() {
  const armed = useEditor((s) => s.mode === 'build' && !!s.tool)
  return (
    <>
      <LevelScene building={building} level={level} />
      <Grid />
      <Profiler id="tool" onRender={() => toolCommits++}>
        {armed && <PlacementFamilyTool />}
      </Profiler>
      <SceneSystems />
      <RegisteredSystems />
    </>
  )
}

function seed(tool: string) {
  Object.assign(window, { location: { search: '' } })
  const nodes = Object.fromEntries(
    [site, building, level, wall].map((n) => [n.id, { ...n, children: [] }]),
  ) as Record<AnyNodeId, AnyNode>
  for (const n of Object.values(nodes))
    if (n.parentId) (nodes[n.parentId] as AnyNode & { children: string[] })?.children?.push(n.id)
  useScene.setState({
    nodes,
    rootNodeIds: [site.id],
    dirtyNodes: new Set([wall.id]),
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
  useEditor.getState().setSnappingMode('item', 'off')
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

/** A real pointer move: the R3F mesh dispatch and the canvas grid listener, one native event. */
function pointer(camera: [number, number, number], target: [number, number, number]) {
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
  return async (point: Vector3) => {
    state.scene.updateMatrixWorld(true)
    const ndc = point.clone().project(state.camera)
    const native = Object.assign(new Event('pointermove'), {
      offsetX: (ndc.x + 1) * 500,
      offsetY: (1 - ndc.y) * 500,
      clientX: (ndc.x + 1) * 500,
      clientY: (1 - ndc.y) * 500,
      pointerId: 1,
      button: 0,
    })
    await act(async () => {
      manager.handlers!.onPointerMove(native as never)
      state.gl.domElement.dispatchEvent(native)
      await Promise.resolve()
    })
  }
}

for (const kind of ['door', 'window'] as const)
  test(`${kind}: a sweep along a wall costs one proposal per move and no tool render`, async () => {
    seed(kind)
    const renderer = await mount(<Scene />)
    await settle(renderer)
    const host = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(wall.id)!
    const along = new Vector3(...host.axes[0])
    const out = new Vector3(...host.axes[2])
    const face = (x: number) =>
      new Vector3(...host.position)
        .addScaledVector(along, x)
        .addScaledVector(out, (wall.thickness ?? 0.1) / 2)
        .add(new Vector3(0, 1.4, 0))
    const send = pointer(
      face(4)
        .addScaledVector(out, 6)
        .add(new Vector3(0, 1, 0))
        .toArray(),
      face(4).toArray(),
    )

    // Arrive on the wall: the ghost mounts and takes its shape.
    await send(face(2))
    await send(face(2.2))
    await settle(renderer)
    const ghost = renderer.scene.findAll((entry) => entry.instance?.name === 'placement-preview')[0]
      ?.instance as Object3D | undefined
    expect(ghost).toBeDefined()

    // R3F hands one pointer event to every mesh along the ray until one claims it: here the
    // wall's top edge (refused: an opening needs a wall face), then its face.
    const cross = async (x: number) => {
      const nativeEvent = new Event('pointermove')
      const at = face(x)
      const hit = (normal: number[], position: Vector3) =>
        ({
          node: useScene.getState().nodes[wall.id],
          position: position.toArray(),
          normal,
          nativeEvent: { nativeEvent },
          stopPropagation() {},
        }) as never
      await act(async () => {
        emitter.emit('node:move', hit([0, 1, 0], at.clone().setY(host.position[1] + wall.height)))
        emitter.emit('node:move', hit([0, 0, 1], at))
        await Promise.resolve()
      })
    }
    const publishes: number[] = []
    const stopCounting = useScene.document.transient.subscribe(() => {
      publishes[publishes.length - 1]!++
    })
    const hostOverride = useLiveNodeOverrides.getState().overrides.get(wall.id)
    expect(hostOverride).toBeDefined()
    const commitsBefore = toolCommits
    const positions: number[] = []
    try {
      for (let step = 0; step < 12; step++) {
        publishes.push(0)
        await cross(2.4 + step * 0.25)
        ghost!.updateWorldMatrix(true, false)
        positions.push(ghost!.getWorldPosition(new Vector3()).dot(along))
      }
    } finally {
      stopCounting()
    }

    // The ghost follows the cursor along the wall...
    for (let step = 1; step < positions.length; step++)
      expect(positions[step]!).toBeGreaterThan(positions[step - 1]!)
    // ...from one proposal per pointer event, without rendering the tool again,
    expect(Math.max(...publishes)).toBe(1)
    expect(toolCommits - commitsBefore).toBe(0)
    // ...and the host wall keeps its override object while its openings stay the same.
    expect(useLiveNodeOverrides.getState().overrides.get(wall.id)).toBe(hostOverride)
    await renderer.unmount()
  })
