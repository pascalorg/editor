import { expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  ColumnNode,
  DoorNode,
  ElevatorNode,
  elementBaseKind,
  emitter,
  FenceGateNode,
  FenceNode,
  GeometryArtifactManifest,
  ItemNode,
  LevelNode,
  nodeRegistry,
  ShelfNode,
  SiteNode,
  SlabNode,
  SpawnNode,
  StairNode,
  StairSegmentNode,
  sceneRegistry,
  useInteractive,
  useScene,
  WallNode,
  WindowNode,
  ZoneNode,
} from '@pascal-app/core'
// biome-ignore lint/style/noRestrictedImports: Public plugin renders the walkthrough obstacles.
import { renderPlugin } from '@pascal-app/nodes/render'
import { KeyboardControls, useGLTF } from '@react-three/drei'
import { useFrame } from '@react-three/fiber'
import { act } from '@react-three/test-renderer'
import { createRef, type ReactNode } from 'react'
import {
  AnimationClip,
  BoxGeometry,
  BufferGeometry,
  Euler,
  Float32BufferAttribute,
  Group,
  Mesh,
  MeshBasicMaterial,
  NumberKeyframeTrack,
  type Object3D,
  PerspectiveCamera,
  Vector3,
  type Vector3Tuple,
} from 'three'
import { computeBoundsTree } from 'three-mesh-bvh'
import {
  BVHEcctrl,
  type BVHEcctrlApi,
  createWalkthroughInput,
  DoorAnimationSystem,
  GlbScene,
  GlbWalkthroughController,
  LiveWalkthroughController,
  type LiveWalkthroughControllerProps,
  notifyNodeGeometryRebuilt,
  pendingSceneBuildCount,
  StairSystem,
  useFirstPersonHud,
  useViewer,
  walkerStatus,
} from '../../index'
import { WalkthroughAudio, type WalkthroughAudioFrame } from '../../lib/walkthrough-audio'
import { useAudioSettings } from '../../sfx/audio-settings'
import { GeometrySystem } from '../../systems/geometry/geometry-system'
import { useFirstPersonHud as uiHud, WalkthroughTouchControls } from '../../ui'
import { mountStructure } from './__tests__/compiled-walls'
import {
  afterUnmount,
  canvas,
  documentEvents,
  enterDrone,
  frames,
  installWalkthroughHarness,
  key,
  lock,
  mount,
  pointerLockRequests,
  render,
  renderer,
  settle,
  settleDoorEdit,
  unmount,
} from './__tests__/walkthrough-controller.fixture'
import { acquireWalkColliderCells } from './first-person/walk-collider-cells'

installWalkthroughHarness()

function box(size: Vector3Tuple, at: Vector3Tuple = [0, 0, 0]) {
  const mesh = new Mesh(new BoxGeometry(...size), new MeshBasicMaterial())
  mesh.position.set(...at)
  return mesh
}

/** Registers a structure kind of the plugin that is not loaded here; the harness takes it back. */
function registerStructure(kind: Parameters<typeof elementBaseKind>[0], schema?: unknown) {
  nodeRegistry._register({
    kind,
    elementBase: true,
    schemaVersion: elementBaseKind(kind)!.version,
    schema,
    category: 'structure',
    defaults: () => ({}),
    capabilities: {},
  } as never)
}

/** Registers kinds as the plugin that owns them has them. */
function registerBuiltIn(...kinds: string[]) {
  for (const definition of renderPlugin.nodes!)
    if (kinds.includes(definition.kind)) nodeRegistry._register(definition)
}

/** Registers the object that stands for a node, as its renderer does when it mounts. */
function registerObject({ id, type }: AnyNode, object: Object3D = new Group()) {
  sceneRegistry.nodes.set(id, object)
  sceneRegistry.byType[type]!.add(id)
  return object
}

function setNodes(nodes: AnyNode[]) {
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: [nodes[0]!.id],
  })
}

function addNode(node: AnyNode, object: Object3D) {
  useScene.setState({ nodes: { ...useScene.getState().nodes, [node.id]: node } })
  registerObject(node, object)
}

test('viewer state activates movement, paused freezes it, and deactivation releases the session', async () => {
  const camera = await mount()
  expect(camera.fov).toBe(47)
  await enterDrone()
  expect(camera.fov).toBe(60)
  key('KeyW')
  await frames(20)
  expect(camera.position.z).toBeLessThan(-0.1)
  await renderer!.update(<LiveWalkthroughController paused />)
  const heldPosition = camera.position.clone()
  await frames(20)
  expect(camera.position.equals(heldPosition)).toBe(true)
  await act(async () => useViewer.getState().setWalkthroughMode(false))
  expect(camera.fov).toBe(47)
  await frames(10)
  expect(camera.position.equals(heldPosition)).toBe(true)
})

test('unlock exits by default and calls the host once with walkthrough cleared', async () => {
  const exits: boolean[] = []
  await mount({ onExit: () => exits.push(useViewer.getState().walkthroughMode) })
  await enterDrone()
  lock()
  await act(async () => documentEvents.exitPointerLock())
  expect(exits).toEqual([false])
  expect(useViewer.getState().walkthroughMode).toBe(false)
})

test('Escape while locked exits once even when unlock is delivered immediately', async () => {
  let exits = 0
  await mount({
    onExit: () => {
      exits += 1
    },
  })
  await enterDrone()
  lock()
  await act(async () => key('Escape'))
  expect(exits).toBe(1)
  expect(useViewer.getState().walkthroughMode).toBe(false)
})

test('host FOV ownership and suspended unlock preserve framing until Escape exits', async () => {
  const exits: boolean[] = []
  const camera = await mount({
    externalFov: () => true,
    suspendOnUnlock: true,
    onExit: () => exits.push(useViewer.getState().walkthroughMode),
  })
  await enterDrone()
  expect(camera.fov).toBe(47)
  lock()
  await act(async () => documentEvents.exitPointerLock())
  expect(useViewer.getState().walkthroughMode).toBe(true)
  expect(useViewer.getState().walkthroughSuspended).toBe(true)
  camera.fov = 32
  await act(async () => key('Escape'))
  expect(exits).toEqual([false])
  expect(camera.fov).toBe(32)
})

test('main and UI exports share one HUD store and suppress equivalent updates', () => {
  expect(uiHud).toBe(useFirstPersonHud)
  useFirstPersonHud
    .getState()
    .setHud({ floorLabel: 'Ground', interact: { label: 'door', verb: 'open' } })
  expect(uiHud.getState().floorLabel).toBe('Ground')
  const previous = useFirstPersonHud.getState()
  uiHud.getState().setHud({ interact: { label: 'door', verb: 'open' } })
  expect(useFirstPersonHud.getState()).toBe(previous)
  uiHud.getState().reset()
  expect(useFirstPersonHud.getState().interact).toBeNull()
})

test('the orbit FOV returns when the host gave FOV back before walkthrough ends', async () => {
  let hostOwnsFov = false
  const camera = await mount({ externalFov: () => hostOwnsFov })
  await enterDrone()
  expect(camera.fov).not.toBe(47)
  hostOwnsFov = true
  camera.fov = 32
  hostOwnsFov = false
  lock()
  await act(async () => key('Escape'))
  expect(useViewer.getState().walkthroughMode).toBe(false)
  expect(camera.fov).toBe(47)
})

function ground() {
  const site = SiteNode.parse({ id: 'site_touch' })
  setNodes([site])
  registerObject(site)
}

test('walk entry, camera-mode changes and a rapid remount build the static ground once', async () => {
  ground()
  const root = sceneRegistry.nodes.get('site_touch')!
  const originalCameraMode = useViewer.getState().cameraMode
  const buildGround = spyOn(root, 'updateWorldMatrix')
  useViewer.getState().setWalkthroughMovement('walk')
  await mount()
  await act(async () => useViewer.getState().setWalkthroughMode(true))
  expect(buildGround).toHaveBeenCalledTimes(1)
  await act(async () => useViewer.getState().setCameraMode('orthographic'))
  await act(async () => useViewer.getState().setWalkthroughMode(false))
  await act(async () => useViewer.getState().setWalkthroughMode(true))
  expect(buildGround).toHaveBeenCalledTimes(1)
  await act(async () => useViewer.getState().setWalkthroughMode(false))
  useViewer.getState().setCameraMode(originalCameraMode)
})

async function mountWalk(
  kind: 'live' | 'baked',
  touch = true,
  props: Pick<LiveWalkthroughControllerProps, 'speeds' | 'seeDistance'> = {},
  seedScene = ground,
  systems?: ReactNode,
) {
  if (touch) useViewer.getState().setWalkthroughInputMode('touch')
  useViewer.getState().setWalkthroughMode(true)
  const camera = new PerspectiveCamera(47)
  camera.position.set(0, 1.65, 0)
  if (kind === 'live') {
    seedScene()
    await render(
      <>
        {systems}
        <LiveWalkthroughController {...props} />
      </>,
      camera,
    )
  } else {
    const scene = new Group()
    const floor = box([100, 0.1, 100], [0, -0.05, 0])
    floor.userData.kind = 'slab'
    scene.add(floor)
    const url = `walkthrough-fixture-${touch}`
    seedGltf(url, scene)
    await render(<GlbWalkthroughController url={url} {...props} />, camera)
    await settle(1)
  }
  await settle(8)
  return camera
}

for (const kind of ['live', 'baked'] as const) {
  test(`${kind}: touch movement reaches physics, look is consumed once and pitch is clamped`, async () => {
    const camera = await mountWalk(kind)
    const nodes = useScene.getState().nodes
    const input = createWalkthroughInput()
    const start = camera.position.clone()
    input.setMove(1, 0)
    await frames(20)
    expect(camera.position.x).toBeGreaterThan(start.x + 0.1)
    input.setMove(0, 0)
    input.addLook(120, -100_000)
    await frames(1)
    expect(new Euler().setFromQuaternion(camera.quaternion, 'YXZ').y).toBeCloseTo(-0.24)
    expect(new Euler().setFromQuaternion(camera.quaternion, 'YXZ').x).toBeCloseTo(
      Math.PI / 2 - 0.05,
    )
    const orientation = camera.quaternion.clone()
    await frames(2)
    expect(camera.quaternion.equals(orientation)).toBe(true)
    input.addLook(0, 200_000)
    await frames(1)
    expect(new Euler().setFromQuaternion(camera.quaternion, 'YXZ').x).toBeCloseTo(
      -(Math.PI / 2 - 0.05),
    )
    lock()
    await act(async () => documentEvents.exitPointerLock())
    key('KeyP')
    canvas.dispatchEvent(new Event('click'))
    const click = new Event('click')
    Object.defineProperty(click, 'target', { value: canvas })
    documentEvents.dispatchEvent(click)
    expect(pointerLockRequests).toBe(0)
    expect(useViewer.getState().walkthroughMode).toBe(true)
    expect(useScene.getState().nodes).toBe(nodes)
  })

  test(`${kind}: touch crouch reaches the capsule and release restores standing`, async () => {
    const camera = await mountWalk(kind)
    await frames(120)
    const standing = camera.position.y
    createWalkthroughInput().setCrouch(true)
    await settle(1)
    await frames(60)
    expect(camera.position.y).toBeLessThan(standing - 0.3)
    createWalkthroughInput().setCrouch(false)
    await settle(1)
    await frames(60)
    expect(camera.position.y).toBeCloseTo(standing, 1)
  })

  test(`${kind}: desktop ignores the touch channel`, async () => {
    const camera = await mountWalk(kind, false)
    const input = createWalkthroughInput()
    const start = camera.position.clone()
    const orientation = camera.quaternion.clone()
    input.setMove(1, 1)
    input.addLook(100, 100)
    input.requestJump()
    await frames(20)
    expect(camera.position.x).toBeCloseTo(start.x)
    expect(camera.position.z).toBeCloseTo(start.z)
    expect(camera.quaternion.equals(orientation)).toBe(true)
  })

  test(`${kind}: switching input mode releases movement without resetting the player`, async () => {
    const camera = await mountWalk(kind)
    createWalkthroughInput().setMove(1, 0)
    await frames(25)
    const moved = camera.position.x
    await act(async () => useViewer.getState().setWalkthroughInputMode('desktop'))
    await frames(90)
    expect(camera.position.x).toBeGreaterThanOrEqual(moved)
    const stopped = camera.position.x
    await frames(20)
    expect(camera.position.x).toBeCloseTo(stopped)
    await act(async () => useViewer.getState().setWalkthroughInputMode('touch'))
    await frames(20)
    expect(camera.position.x).toBeCloseTo(stopped)
  })

  test(`${kind}: blur and hidden document stop touch movement; unmount clears input`, async () => {
    const camera = await mountWalk(kind)
    const input = createWalkthroughInput()
    for (const cancel of [
      () => window.dispatchEvent(new Event('blur')),
      () => {
        Object.assign(documentEvents, { visibilityState: 'hidden' })
        documentEvents.dispatchEvent(new Event('visibilitychange'))
      },
    ]) {
      input.setMove(1, 0)
      cancel()
      const before = camera.position.x
      await frames(15)
      expect(camera.position.x).toBeCloseTo(before)
    }
    input.setMove(1, 0)
    input.addLook(500, 500)
    await unmount()
    const next = await mountWalk(kind)
    const before = next.position.x
    await frames(15)
    expect(next.position.x).toBeCloseTo(before)
    expect(next.rotation.y).toBeCloseTo(0)
  })
}

function seedGltf(url: string, scene: Group, animations: AnimationClip[] = []) {
  // Seed the controller's loader cache without network, timers or module mocks.
  useGLTF.preload(url, undefined, undefined, (loader) => {
    const load = loader.load
    loader.load = (_url, onLoad) => {
      loader.load = load
      onLoad({
        scene,
        scenes: [scene],
        animations,
        cameras: [],
        asset: { version: '2.0' },
        userData: {},
        parser: {},
      } as never)
    }
  })
}

/** Shows a GLB of `objects` to a camera `height` above the origin. Its clip turns or slides one track by `to`. */
async function mountGlb(
  url: string,
  objects: Object3D[],
  clip: { name: string; track: string; to: number },
  content = <GlbScene url={url} />,
  height = 1.2,
) {
  const scene = new Group()
  scene.add(...objects)
  scene.updateMatrixWorld(true)
  seedGltf(url, scene, [
    new AnimationClip(clip.name, 1, [new NumberKeyframeTrack(clip.track, [0, 1], [0, clip.to])]),
  ])
  const camera = new PerspectiveCamera()
  camera.position.set(0, height, 0)
  await render(content, camera)
  return { camera, scene }
}

for (const kind of ['live', 'baked'] as const) {
  test(`${kind}: one touch jump uses the existing impulse and does not repeat after landing`, async () => {
    const camera = await mountWalk(kind)
    await frames(120)
    const groundedY = camera.position.y
    createWalkthroughInput().requestJump()
    await frames(12)
    expect(camera.position.y).toBeGreaterThan(groundedY + 0.2)
    await frames(180)
    expect(camera.position.y).toBeCloseTo(groundedY, 1)
    await frames(30)
    expect(camera.position.y).toBeCloseTo(groundedY, 1)
  })
}

test('live: the walker status follows the ground, the pause and the end of the walk', async () => {
  await mountWalk('live')
  await frames(120)
  expect(walkerStatus).toMatchObject({
    active: true,
    paused: false,
    grounded: true,
    listening: true,
  })
  createWalkthroughInput().requestJump()
  await frames(12)
  expect(walkerStatus.grounded).toBe(false)
  await frames(210)
  expect(walkerStatus.grounded).toBe(true)

  // Every pause the controller obeys: a host's still, a host overlay, a lost pointer lock.
  const pausedWith = async (props: LiveWalkthroughControllerProps) => {
    await act(async () => renderer!.update(<LiveWalkthroughController {...props} />))
    await frames(2)
    return walkerStatus.paused
  }
  expect(await pausedWith({ paused: true })).toBe(true)
  expect(await pausedWith({})).toBe(false)
  expect(await pausedWith({ externalOverlayActive: true })).toBe(true)
  // The overlay closed, the walk waits for the pointer to lock again.
  expect(await pausedWith({})).toBe(true)
  await act(async () => useViewer.getState().setWalkthroughSuspended(false))
  await frames(2)
  expect(walkerStatus.paused).toBe(false)
  await act(async () => useViewer.getState().setWalkthroughSuspended(true))
  await frames(2)
  expect(walkerStatus.paused).toBe(true)

  await act(async () => useViewer.getState().setWalkthroughMode(false))
  expect(walkerStatus).toEqual({
    active: false,
    paused: false,
    grounded: false,
    running: false,
    listening: false,
    levelId: null,
  })
})

for (const variant of [
  'every build settles',
  'another node never settles',
  'the scene root mounts after the walk started',
  'the scene root mounts and the wall builds between two frames',
  'item models keep settling',
] as const) {
  test(`live: walls that build after the walk started block the player (${variant})`, async () => {
    const settling = variant === 'item models keep settling'
    const stalled = variant !== 'every build settles' && !settling
    const rootLater = variant.startsWith('the scene root mounts')
    const site = SiteNode.parse({ id: 'site_late', children: ['building_late'] })
    const building = BuildingNode.parse({
      id: 'building_late',
      parentId: site.id,
      children: ['level_late'],
    })
    const level = LevelNode.parse({ id: 'level_late', parentId: building.id, height: 3 })
    const wall = WallNode.parse({ parentId: level.id, start: [1, -2], end: [1, 2], height: 3 })
    // Nothing builds a ceiling in this test, so it stays pending for good.
    const ceiling = CeilingNode.parse({
      parentId: level.id,
      polygon: [
        [-3, -3],
        [-2, -3],
        [-2, -2],
      ],
    })
    // Items hold their dirty mark until their model loads; these load one after another.
    const items = Array.from({ length: settling ? 12 : 0 }, (_, index) =>
      ItemNode.parse({
        parentId: level.id,
        position: [-2, 0, index - 6],
        asset: { id: 'chair', name: 'Chair', category: 'seating', thumbnail: '', src: '/c.glb' },
      }),
    )
    level.children = [wall.id, ...(stalled ? [ceiling.id] : []), ...items.map((item) => item.id)]
    const mountGraph = () => {
      for (const node of [site, building, level]) registerObject(node)
    }
    let now = 0
    spyOn(performance, 'now').mockImplementation(() => now)
    registerStructure('wall')
    const camera = await mountWalk('live', true, {}, () => {
      const nodes = [site, building, level, wall, ...(stalled ? [ceiling] : []), ...items]
      useScene
        .getState()
        .setScene(Object.fromEntries(nodes.map((node) => [node.id, node])), [site.id])
      if (!rootLater) mountGraph()
    })
    const buildWall = async () => {
      const view = await mountStructure([], renderPlugin.nodes!)
      afterUnmount(view.close)
      await view.settle()
      expect(view.compiler.standIns.get(wall.id)?.children).toHaveLength(0)
      expect(useScene.getState().dirtyNodes.has(wall.id)).toBe(false)
    }
    if (rootLater) {
      // Before the graph mounts the count reads 1, the same as the ceiling left pending later.
      expect(pendingSceneBuildCount()).toBe(1)
      mountGraph()
      if (variant === 'the scene root mounts after the walk started') {
        await settle(2)
      } else {
        // No frame sees the graph before the wall is built: the count goes from 1 to 1.
        await buildWall()
        expect(pendingSceneBuildCount()).toBe(1)
      }
    }
    if (useScene.getState().dirtyNodes.has(wall.id)) {
      expect(pendingSceneBuildCount()).toBe(1 + (stalled ? 1 : 0) + items.length)
      await buildWall()
    }
    await settle(2)
    if (stalled) {
      now += 1500
      await settle(2)
    }
    // A model loads every 400 ms, too soon for the count to stall, and two are still loading
    // as the player walks.
    for (const item of items.slice(0, -2)) {
      now += 400
      useScene.getState().clearDirty(item.id)
      await settle(1)
    }
    expect(pendingSceneBuildCount()).toBe((stalled ? 1 : 0) + (settling ? 2 : 0))
    createWalkthroughInput().setMove(1, 0)
    await frames(90)
    expect(camera.position.x).toBeGreaterThan(0.3)
    expect(camera.position.x).toBeLessThan(0.9)
  })
}

test('live: a stair merged frames after its dirty mark cleared blocks the player', async () => {
  const site = SiteNode.parse({ id: 'site_stairs', children: ['building_stairs'] })
  const building = BuildingNode.parse({
    id: 'building_stairs',
    parentId: site.id,
    children: ['level_stairs'],
  })
  const level = LevelNode.parse({ id: 'level_stairs', parentId: building.id, height: 3 })
  // The stair system clears a stair's dirty mark as it queues the merged body and merges two
  // stairs a frame, so the last of three keeps its placeholder a frame longer. That one runs up
  // beside the player's path: its side, over 2 m high there, stands at x = 1.
  const stairs = [
    [-4, -6],
    [-4, 4],
    [1.5, -2.5],
  ].map(([x, z], index) => ({
    stair: StairNode.parse({
      id: `stair_late_${index}`,
      parentId: level.id,
      children: [`sseg_late_${index}`],
      position: [x, 0, z],
      totalRise: 2.5,
    }),
    segment: StairSegmentNode.parse({ id: `sseg_late_${index}`, parentId: `stair_late_${index}` }),
  }))
  level.children = stairs.map(({ stair }) => stair.id)
  registerStructure('stair')
  const camera = await mountWalk(
    'live',
    true,
    {},
    () => {
      const nodes = [site, building, level, ...stairs.flatMap((s) => [s.stair, s.segment])]
      useScene
        .getState()
        .setScene(Object.fromEntries(nodes.map((node) => [node.id, node])), [site.id])
      for (const node of [site, building, level]) registerObject(node)
      // As the stair renderer mounts a straight stair: the merged body on a placeholder, the
      // flights in a hidden wrapper.
      for (const { stair, segment } of stairs) {
        const placeholder = new BufferGeometry()
        placeholder.setAttribute('position', new Float32BufferAttribute(new Float32Array(9), 3))
        const body = new Mesh(placeholder, new MeshBasicMaterial())
        body.name = 'merged-stair'
        const flight = new Mesh(new BufferGeometry(), new MeshBasicMaterial())
        const wrapper = new Group()
        wrapper.name = 'segments-wrapper'
        wrapper.visible = false
        wrapper.add(flight)
        const group = new Group()
        group.position.set(...stair.position)
        group.add(body, wrapper)
        registerObject(stair, group)
        registerObject(segment, flight)
      }
    },
    <StairSystem />,
  )
  expect(pendingSceneBuildCount()).toBe(0)
  createWalkthroughInput().setMove(1, 0)
  await frames(90)
  expect(camera.position.x).toBeGreaterThan(0.3)
  expect(camera.position.x).toBeLessThan(0.9)
})

test('live touch Interact operates the reticle target exactly once', async () => {
  await mountWalk('live')
  const door = DoorNode.parse({ id: 'door_touch' })
  addNode(door, box([1, 2.5, 0.1], [0, 1.2, -1]))
  await settleDoorEdit()
  expect(useFirstPersonHud.getState().interact).not.toBeNull()
  createWalkthroughInput().requestInteract()
  await frames(1)
  const opened = useInteractive.getState().doorAnimations[door.id]
  expect(opened?.to).toBeGreaterThan(0)
  expect(opened?.persist).toBe(false)
  await frames(20)
  expect(useInteractive.getState().doorAnimations[door.id]).toBe(opened)
  useInteractive.getState().cancelDoorAnimation(door.id)
  useInteractive.getState().setDoorOpenState(door.id, { swingAngle: 1 })
  expect(useFirstPersonHud.getState().canClose).toBe(true)
  createWalkthroughInput().requestClose()
  await frames(1)
  const closed = useInteractive.getState().doorAnimations[door.id]
  expect(closed?.to).toBe(0)
  expect(closed?.persist).toBe(false)
  await frames(20)
  expect(useInteractive.getState().doorAnimations[door.id]).toBe(closed)
  useInteractive.getState().cancelDoorAnimation(door.id)
})

test('baked touch shutters toggle once, clear targeting out of reach and never mount a key prompt', async () => {
  useViewer.getState().setWalkthroughInputMode('touch')
  useViewer.getState().setWalkthroughMode(true)
  const window = box([1, 2.5, 0.1], [0, 1.2, -1])
  window.name = 'touchShutters'
  window.userData = {
    pascalId: 'window_touch_shutters',
    kind: 'window',
    shutters: true,
    shuttersOpen: 0,
    clips: ['window_touch_shutters: shutters'],
  }
  await mountGlb('baked-touch-shutters', [window], {
    name: 'window_touch_shutters: shutters',
    track: 'touchShutters.rotation[y]',
    to: 0.1,
  })
  await settle(1)
  expect(useFirstPersonHud.getState().shuttersInView).toBe(true)
  // Html key prompts require a DOM: this DOM-free fixture also guards their absence.
  const state = () => useInteractive.getState().mechanismParts['window_touch_shutters:shutters']
  expect(state()).toBe(false)
  createWalkthroughInput().requestShutters()
  await frames(1)
  expect(state()).toBe(true)
  await frames(20)
  expect(state()).toBe(true)
  expect(window.rotation.y).toBeGreaterThan(0)
  createWalkthroughInput().requestShutters()
  await frames(1)
  expect(state()).toBe(false)
  window.position.z = -4
  window.updateMatrixWorld(true)
  await settle(1)
  expect(useFirstPersonHud.getState().shuttersInView).toBe(false)
  createWalkthroughInput().requestShutters()
  await frames(1)
  expect(state()).toBe(false)
  await act(async () => useViewer.getState().setWalkthroughMode(false))
  expect(useFirstPersonHud.getState().shuttersInView).toBe(false)
})

test('baked touch Interact reaches GlbScene activation and publishes its target to the shared HUD', async () => {
  useViewer.getState().setWalkthroughInputMode('touch')
  useViewer.getState().setWalkthroughMode(true)
  const door = box([1, 2.5, 0.1], [0, 1.2, -1])
  door.name = 'touchDoor'
  door.userData = {
    pascalId: 'door_touch_baked',
    kind: 'door',
    label: 'Door',
    openable: true,
    clips: ['Door: open'],
  }
  await mountGlb('baked-touch-activation', [door], {
    name: 'Door: open',
    track: 'touchDoor.rotation[y]',
    to: 1,
  })
  await frames(1)
  expect(useFirstPersonHud.getState().interact).toEqual({ label: 'Door', verb: 'open' })
  createWalkthroughInput().requestInteract()
  await settle(1)
  await frames(20)
  expect(door.rotation.y).toBeGreaterThan(0)
  expect(useFirstPersonHud.getState().interact?.verb).toBe('close')
})

for (const mode of ['touch', 'desktop'] as const) {
  test(`baked ${mode}: a garage opening remains targeted during and after leaf animation`, async () => {
    useViewer.getState().setWalkthroughInputMode(mode)
    useViewer.getState().setWalkthroughMode(true)
    const door = new Group()
    door.userData = {
      pascalId: 'door_garage_baked',
      kind: 'door',
      label: 'Garage',
      openable: true,
      clips: ['Garage: open'],
    }
    door.position.set(0, 1.2, -1)
    const leaf = box([2, 2.5, 0.1])
    leaf.name = 'garageLeaf'
    door.add(leaf)
    const { camera, scene } = await mountGlb(`garage-activation-${mode}`, [door], {
      name: 'Garage: open',
      track: 'garageLeaf.position[y]',
      to: 3,
    })
    const press = async () => {
      await act(async () => {
        if (mode === 'touch') createWalkthroughInput().requestInteract()
        else window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'e' }))
        await frames(1)
      })
    }
    await frames(1)
    expect(useFirstPersonHud.getState().interact?.verb).toBe('open')
    await press()
    await frames(30)
    expect(leaf.position.y).toBeGreaterThan(1.3)
    expect(useFirstPersonHud.getState().interact?.verb).toBe('close')
    await press()
    await frames(40)
    expect(leaf.position.y).toBeCloseTo(0)
    await press()
    await frames(80)
    expect(leaf.position.y).toBeCloseTo(3)
    expect(useFirstPersonHud.getState().interact?.verb).toBe('close')
    // A nearer wall still blocks activation of the stationary opening.
    const blocker = box([2, 3, 0.1], [0, 1.2, -0.5])
    scene.add(blocker)
    await frames(1)
    expect(useFirstPersonHud.getState().interact).toBeNull()
    scene.remove(blocker)
    await frames(1)
    expect(useFirstPersonHud.getState().interact?.verb).toBe('close')
    await press()
    await frames(80)
    expect(leaf.position.y).toBeCloseTo(0)
    camera.rotation.y = Math.PI
    camera.updateMatrixWorld(true)
    await frames(1)
    expect(useFirstPersonHud.getState().interact).toBeNull()
    camera.rotation.y = 0
    camera.position.z = 10
    camera.updateMatrixWorld(true)
    await frames(1)
    expect(useFirstPersonHud.getState().interact).toBeNull()
  })

  test(`live ${mode}: a garage opening remains targeted when the leaf leaves the ray`, async () => {
    await mountWalk('live', mode === 'touch')
    const door = DoorNode.parse({ id: 'door_garage_live', doorType: 'garage-sectional' })
    const object = new Group()
    object.position.set(0, 1.2, -1)
    const leaf = box([2, 2.5, 0.1])
    object.add(leaf)
    addNode(door, object)
    await settleDoorEdit()
    expect(useFirstPersonHud.getState().interact?.verb).toBe('open')
    if (mode === 'touch') createWalkthroughInput().requestInteract()
    else key('KeyE')
    await frames(1)
    expect(useInteractive.getState().doorAnimations[door.id]?.to).toBeGreaterThan(0)
    // The controller fixture has no door renderer/system; publish its in-flight pose.
    useInteractive.getState().setDoorOpenState(door.id, { operationState: 0.7 })
    leaf.position.y = 3
    await frames(2)
    expect(useFirstPersonHud.getState().interact?.verb).toBe('close')
    if (mode === 'touch') createWalkthroughInput().requestInteract()
    else key('KeyE')
    await frames(1)
    expect(useInteractive.getState().doorAnimations[door.id]?.to).toBe(0)
  })
}

test('baked family isolation uses the supplied graph without hydrating useScene and restores the same merge', async () => {
  const viewer = useViewer.getState()
  nodeRegistry._register({
    kind: 'beam',
    schemaVersion: 2,
    elementBase: true,
    capabilities: {},
    extensions: { 'pascal:viewer': { family: 'structure' } },
  } as never)
  nodeRegistry._register({
    kind: 'pipe-segment',
    elementBase: true,
    schemaVersion: 4,
    capabilities: {},
    extensions: { 'pascal:viewer': { family: 'plumbing' } },
  } as never)
  nodeRegistry._register({
    kind: 'level',
    schemaVersion: 1,
    capabilities: {},
    extensions: { 'pascal:viewer': { family: null } },
  } as never)
  window.location.search = '?occlusion=0'
  const scene = new Group()
  const level = new Group()
  level.userData = { kind: 'level', pascalId: 'level_xray' }
  scene.add(level)
  const material = new MeshBasicMaterial()
  const beam = new Mesh(new BoxGeometry(), material)
  beam.userData = { kind: 'beam', pascalId: 'beam_xray' }
  const pipe = new Mesh(new BoxGeometry(), material)
  pipe.userData = { kind: 'pipe-segment', pascalId: 'pipe_xray' }
  const tree = new Group()
  tree.userData = { kind: 'trees:tree', pascalId: 'tree_xray' }
  const foliage = new Mesh(new BoxGeometry(), material)
  tree.add(foliage)
  const annotation = new Mesh(new BoxGeometry(), material)
  annotation.userData = { kind: 'measurement', pascalId: 'annotation_xray' }
  nodeRegistry._register({
    kind: 'measurement',
    schemaVersion: 1,
    capabilities: {},
    extensions: { 'pascal:viewer': { family: null } },
  } as never)
  level.add(beam, pipe, tree, annotation)
  const nodes = Object.fromEntries(
    [level, beam, pipe, tree, annotation].map((object) => [
      object.userData.pascalId,
      { id: object.userData.pascalId, type: object.userData.kind },
    ]),
  ) as never
  seedGltf('baked-family-isolation', scene)
  useScene.setState({ nodes: {}, rootNodeIds: [] })
  afterUnmount(() => useViewer.setState(viewer, true))
  await render(<GlbScene url="baked-family-isolation" sceneNodes={nodes} />)
  await frames(1)
  const batch = level.children.find((object) => object.userData.glbBatch)!
  expect(batch).toBeDefined()
  expect(beam.layers.isEnabled(0)).toBe(false)
  expect(pipe.layers.isEnabled(0)).toBe(false)
  await act(async () => useViewer.getState().setXrayFamily('plumbing'))
  await frames(1)
  expect(batch.layers.isEnabled(0)).toBe(false)
  expect(beam.layers.isEnabled(0)).toBe(false)
  expect(pipe.layers.isEnabled(0)).toBe(true)
  expect(useScene.getState().nodes).toEqual({})
  await act(async () => useViewer.getState().setXrayFamily('walls'))
  await frames(1)
  expect(foliage.layers.isEnabled(0)).toBe(false)
  expect(annotation.layers.isEnabled(0)).toBe(true)
  await act(async () => useViewer.getState().setXrayFamily('other'))
  await frames(1)
  expect(foliage.layers.isEnabled(0)).toBe(true)
  expect(beam.layers.isEnabled(0)).toBe(false)
  expect(annotation.layers.isEnabled(0)).toBe(true)
  await act(async () => useViewer.getState().setWalkthroughMode(true))
  await frames(1)
  expect(batch.layers.isEnabled(0)).toBe(true)
  expect(pipe.layers.isEnabled(0)).toBe(false)
  await act(async () => {
    useViewer.getState().setWalkthroughMode(false)
    useViewer.getState().setXrayFamily(null)
  })
  await frames(1)
  expect(level.children.find((object) => object.userData.glbBatch)).toBe(batch)
  expect(batch.layers.isEnabled(0)).toBe(true)
  expect(beam.layers.isEnabled(0)).toBe(false)
})

for (const kind of ['live', 'baked'] as const) {
  for (const speeds of [undefined, { walk: 1.8, run: 2.8 }, { run: 3.2 }]) {
    for (const running of [false, true]) {
      test(`${kind}: ${JSON.stringify(speeds) ?? 'default'} speeds cover the expected metres in one second (${running ? 'run' : 'walk'})`, async () => {
        const camera = await mountWalk(kind, false, { speeds })
        await frames(120)
        const press = (code: string) => {
          key(code)
          window.dispatchEvent(Object.assign(new Event('keydown'), { code, key: code }))
        }
        press('KeyW')
        if (running) press('ShiftLeft')
        await frames(60) // Reach steady velocity before measuring a fixed one-second interval.
        const start = camera.position.clone()
        await frames(60)
        expect(camera.position.distanceTo(start)).toBeCloseTo(
          running ? (speeds?.run ?? 5) : (speeds?.walk ?? 2),
          2,
        )
      })
    }
  }
}

test('live: distant identification has a kind, prompt and distance, never activates, and clears outside seeDistance', async () => {
  const camera = await mountWalk('live', true, { seeDistance: 6 })
  const door = DoorNode.parse({ id: 'door_seen' })
  const object = box([1, 2.5, 0.1], [0, 1.2, -4])
  addNode(door, object)
  await settleDoorEdit()
  expect(useFirstPersonHud.getState().interact).toBeNull()
  expect(useFirstPersonHud.getState().seenInteract).toMatchObject({ kind: 'door', verb: 'open' })
  expect(useFirstPersonHud.getState().seenInteract?.distance).toBeCloseTo(3.95)
  createWalkthroughInput().requestInteract()
  await frames(1)
  expect(useInteractive.getState().doorAnimations[door.id]).toBeUndefined()
  object.position.z = -6.1
  await frames(1)
  expect(useFirstPersonHud.getState().seenInteract).toBeNull()
  object.position.z = -1
  await frames(1)
  expect(useFirstPersonHud.getState().interact).not.toBeNull()
  expect(useFirstPersonHud.getState().seenInteract).toBeNull()
  expect(camera.position.z).toBeCloseTo(0)
  await renderer!.update(<LiveWalkthroughController />)
  object.position.z = -10
  await frames(1)
  expect(useFirstPersonHud.getState().seenInteract?.distance).toBeCloseTo(9.95)
  object.position.z = -16.1
  await frames(1)
  expect(useFirstPersonHud.getState().seenInteract).toBeNull()
})

test('live: off-ray items skip child raycasts and distant scans yield to in-reach activation', async () => {
  await mountWalk('live', true, { seeDistance: 12 })
  const item = ItemNode.parse({
    id: 'item_heavy',
    asset: {
      id: 'heavy',
      category: 'furniture',
      name: 'Heavy',
      src: '/heavy.glb',
      thumbnail: '/heavy.png',
      interactive: { controls: [{ kind: 'toggle' }] },
    },
  })
  const root = new Group()
  const child = box([1, 2.5, 0.1])
  root.add(child)
  let calls = 0
  child.raycast = (caster, hits) => {
    calls++
    Mesh.prototype.raycast.call(child, caster, hits)
  }
  root.position.set(6, 1.2, -6)
  root.updateMatrixWorld(true)
  addNode(item, root)
  await frames(8)
  expect(calls).toBe(0)
  root.position.x = 0
  root.updateMatrixWorld(true)
  await frames(8)
  expect(calls).toBeGreaterThan(0)
  expect(calls).toBeLessThan(8)
  root.position.z = -1
  root.updateMatrixWorld(true)
  await frames(1)
  expect(useFirstPersonHud.getState().interact).not.toBeNull()
})

test('baked: controller seeDistance configures GlbScene, reports distance changes, and never activates a distant target', async () => {
  useViewer.getState().setWalkthroughInputMode('touch')
  useViewer.getState().setWalkthroughMode(true)
  const floor = box([100, 0.1, 100], [0, -0.05, 0])
  floor.userData.kind = 'slab'
  const door = box([1, 2.5, 0.1], [0, 1.2, -4])
  door.name = 'seenDoor'
  door.userData = {
    pascalId: 'door_seen_baked',
    kind: 'door',
    label: 'Door',
    openable: true,
    clips: ['Door: open'],
  }
  const content = (seeDistance?: number) => (
    <>
      <GlbScene url="baked-seen" />
      <GlbWalkthroughController url="baked-seen" seeDistance={seeDistance} />
    </>
  )
  const clip = { name: 'Door: open', track: 'seenDoor.rotation[y]', to: 1 }
  await mountGlb('baked-seen', [floor, door], clip, content(6), 1.65)
  await settle(1)
  await settle(8)
  expect(useFirstPersonHud.getState().interact).toBeNull()
  expect(useFirstPersonHud.getState().seenInteract).toMatchObject({
    kind: 'door',
    label: 'Door',
    verb: 'open',
  })
  expect(useFirstPersonHud.getState().seenInteract?.distance).toBeCloseTo(3.95)
  const input = createWalkthroughInput()
  input.requestInteract()
  await frames(20)
  expect(door.rotation.y).toBe(0)
  input.setMove(0, -1)
  await frames(30)
  expect(useFirstPersonHud.getState().seenInteract?.distance).toBeGreaterThan(4)
  await frames(90)
  expect(useFirstPersonHud.getState().seenInteract).toBeNull()
  input.clear()
  // The omitted option restores the default 16 m identification range.
  await renderer!.update(content())
  await frames(30)
  expect(useFirstPersonHud.getState().seenInteract?.distance).toBeGreaterThan(6)
  input.setMove(0, -1)
  await frames(300)
  expect(useFirstPersonHud.getState().seenInteract).toBeNull()
  input.setMove(0, 1)
  await frames(470)
  input.clear()
  await frames(30)
  expect(useFirstPersonHud.getState().seenInteract).toBeNull()
  expect(useFirstPersonHud.getState().interact).toEqual({ label: 'Door', verb: 'open' })
})

test('seen HUD equality includes kind and distance, and reset clears it', () => {
  const seen = { kind: 'door', label: 'Door', verb: 'open', distance: 4 }
  uiHud.getState().setHud({ seenInteract: seen })
  const before = useFirstPersonHud.getState()
  uiHud.getState().setHud({ seenInteract: { ...seen, distance: 4.009 } })
  expect(useFirstPersonHud.getState()).toBe(before)
  uiHud.getState().setHud({ seenInteract: { ...seen, distance: 5 } })
  expect(useFirstPersonHud.getState().seenInteract?.distance).toBe(5)
  uiHud.getState().reset()
  expect(useFirstPersonHud.getState().seenInteract).toBeNull()
})

test('shutters button and desktop F activate the same toggle and show only usable prompts', async () => {
  // Keep the chrome renderer's module replacement out of the full suite's module cache.
  if (!process.env.WALKTHROUGH_ACTION_FIXTURE) {
    const child = Bun.spawnSync({
      cmd: [
        process.execPath,
        'test',
        '--preload',
        new URL('./__tests__/walkthrough-chrome.tsx', import.meta.url).pathname,
        import.meta.path,
        '--test-name-pattern',
        'shutters button and desktop F',
      ],
      env: { ...process.env, WALKTHROUGH_ACTION_FIXTURE: '1' },
    })
    if (child.exitCode !== 0) throw new Error(child.stderr.toString())
    return
  }
  useViewer.getState().setWalkthroughInputMode('touch')
  useViewer.getState().setWalkthroughMode(true)
  const window = box([1, 2.5, 0.1], [0, 1.2, -1])
  window.name = 'shutterControls'
  window.userData = {
    pascalId: 'window_controls',
    kind: 'window',
    shutters: true,
    shuttersOpen: 0,
    clips: ['window_controls: shutters'],
  }
  await mountGlb(
    'shutter-controls',
    [window],
    { name: 'window_controls: shutters', track: 'shutterControls.rotation[y]', to: 0.1 },
    <>
      <GlbScene url="shutter-controls" />
      <WalkthroughTouchControls />
    </>,
  )
  const buttons = () => renderer!.scene.findAllByType('button')
  const shuttersButton = () =>
    buttons().find((button) => button.props['data-walkthrough-shutters'] === '')
  const prompts = () => renderer!.scene.findAll((node) => !!node.props.userData?.html)
  const state = () => useInteractive.getState().mechanismParts['window_controls:shutters']
  const pointer = { pointerId: 1, preventDefault() {}, currentTarget: { setPointerCapture() {} } }
  await settle(1)
  expect(shuttersButton()).toBeDefined()
  expect(prompts()).toHaveLength(0)
  await renderer!.fireEvent(shuttersButton()!, 'pointerDown', pointer)
  await renderer!.fireEvent(shuttersButton()!, 'pointerDown', pointer)
  await settle(1)
  expect(state()).toBe(true)
  await frames(10)
  expect(state()).toBe(true)
  await renderer!.fireEvent(
    renderer!.scene.findByProps({ 'data-walkthrough-touch-controls': '' }),
    'pointerUp',
    pointer,
  )
  await renderer!.fireEvent(shuttersButton()!, 'pointerDown', pointer)
  await settle(1)
  expect(state()).toBe(false)
  window.position.z = -4
  window.updateMatrixWorld(true)
  await settle(1)
  expect(shuttersButton()).toBeUndefined()
  await act(async () => useViewer.getState().setWalkthroughInputMode('desktop'))
  window.position.z = -1
  window.updateMatrixWorld(true)
  await settle(1)
  expect(buttons()).toHaveLength(0)
  expect(prompts()).toHaveLength(1)
  expect(prompts()[0]!.props.userData.html).toMatch(/<kbd[^>]*>F<\/kbd>/)
  const pressF = (repeat = false) =>
    globalThis.window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'f', repeat }))
  pressF()
  expect(state()).toBe(true)
  pressF(true)
  expect(state()).toBe(true)
  pressF()
  expect(state()).toBe(false)
  createWalkthroughInput().requestShutters()
  await settle(1)
  expect(state()).toBe(false)
  await act(async () => useViewer.getState().setWalkthroughInputMode('touch'))
  await settle(1)
  expect(prompts()).toHaveLength(0)
})

/** The test renderer steps frames without moving their clock. */
function FrameClock() {
  useFrame(({ clock }, delta) => {
    clock.elapsedTime += delta
  }, -10)
  return null
}

/** Walks at z = `toward` from the origin, in the lane at x. Returns how far the walker came. */
async function walkLane(camera: PerspectiveCamera, x: number, toward = -2) {
  emitter.emit('camera-controls:apply-pose', {
    position: [x, 1.65, 0],
    target: [x, 1.65, toward],
    projection: 'perspective',
  })
  await frames(4)
  createWalkthroughInput().setMove(0, 1)
  await frames(90)
  createWalkthroughInput().setMove(0, 0)
  return camera.position.z
}

const BUILDING = 'building_storey'
const LEVEL = 'level_storey'

/** Puts `children` in the scene, in one building on one level. Returns what replaces them later. */
function setStorey(children: AnyNode[]) {
  const childIds = (parentId: string) =>
    children.filter((node) => node.parentId === parentId).map((node) => node.id)
  const site = SiteNode.parse({ id: 'site_storey', children: [BUILDING] })
  const level = LevelNode.parse({ id: LEVEL, parentId: BUILDING, height: 3 })
  level.children = childIds(LEVEL) as never
  const building = BuildingNode.parse({
    id: BUILDING,
    parentId: site.id,
    children: [LEVEL, ...childIds(BUILDING)],
  })
  const frame = [site, building, level]
  const place = (nodes: AnyNode[]) => setNodes([...frame, ...nodes])
  place(children)
  for (const node of frame) registerObject(node)
  return place
}

/** A walk among `children`, each of which stands in the scene as the object beside it. */
async function mountStorey(children: [AnyNode, Object3D][], beforeWalk = () => {}) {
  const place = setStorey(children.map(([node]) => node))
  for (const [node, object] of children) {
    object.updateMatrixWorld(true)
    registerObject(node, object)
  }
  return { camera: await mountWalk('live', true, {}, beforeWalk), place }
}

/** A walk on a storey whose walls, doors and windows the compiler draws. */
async function mountCompiledWalk(children: AnyNode[], systems?: ReactNode) {
  const place = setStorey(children)
  const view = await mountStructure([], renderPlugin.nodes!)
  afterUnmount(view.close)
  await view.settle()
  const camera = await mountWalk('live', true, {}, () => {}, systems)
  return {
    camera,
    view,
    place,
    /** Edits the scene and lets the compiler and the colliders follow. */
    async edit(...nodes: AnyNode[]) {
      place(nodes)
      await view.settle()
      await settle(16)
    },
  }
}

test('refreshes walkthrough collider BVH when a wall finishes building after entry while keeping player pose', async () => {
  registerStructure('wall', WallNode)
  const wall = WallNode.parse({
    id: 'wall_live_refresh',
    parentId: LEVEL,
    start: [-4, -1.5],
    end: [4, -1.5],
  })
  const placeholder = new BufferGeometry()
  placeholder.userData.placeholder = true
  placeholder.setAttribute('position', new Float32BufferAttribute(new Float32Array(9), 3))
  const wallMesh = new Mesh(placeholder, new MeshBasicMaterial())
  const { camera } = await mountStorey([[wall, wallMesh]])
  await settle(2)

  const initialPose = camera.position.clone()
  wallMesh.geometry = new BoxGeometry(8, 3, 0.15).translate(0, 1.5, -1.5)
  notifyNodeGeometryRebuilt(wall.id)
  await settle(15)

  // Pose stays anchored through world swap; walking toward -Z now collides with the rebuilt wall at z = -1.5.
  expect(camera.position.distanceTo(initialPose)).toBeLessThan(0.05)
  createWalkthroughInput().setMove(0, 1)
  await frames(120)
  expect(camera.position.z).toBeGreaterThan(-1.45)
})

test('moves operable casement window collider with the compiled window, there and back', async () => {
  const win = WindowNode.parse({
    id: 'window_casement_move',
    parentId: LEVEL,
    windowType: 'casement',
    width: 1.2,
    height: 2.0,
    position: [0, 1.0, -2],
  })
  const { camera, view, edit } = await mountCompiledWalk([win])
  expect(sceneRegistry.nodes.get(win.id)?.children).toHaveLength(0)
  expect(view.compiler.identity.nodes.get(win.id)?.size).toBeGreaterThan(0)
  await edit(WindowNode.parse({ ...win, position: [3, 1.0, -2] }))
  expect(await walkLane(camera, 3)).toBeGreaterThan(-1.9)
  await edit(win)
  expect(await walkLane(camera, 3)).toBeLessThan(-2.3)
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.9)
})

test('animating roller shutter causes zero static BVH rebuilds and defers window collider until completion', async () => {
  registerStructure('column', ColumnNode)
  const col = ColumnNode.parse({ id: 'column_roller_static', parentId: LEVEL, position: [5, 0, 5] })
  const win = WindowNode.parse({
    id: 'window_roller_anim',
    parentId: LEVEL,
    rollerShutter: 'box',
    rollerShutterOpen: 0,
    position: [0, 1.4, -2],
  })
  const colGroup = new Group().add(box([1, 2, 1], [5, 1, 5]))
  const winRoot = new Group().add(box([1.2, 2.0, 0.2]))
  winRoot.position.set(0, 1.0, -2)
  await mountStorey([
    [col, colGroup],
    [win, winRoot],
  ])
  const colBuildSpy = spyOn(colGroup, 'updateWorldMatrix')

  useInteractive.getState().startWindowAnimation(win.id, {
    field: 'rollerShutterOpen',
    from: 0,
    to: 1,
    startedAt: 0,
    durationMs: 1000,
    persist: false,
  })

  // 4 intermediate shutter poses emit pose-only rebuilds -> 0 static BVH rebuilds, deferred opening update
  for (let i = 0; i < 4; i++) {
    notifyNodeGeometryRebuilt(win.id, false, true)
    await settle(4)
  }
  expect(colBuildSpy).toHaveBeenCalledTimes(0)

  // Completing animation clears animation state and settles collider without rebuilding static BVH
  useInteractive.getState().cancelWindowAnimation(win.id, 'rollerShutterOpen')
  emitter.emit('window:animation-completed', { windowId: win.id, field: 'rollerShutterOpen' })
  notifyNodeGeometryRebuilt(win.id, false, true)
  await settle(12)
  expect(colBuildSpy).toHaveBeenCalledTimes(0)
})

test('prunes static collider on registry-only removal without unrelated scene rebuilds', async () => {
  registerStructure('column', ColumnNode)
  const col = ColumnNode.parse({ id: 'column_reg_prune', parentId: LEVEL, position: [0, 0, -2] })
  const { camera } = await mountStorey([[col, new Group().add(box([2, 3, 0.2], [0, 1.5, -2]))]])
  // Confirm blocked before removal
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.8)

  // Remove only from sceneRegistry (as unmount cleanup does), no notifyNodeGeometryRebuilt
  sceneRegistry.nodes.delete(col.id)
  sceneRegistry.byType.column!.delete(col.id)
  await settle(12)
  expect(await walkLane(camera, 0)).toBeLessThan(-2.3)
})

test('moves, hides, and shows a standalone door collider, also when it is published late', async () => {
  const door = DoorNode.parse({
    id: 'door_standalone_move',
    parentId: LEVEL,
    doorType: 'hinged',
    width: 1.0,
    height: 2.1,
    position: [0, 1.05, -2],
  })
  const { camera, view, place, edit } = await mountCompiledWalk([door])
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.8)

  // Moved without a host wall that is built again.
  const moved = DoorNode.parse({ ...door, position: [3, 1.05, -2] })
  await edit(moved)
  expect(await walkLane(camera, 0)).toBeLessThan(-2.3)
  expect(await walkLane(camera, 3)).toBeGreaterThan(-1.8)

  await edit(DoorNode.parse({ ...moved, visible: false }))
  expect(await walkLane(camera, 3)).toBeLessThan(-2.3)

  // The scene shows it frames before the compiler does.
  place([moved])
  await settle(6)
  await view.settle()
  await settle(15)
  expect(await walkLane(camera, 3)).toBeGreaterThan(-1.8)
})

test('restores operable window collider when the compiler publishes it after the scene shows it', async () => {
  const win = WindowNode.parse({
    id: 'window_delayed_vis',
    parentId: LEVEL,
    windowType: 'casement',
    width: 1.2,
    height: 2.0,
    position: [0, 1.0, -2],
  })
  const { camera, view, place, edit } = await mountCompiledWalk([win])
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.85)
  await edit(WindowNode.parse({ ...win, visible: false }))
  expect(await walkLane(camera, 0)).toBeLessThan(-2.3)

  place([win])
  await settle(8)
  await view.settle()
  await settle(15)
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.85)
})

test('compiled walls block the walker, and their door as long as it is closed', async () => {
  const wall = WallNode.parse({
    id: 'wall_compiled',
    parentId: LEVEL,
    start: [-4, -2],
    end: [4, -2],
    height: 3,
    children: ['door_compiled'],
  })
  const door = DoorNode.parse({
    id: 'door_compiled',
    parentId: wall.id,
    wallId: wall.id,
    doorType: 'hinged',
    width: 1.0,
    height: 2.1,
    position: [4, 1.05, 0],
  })
  const { camera, view } = await mountCompiledWalk(
    [wall, door],
    <>
      <FrameClock />
      <DoorAnimationSystem />
    </>,
  )
  const swing = async (from: number, to: number) => {
    const swinging = {
      field: 'swingAngle',
      startedAt: null,
      durationMs: 100,
      persist: false,
    } as const
    useInteractive.getState().startDoorAnimation(door.id, { ...swinging, from, to })
    await frames(12)
    expect(useInteractive.getState().doorAnimations[door.id]).toBeUndefined()
    await view.settle()
    await frames(2)
  }
  for (const { id } of [wall, door]) {
    expect(sceneRegistry.nodes.get(id)?.children).toHaveLength(0)
    expect(view.compiler.identity.nodes.get(id)?.size).toBeGreaterThan(0)
  }
  expect(await walkLane(camera, 2.5)).toBeGreaterThan(-1.8)
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.8)
  await swing(0, Math.PI / 2)
  expect(await walkLane(camera, 0)).toBeLessThan(-2.3)
  // The opening is in the wall, and nowhere else.
  expect(await walkLane(camera, 2.5)).toBeGreaterThan(-1.8)
  await swing(Math.PI / 2, 0)
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.8)
})

test('rebuilds operable window collider when registered root object is replaced at the same world matrix', async () => {
  const win = WindowNode.parse({
    id: 'window_root_swap',
    parentId: LEVEL,
    windowType: 'casement',
    width: 1.2,
    height: 2.0,
    position: [0, 1.0, -2],
  })
  const rootWithPaneAt = (x: number) => new Group().add(box([1.2, 2.0, 0.2], [x, 1.0, -2]))
  const { camera } = await mountStorey([[win, rootWithPaneAt(0)]])
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.85)

  // Replace the registered window root with one at the identical identity world matrix
  sceneRegistry.nodes.set(win.id, rootWithPaneAt(3))
  await settle(15)
  expect(await walkLane(camera, 0)).toBeLessThan(-2.3)
  expect(await walkLane(camera, 3)).toBeGreaterThan(-1.85)
})

test('wakes a sleeping player when a new overlapping collider swaps into the world', async () => {
  registerStructure('column', ColumnNode)
  const col = ColumnNode.parse({
    id: 'column_sleep_wake',
    parentId: LEVEL,
    position: [-0.25, 0, 0],
  })
  const { camera, place } = await mountStorey([])

  // Put BVHEcctrl solidly to sleep (> 10s idle timeout)
  await settle(1400)
  expect(Math.abs(camera.position.x)).toBeLessThan(1e-3)

  // Add overlapping column (x in [-0.45, -0.05]) while player stands idle at x=0 -> must push out immediately to +0.20
  place([col])
  registerObject(col, new Group().add(box([0.4, 3, 0.4], [-0.25, 1.5, 0])))
  await settle(2)
  await frames(20)
  expect(camera.position.x).toBeGreaterThan(0.18)
  expect(camera.position.x).toBeCloseTo(0.2, 2)
})

test('a fence gate is walked into until it is open, and the ground is taken again once', async () => {
  const site = SiteNode.parse({ id: 'site_gate', children: ['level_gate'] })
  const level = LevelNode.parse({ id: 'level_gate', parentId: site.id })
  const fence = FenceNode.parse({
    id: 'fence_walk',
    parentId: level.id,
    start: [-3, -2],
    end: [3, -2],
    children: ['fence-gate_walk'],
  })
  const gate = FenceGateNode.parse({
    id: 'fence-gate_walk',
    parentId: fence.id,
    center: 3,
    width: 1.4,
  })
  const shelf = ShelfNode.parse({ id: 'shelf_gate', parentId: level.id })
  level.children = [fence.id, shelf.id]
  const nodes = [site, level, fence, gate, shelf]
  registerBuiltIn('fence', 'fence-gate', 'shelf')
  const { default: GateSystem } = (await nodeRegistry
    .get('fence-gate')!
    .system!.module()) as unknown as { default: () => null }
  let now = 0
  spyOn(performance, 'now').mockImplementation(() => now)
  let settled = 0
  const onSettled = () => {
    settled += 1
  }
  emitter.on('mechanism:settled', onSettled)
  afterUnmount(() => emitter.off('mechanism:settled', onSettled))
  const camera = await mountWalk(
    'live',
    true,
    {},
    () => {
      useScene
        .getState()
        .setScene(Object.fromEntries(nodes.map((node) => [node.id, node])), [site.id])
      for (const node of nodes) {
        const root = registerObject(node)
        if (node === shelf) {
          root.position.set(8, 0, 8)
          root.updateMatrixWorld(true)
        }
      }
    },
    <>
      <GateSystem />
      <GeometrySystem />
    </>,
  )
  const gateRoot = sceneRegistry.nodes.get(gate.id)!
  expect(gateRoot.children.length).toBeGreaterThan(0)
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.9)

  const taken = spyOn(sceneRegistry.nodes.get(shelf.id)!, 'updateWorldMatrix')
  const swing = async (on: boolean) => {
    settled = 0
    taken.mockClear()
    const poses = new Set<unknown>()
    useInteractive.getState().setMechanism(gate.id, on)
    for (let frame = 0; frame < 60 && !settled; frame++) {
      expect(taken).toHaveBeenCalledTimes(0)
      poses.add(gateRoot.children[0])
      now += 1000 / 60
      await settle(1)
    }
    expect(settled).toBe(1)
    expect(poses.size).toBeGreaterThan(20)
    await settle(16)
    expect(taken.mock.calls.length).toBeGreaterThan(0)
  }
  await swing(true)
  expect(await walkLane(camera, 0)).toBeLessThan(-2.3)
  await swing(false)
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.9)
})

/** A scripted model, drawn as a box between `min` and `max`. */
function scriptSource(min: Vector3Tuple, max: Vector3Tuple) {
  return {
    kind: 'script' as const,
    language: 'three' as const,
    script: 'b'.repeat(64),
    artifact: 'a'.repeat(64),
    manifest: GeometryArtifactManifest.parse({ bounds: { min, max }, triangles: 12 }),
  }
}

/** The frame of an opening with its scripted model in it, or one whose model is still pending. */
function scriptedOpening(width: number, at: Vector3Tuple, settled: boolean) {
  const model = new Group()
  model.userData = { scriptedModel: true, itemModelSettled: settled }
  if (settled) model.add(box([width, 2.1, 0.08]))
  return box([width, 2.1, 0.2], at).add(model)
}

test('moves standalone scripted door collider with its frame while its model artifact is still pending', async () => {
  const door = DoorNode.parse({
    id: 'door_scripted_move',
    parentId: LEVEL,
    doorType: 'hinged',
    width: 1.0,
    height: 2.1,
    position: [0, 1.05, -2],
    source: scriptSource([-0.5, 0, -0.1], [0.5, 2.1, 0.1]),
  })
  const doorMesh = scriptedOpening(1.0, [0, 1.05, -2], false)
  const { camera, place } = await mountStorey([[door, doorMesh]], () =>
    useScene.getState().markDirty(door.id),
  )
  // Closed pending scripted door blocks x=0
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.8)

  // Relocate to x=3 while artifact remains pending (itemModelSettled = false)
  place([DoorNode.parse({ ...door, position: [3, 1.05, -2] })])
  doorMesh.position.set(3, 1.05, -2)
  doorMesh.updateMatrixWorld(true)
  useScene.getState().markDirty(door.id)
  await settle(15)

  // Old x=0 lane is clear and new x=3 lane blocks while still pending
  expect(await walkLane(camera, 0)).toBeLessThan(-2.3)
  expect(await walkLane(camera, 3)).toBeGreaterThan(-1.8)
})

test('updates scripted window collider on structural move while animation is active', async () => {
  const win = WindowNode.parse({
    id: 'window_anim_struct',
    parentId: LEVEL,
    windowType: 'casement',
    width: 1.2,
    height: 2.1,
    position: [0, 1.05, -2],
    source: scriptSource([-0.6, -1.05, -0.1], [0.6, 1.05, 0.1]),
  })
  const winMesh = scriptedOpening(1.2, [0, 1.05, -2], true)
  const { camera, place } = await mountStorey([[win, winMesh]], () =>
    useScene.getState().markDirty(win.id),
  )
  // Initial closed scripted window blocks x=0
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.8)

  // Start an active window animation, then move the scripted window to x=3 (with no animation-completed event)
  useInteractive.getState().startWindowAnimation(win.id, {
    field: 'operationState',
    from: 0,
    to: 0.2,
    startedAt: 0,
    durationMs: 1000,
    persist: false,
  })
  place([WindowNode.parse({ ...win, position: [3, 1.05, -2] })])
  winMesh.position.set(3, 1.05, -2)
  winMesh.updateMatrixWorld(true)
  useScene.getState().markDirty(win.id)
  await settle(15)
  useInteractive.getState().cancelWindowAnimation(win.id, 'operationState')

  // Old x=0 lane is clear even though the structural move happened mid-animation, and new x=3 lane blocks
  expect(await walkLane(camera, 0)).toBeLessThan(-2.3)
  expect(await walkLane(camera, 3)).toBeGreaterThan(-1.8)
})

test('adds, relocates, and hides elevator colliders dynamically after walkthrough entry', async () => {
  registerStructure('elevator', ElevatorNode)
  const upper = LevelNode.parse({ id: 'level_live_elev_1', parentId: BUILDING, level: 1 })
  const { camera, place } = await mountStorey([[upper, new Group()]])
  // 1. Before elevator registration, lane at x=0 passes through z=-2 freely
  expect(await walkLane(camera, 0)).toBeLessThan(-2.3)

  // 2. Register elevator after walkthrough entry at (0, 0, -2) -> shaft blocks player
  const elevator = ElevatorNode.parse({
    id: 'elevator_live_refresh',
    parentId: BUILDING,
    position: [0, 0, -2],
    fromLevelId: LEVEL,
    toLevelId: upper.id,
  })
  const elevatorGroup = new Group()
  elevatorGroup.position.set(0, 0, -2)
  elevatorGroup.updateMatrixWorld(true)
  place([upper, elevator])
  registerObject(elevator, elevatorGroup)
  await settle(15)
  expect(await walkLane(camera, 0)).toBeGreaterThan(-1.4)

  // 3. Relocate elevator to x=6 -> old x=0 lane clears and new x=6 lane blocks
  const relocated = ElevatorNode.parse({ ...elevator, position: [6, 0, -2] })
  elevatorGroup.position.set(6, 0, -2)
  elevatorGroup.updateMatrixWorld(true)
  place([upper, relocated])
  await settle(15)
  expect(await walkLane(camera, 0)).toBeLessThan(-2.3)
  expect(await walkLane(camera, 6)).toBeGreaterThan(-1.4)

  // 4. Hide elevator -> collider clears so x=6 lane passes freely
  place([upper, ElevatorNode.parse({ ...relocated, visible: false })])
  await settle(15)
  expect(await walkLane(camera, 6)).toBeLessThan(-2.3)
})

test('tracks parent transform moves for animating scripted windows and stationary scripted doors', async () => {
  const source = scriptSource([-0.6, -1.05, -0.1], [0.6, 1.05, 0.1])
  const win = WindowNode.parse({
    id: 'window_parent_move',
    parentId: LEVEL,
    windowType: 'casement',
    width: 1.2,
    height: 2.1,
    position: [0, 1.05, -2],
    source,
  })
  const door = DoorNode.parse({
    id: 'door_parent_move',
    parentId: LEVEL,
    doorType: 'hinged',
    width: 1.0,
    height: 2.1,
    position: [0, 1.05, 2],
    source,
  })
  const winMesh = scriptedOpening(1.2, [0, 1.05, -2], true)
  const doorMesh = scriptedOpening(1.0, [0, 1.05, 2], true)
  const parents = [new Group().add(winMesh), new Group().add(doorMesh)]
  const { camera } = await mountStorey([
    [win, winMesh],
    [door, doorMesh],
  ])

  // Start window animation, then move BOTH parent groups from x=0 to x=3 (node stays untouched)
  useInteractive.getState().startWindowAnimation(win.id, {
    field: 'operationState',
    from: 0,
    to: 0.2,
    startedAt: 0,
    durationMs: 2000,
    persist: false,
  })
  for (const parent of parents) {
    parent.position.x = 3
    parent.updateMatrixWorld(true)
  }
  await settle(15)

  // Old x=0 window lane is clear and new x=3 lane blocks (even while animating!)
  expect(await walkLane(camera, 0)).toBeLessThan(-2.3)
  expect(await walkLane(camera, 3)).toBeGreaterThan(-1.8)
  // Old x=0 door lane (z=+2) is clear and new x=3 door lane blocks
  expect(await walkLane(camera, 0, 2)).toBeGreaterThan(2.3)
  expect(await walkLane(camera, 3, 2)).toBeLessThan(1.8)
})

test('elevator targeting preserves one-stop buttons and cab door controls and skips hidden helpers', async () => {
  const building = BuildingNode.parse({
    id: 'building_buttons',
    children: ['level_low', 'level_high'],
  })
  const low = LevelNode.parse({ id: 'level_low', parentId: building.id, level: 0 })
  const high = LevelNode.parse({ id: 'level_high', parentId: building.id, level: 1 })
  const lift = ElevatorNode.parse({
    id: 'elevator_buttons',
    parentId: building.id,
    fromLevelId: low.id,
    toLevelId: high.id,
    disabledLevelIds: [high.id],
  })
  ground()
  const nodes = {
    ...useScene.getState().nodes,
    [building.id]: building,
    [low.id]: low,
    [high.id]: high,
    [lift.id]: lift,
  }
  useScene.setState({ nodes })
  const root = new Group()
  const panel = new Mesh(new BoxGeometry(0.25, 0.25, 0.05))
  panel.position.set(0, 1.65, -0.5)
  root.add(panel)
  root.updateMatrixWorld(true)
  registerObject(lift, root)
  useInteractive.getState().initElevator(lift.id, low.id, 0)
  await mount()
  await act(async () => useViewer.getState().setWalkthroughMode(true))
  await frames(2)
  const aim = (z: number) =>
    emitter.emit('camera-controls:apply-pose', {
      position: [0, 1.65, z],
      target: [0, 1.65, z - 1],
      projection: 'perspective',
    })
  aim(0)
  await act(async () => key('KeyE'))
  expect(useFirstPersonHud.getState().elevatorPicker).toBeNull()
  panel.userData.elevatorButton = { elevatorId: lift.id, kind: 'landing', levelId: low.id }
  await frames(1)
  expect(useFirstPersonHud.getState().interact).toEqual({
    label: 'elevator button',
    verb: 'press',
  })
  useScene.setState({ nodes: { ...nodes, [lift.id]: { ...lift, disabledLevelIds: [] } } })
  await frames(3) // Nothing can be used before the edit has been drawn twice.
  expect(useFirstPersonHud.getState().interact?.prompt).toBe('Choose floor')

  panel.userData.elevatorButton = { elevatorId: lift.id, kind: 'cab', action: 'open-door' }
  aim(0)
  await frames(1)
  expect(useFirstPersonHud.getState().interact).toEqual({ label: 'door button', verb: 'press' })
  await act(async () => key('KeyE'))
  expect(useInteractive.getState().elevators[lift.id]?.phase).toBe('opening')
  expect(useFirstPersonHud.getState().elevatorPicker).toBeNull()
  aim(1.5)
  await frames(1)
  expect(useFirstPersonHud.getState().interact).toBeNull()
  delete panel.userData.elevatorButton
  panel.userData.type = 'ELEVATOR_COLLIDER'
  await frames(1)
  expect(useFirstPersonHud.getState().interact).toBeNull()
  delete panel.userData.type
  const hidden = new Group()
  hidden.visible = false
  root.add(hidden)
  hidden.add(panel)
  await frames(1)
  expect(useFirstPersonHud.getState().interact).toBeNull()
})

test('E opens the cab from a landing and its menu only in the cab, which rides to a linked landing', async () => {
  registerBuiltIn('slab', 'zone')
  const building = BuildingNode.parse({
    id: 'building_lift',
    position: [10, 4, -3],
    children: ['level_lobby', 'level_closed', 'level_suite'],
  })
  const lobby = LevelNode.parse({
    id: 'level_lobby',
    parentId: building.id,
    level: 0,
    name: 'Lobby',
    height: 8,
    baseElevation: 2,
    children: ['slab_lobby', 'zone_lobby'],
  })
  const closed = LevelNode.parse({ id: 'level_closed', parentId: building.id, level: 1, height: 3 })
  const suite = LevelNode.parse({
    id: 'level_suite',
    parentId: building.id,
    level: 12,
    name: '12 • Typical Suite',
    instanceOf: { prototypeLevelId: lobby.id, rotationDeg: 90, mirrorAxis: 'x' },
  })
  const slab = SlabNode.parse({
    id: 'slab_lobby',
    parentId: lobby.id,
    polygon: [
      [4, -2],
      [8, -2],
      [8, 4],
      [4, 4],
    ],
  })
  const zone = ZoneNode.parse({
    id: 'zone_lobby',
    parentId: lobby.id,
    name: 'Reception',
    polygon: [
      [5, 0],
      [7, 0],
      [7, 2],
      [5, 2],
    ],
  })
  const lift = ElevatorNode.parse({
    id: 'elevator_lift',
    name: 'North lift',
    parentId: building.id,
    fromLevelId: lobby.id,
    toLevelId: suite.id,
    disabledLevelIds: [closed.id],
    serviceOnlyLevelIds: [suite.id],
    position: [3, 0, 6],
    rotation: Math.PI / 2,
    shaftDepth: 2,
  })
  const nodes = [building, lobby, closed, suite, slab, zone, lift]
  setNodes(nodes)
  for (const node of nodes) registerObject(node)
  const buildingRoot = sceneRegistry.nodes.get(building.id)!
  const lobbyRoot = sceneRegistry.nodes.get(lobby.id)!
  const liftRoot = sceneRegistry.nodes.get(lift.id)!
  const slabRoot = sceneRegistry.nodes.get(slab.id)!
  buildingRoot.position.set(...building.position)
  lobbyRoot.position.y = 2
  buildingRoot.add(lobbyRoot)
  lobbyRoot.add(slabRoot)
  buildingRoot.add(liftRoot)
  slabRoot.add(new Mesh(new BoxGeometry(4, 0.2, 6).translate(6, -0.1, 1)))
  liftRoot.rotation.y = lift.rotation
  liftRoot.position.set(...lift.position)
  liftRoot.add(new Mesh(new BoxGeometry(1, 2.4, 0.1).translate(0, 3.2, -1.05)))
  buildingRoot.updateWorldMatrix(true, true)
  const lease = acquireWalkColliderCells(undefined)
  afterUnmount(() => lease.release())
  useInteractive.getState().initElevator(lift.id, lobby.id, 2)
  const camera = await mount({ suspendOnUnlock: true })
  await act(async () => useViewer.getState().setWalkthroughMode(true))
  await frames(2)
  emitter.emit('camera-controls:apply-pose', {
    position: [10.5, 7.65, 3],
    target: [13, 7.65, 3],
    projection: 'perspective',
  })
  lock()
  await frames(1)
  expect(useFirstPersonHud.getState().interact?.prompt).toBe('Open elevator')
  const outside = camera.matrixWorld.clone()
  await act(async () => key('KeyE'))
  expect(useFirstPersonHud.getState().elevatorPicker).toBeNull()
  expect(useInteractive.getState().elevators[lift.id]?.phase).toBe('opening')
  await frames(1)
  expect(useFirstPersonHud.getState().interact).toBeNull()
  expect(
    camera.matrixWorld.elements.every((e, i) => Math.abs(e - outside.elements[i]!) < 0.02),
  ).toBe(true)
  // In the cab, looking back out of its doors.
  useInteractive.getState().setElevatorState(lift.id, { phase: 'open', doorOpen: 1 })
  emitter.emit('camera-controls:apply-pose', {
    position: [13, 7.7, 3],
    target: [11, 7.7, 3],
    projection: 'perspective',
  })
  await frames(1)
  expect(useFirstPersonHud.getState().interact?.prompt).toBe('Choose floor')
  await act(async () => key('KeyE'))
  const picker = useFirstPersonHud.getState().elevatorPicker
  expect(picker?.elevatorName).toBe('North lift')
  expect(picker?.currentLevelId).toBe(lobby.id)
  expect(
    picker?.floors.map(({ id, isCurrent, disabled, serviceOnly }) => [
      id,
      isCurrent,
      disabled,
      serviceOnly,
    ]),
  ).toEqual([
    [lobby.id, true, false, false],
    [closed.id, false, true, false],
    [suite.id, false, false, true],
  ])
  expect(documentEvents.pointerLockElement).toBeNull()
  expect(useViewer.getState().walkthroughSuspended).toBe(true)
  const held = camera.position.clone()
  key('KeyW')
  await frames(4)
  expect(camera.position.distanceTo(held)).toBeLessThan(0.001)
  await act(async () => key('Escape'))
  expect(useFirstPersonHud.getState().elevatorPicker).toBeNull()
  expect(useViewer.getState().walkthroughMode).toBe(true)
  expect(useViewer.getState().walkthroughSuspended).toBe(false)
  await act(async () => key('KeyE'))
  expect(useFirstPersonHud.getState().elevatorPicker?.currentLevelId).toBe(lobby.id)
  await act(async () => useFirstPersonHud.getState().requestElevatorTeleport(lift.id, closed.id))
  expect(camera.position.distanceTo(held)).toBeLessThan(0.001)
  expect(useFirstPersonHud.getState().pendingElevatorTeleport).toBeNull()
  await act(async () => key('KeyE'))

  const controller = renderer!.scene.instance.getObjectByName('BVHEcctrl-Model')!.parent!
  const before = controller.position.clone()
  const facing = camera.quaternion.clone()
  await act(async () => useFirstPersonHud.getState().requestElevatorTeleport(lift.id, suite.id))
  // Nothing jumps: the doors have yet to close.
  expect(controller.position.distanceTo(before)).toBeLessThan(0.001)
  for (let i = 0; i < 400 && useFirstPersonHud.getState().pendingElevatorTeleport; i++)
    await frames(1)
  expect(controller.position.x).toBeCloseTo(before.x)
  expect(controller.position.z).toBeCloseTo(before.z)
  expect(controller.position.y - before.y).toBeCloseTo(11, 0)
  expect(camera.quaternion.angleTo(facing)).toBeLessThan(1e-6)
  expect(useInteractive.getState().elevators[lift.id]).toMatchObject({
    currentLevelId: suite.id,
    targetLevelId: null,
    carY: 13,
    phase: 'open',
    doorOpen: 1,
    phaseStartedAt: null,
    queue: [],
    requestedStops: [],
  })
  expect(useFirstPersonHud.getState()).toMatchObject({
    floorLabel: suite.name,
    zoneLabel: 'Reception',
    elevatorPicker: null,
    pendingElevatorTeleport: null,
  })
  expect(useViewer.getState().walkthroughSuspended).toBe(false)
  // The landing's own level, not the one whose floor it is a copy of.
  expect(suite.instanceOf).toBeDefined()
  expect(walkerStatus.levelId).toBe(suite.id)
  await frames(90)
  expect(controller.position.y).toBeGreaterThan(17)
  key('KeyW')
  await frames(90)
  key('KeyW', 'keyup')
  expect(camera.position.x).toBeLessThan(11.4)
  expect(controller.position.y).toBeGreaterThan(17)
})

test('hidden elevator does not ride or carry the player when runtime carY changes', async () => {
  registerStructure('elevator', ElevatorNode)
  const upper = LevelNode.parse({ id: 'level_hidden_ride_1', parentId: BUILDING, level: 1 })
  const elevator = ElevatorNode.parse({
    id: 'elevator_hidden_ride',
    parentId: BUILDING,
    position: [0, 0, 0],
    fromLevelId: LEVEL,
    toLevelId: upper.id,
    visible: false,
  })
  const elevatorGroup = new Group()
  elevatorGroup.visible = false
  useInteractive.getState().initElevator(elevator.id, LEVEL, 0)
  const { camera } = await mountStorey([
    [upper, new Group()],
    [elevator, elevatorGroup],
  ])
  await settle(7)

  const beforeY = camera.position.y
  useInteractive.getState().setElevatorState(elevator.id, { carY: 0.6, phase: 'moving' })
  await settle(15)
  expect(Math.abs(camera.position.y - beforeY)).toBeLessThan(0.05)
})

test('BVHEcctrl forwards collisionPushBackDamping and collisionPushBackThreshold props', async () => {
  const colliders = [box([0.2, 3, 6], [0.1, 1.5, 0]), box([10, 0.2, 10], [0, -0.1, 0])]
  for (const { geometry } of colliders) {
    geometry.computeBoundsTree = computeBoundsTree
    geometry.computeBoundsTree()
  }
  for (const mesh of colliders) mesh.updateMatrixWorld(true)
  /** Where a body that starts 2 cm inside the wall stands one frame later. */
  const pushedTo = async (damping: number, threshold: number) => {
    const body = createRef<BVHEcctrlApi>()
    await render(
      <KeyboardControls map={[]}>
        <BVHEcctrl
          ref={body}
          colliderCapsuleArgs={[0.25, 0.8, 4, 8]}
          colliderMeshes={colliders}
          collisionPushBackDamping={damping}
          collisionPushBackThreshold={threshold}
          delay={0}
          floatHeight={0.2}
          gravity={0}
          position={[-0.23, 0.85, 0]}
        />
      </KeyboardControls>,
    )
    await settle(1)
    const { x } = body.current!.group!.position
    await unmount()
    return x
  }

  // Threshold=0.05 ignores the shallow overlap
  expect(await pushedTo(1, 0.05)).toBeCloseTo(-0.23, 3)
  // Threshold=0.001 + Damping=0.05 separates gently without snapping all the way on frame 1
  const gentleX = await pushedTo(0.05, 0.001)
  expect(gentleX).toBeLessThan(-0.231)
  expect(gentleX).toBeGreaterThan(-0.245)
  // Threshold=0.001 + Damping=1 resolves immediately to -0.249
  expect(await pushedTo(1, 0.001)).toBeCloseTo(-0.249, 3)
})

class AudioMonitor extends WalkthroughAudio {
  override get enabled() {
    return true
  }
  override async setEnabled(on: boolean) {
    if (!on) this.disabled++
  }
  disabled = 0
  frames: WalkthroughAudioFrame[] = []
  override update(frame: WalkthroughAudioFrame) {
    this.frames.push(frame)
  }
}

/** The engine as a cab ride sees it: pages to claim, and budgeted work that only `step` drains. */
async function rideEngine(epochName: string, compiler: object) {
  const { ViewerEngineContext } = await import('./viewer-island')
  const { createLease, Residency } = await import('../../engine/residency')
  const { FrameWorkBudget } = await import('../../engine/frame-work-budget')
  registerBuiltIn('slab', 'zone')
  const epoch = { epoch: epochName, sequence: 1, generation: 1 }
  const residency = new Residency(epoch)
  const budget = new FrameWorkBudget(() => 0)
  afterUnmount(() => {
    budget.dispose()
    residency.dispose()
  })
  const viewRequest = {
    epoch,
    moving: true,
    capture: false,
    pass: 'beauty',
    deadline: 10,
    projection: 'perspective',
    clipping: [0.1, 1000],
    viewMatrix: [],
    projectionMatrix: [],
    viewport: { width: 640, height: 480, dpr: 1 },
  } as const
  const engine = { residency, frameBudget: budget, workBudget: budget, compiler, viewRequest }
  return {
    budget,
    createLease,
    residency,
    async enter(camera: PerspectiveCamera, walkthroughAudio?: WalkthroughAudio) {
      budget.beginFrame(viewRequest)
      await render(
        <ViewerEngineContext.Provider value={engine as never}>
          <LiveWalkthroughController transitMinMs={600} walkthroughAudio={walkthroughAudio} />
        </ViewerEngineContext.Provider>,
        camera,
      )
    },
    async step(count: number, delta?: number) {
      for (let i = 0; i < count; i++)
        await act(async () => {
          budget.beginFrame(viewRequest).drain()
          await frames(1, delta)
        })
    },
    walker: () => renderer!.scene.instance.getObjectByName('BVHEcctrl-Model')!.parent!,
  }
}

test('engine cab holds its doors until page and collision readiness, and returns from a cancelled ride', async () => {
  const building = BuildingNode.parse({ id: 'building_transit' })
  const stops = Array.from({ length: 5 }, (_, i) =>
    LevelNode.parse({
      id: `level_transit_${i}`,
      parentId: building.id,
      height: 4,
      level: i,
      children: [`slab_transit_${i}`],
    }),
  )
  const bottom = stops[0]!
  const top = stops[4]!
  const slabs = stops.map((stop, i) =>
    SlabNode.parse({
      id: `slab_transit_${i}`,
      parentId: stop.id,
      polygon: [
        [-5, -5],
        [5, -5],
        [5, 5],
        [-5, 5],
      ],
    }),
  )
  // Only the manual atrium should stay pinned across the full ride.
  for (const i of [2, 3]) {
    slabs[i]!.holes.push([
      [2, 2],
      [4, 2],
      [4, 4],
      [2, 4],
    ])
    slabs[i]!.holeMetadata.push({ source: i === 2 ? 'manual' : 'elevator' })
  }
  const lift = ElevatorNode.parse({
    id: 'elevator_transit',
    parentId: building.id,
    fromLevelId: bottom.id,
    toLevelId: top.id,
    shaftDepth: 2,
  })
  building.children = [...stops.map((level) => level.id), lift.id]
  const nodes = [building, ...stops, ...slabs, lift]
  setNodes(nodes)
  for (const node of nodes) registerObject(node)
  for (const [i, level] of stops.entries()) {
    const floor = sceneRegistry.nodes.get(level.id)!
    floor.position.y = i * 4
    const slab = sceneRegistry.nodes.get(slabs[i]!.id)!
    slab.add(new Mesh(new BoxGeometry(10, 0.2, 10).translate(0, -0.1, 0)))
    floor.add(slab)
    floor.updateMatrixWorld(true)
  }
  const pages = new Map(
    stops.map((level, i) => [i, { id: i, entries: new Map([['item', { storeyId: level.id }]]) }]),
  )
  const { createLease, enter, residency, step, walker } = await rideEngine('lift', { pages })
  const claims: { ids: readonly (string | number)[]; pin: ReturnType<typeof createLease> }[] = []
  const views: ReturnType<typeof createLease>[] = []
  residency.register({
    prepareMode(mode, pose) {
      expect(mode).toBe('walk')
      expect(pose.viewMatrix[13]).toBeCloseTo(-1.65)
      const lease = createLease(1)
      views.push(lease)
      return lease
    },
    claimResidency(_, ids) {
      const pin = createLease(1)
      if (ids.includes(4)) pin.resolve()
      claims.push({ ids, pin })
      return pin
    },
  })
  const audio = new AudioMonitor()
  useInteractive.getState().initElevator(lift.id, top.id, 16)
  const camera = new PerspectiveCamera(47)
  camera.position.set(0, 17.65, 0)
  useViewer.getState().setWalkthroughMode(true)
  await enter(camera, audio)
  await step(10)
  const player = walker()
  expect(player.position.y).toBeGreaterThan(16)
  const origin = player.position.clone()
  const departure = camera.position.clone()
  const facing = camera.quaternion.clone()
  expect(claims[0]?.ids).toEqual([2, 3, 4])
  const travel = () =>
    act(async () => useFirstPersonHud.getState().requestElevatorTeleport(lift.id, bottom.id))
  await travel()
  expect(claims[0]?.pin.signal.aborted).toBe(true)
  expect(claims.at(-1)?.ids).toEqual([0, 1, 2])
  expect(residency.floorPriority(building.id, 0)).toBe(0)
  expect(residency.floorPriority(building.id, 16)).toBe(2)
  await step(48)
  expect(audio.frames.at(-1)).toMatchObject({
    mode: 'walk',
    inElevator: true,
    elevatorMoving: true,
  })
  // No footsteps on the way.
  expect(walkerStatus.grounded).toBe(false)
  expect(useInteractive.getState().elevators[lift.id]).toMatchObject({ doorOpen: 0, carY: 0 })
  expect(player.position.y).toBeCloseTo(origin.y - 16, 1)
  expect(useFirstPersonHud.getState().pendingElevatorTeleport?.levelId).toBe(bottom.id)
  const cancelled = claims.at(-1)!.pin
  await act(async () => key('Escape'))
  expect(cancelled.signal.aborted).toBe(true)
  expect(views[0]!.signal.aborted).toBe(true)
  expect(useInteractive.getState().elevators[lift.id]).toMatchObject({
    carY: 16,
    phase: 'opening',
  })
  await step(1)
  expect(camera.position.distanceTo(departure)).toBeLessThan(0.06)
  expect(camera.quaternion.angleTo(facing)).toBeLessThan(1e-6)
  expect(residency.floorPriority(building.id, 16)).toBe(0)
  await travel()
  await step(30)
  claims.at(-1)!.pin.resolve()
  await step(20)
  expect(useInteractive.getState().elevators[lift.id]).toMatchObject({ doorOpen: 0, carY: 0 })
  views[1]!.resolve()
  for (let frame = 0; frame < 25 && useFirstPersonHud.getState().pendingElevatorTeleport; frame++)
    await step(1)
  expect(useFirstPersonHud.getState().pendingElevatorTeleport).toBeNull()
  expect(useInteractive.getState().elevators[lift.id]).toMatchObject({
    doorOpen: 1,
    carY: 0,
    currentLevelId: bottom.id,
  })
  expect(camera.position.y).toBeCloseTo(1.67, 1)
  expect(camera.quaternion.angleTo(facing)).toBeLessThan(1e-6)
  expect(views[1]!.signal.aborted).toBe(true)
  await step(1)
  expect(camera.position.y).toBeCloseTo(1.65, 1)
  expect(audio.frames.at(-1)?.elevatorMoving).toBe(false)
  await step(90)
  expect(player.position.y).toBeGreaterThan(0)
  expect(player.position.y).toBeLessThan(2)
  await unmount()
  expect(residency.stats.active).toBe(0)
})

for (const scenario of [5, 23, 25, 'timeout'] as const) {
  const floor = scenario === 'timeout' ? 23 : scenario
  const name = `Floor ${String(floor).padStart(2, '0')}`
  const description =
    scenario === 'timeout'
      ? 'a cab without physical support waits 20 seconds, cancels and restores Floor 00'
      : `Floor 00 → culled ${name} waits for physical support and survives lost visual leases`
  test(description, async () => {
    const building = BuildingNode.parse({ id: 'building_tower' })
    const levels = Array.from({ length: 26 }, (_, i) =>
      LevelNode.parse({
        id: `level_tower_${i}`,
        level: i,
        parentId: building.id,
        name: `Floor ${String(i).padStart(2, '0')}`,
        height: i === 23 ? 8 : 4,
        instanceOf: i === 5 || i === 25 ? { prototypeLevelId: 'level_tower_3' } : undefined,
      }),
    )
    const lobby = levels[0]!
    const target = levels[floor]!
    const baseY = floor * 4 + (floor > 23 ? 4 : 0)
    const lift = ElevatorNode.parse({
      id: 'elevator_tower',
      parentId: building.id,
      fromLevelId: lobby.id,
      toLevelId: levels[25]!.id,
    })
    const spawn = SpawnNode.parse({ id: 'spawn_tower', parentId: lobby.id, position: [0, 0, 0] })
    building.children = [...levels.map((level) => level.id), lift.id]
    const slabs = [lobby, levels[3]!, levels[23]!].map((level) => {
      const slab = SlabNode.parse({
        id: `slab_tower_${level.level}`,
        parentId: level.id,
        polygon: [
          [-6, -6],
          [6, -6],
          [6, 6],
          [-6, 6],
        ],
      })
      level.children.push(slab.id)
      return slab
    })
    lobby.children.push(spawn.id)
    const nodes = [building, ...levels, ...slabs, lift, spawn]
    setNodes(nodes)
    for (const n of nodes) {
      const root = registerObject(n)
      if (n.type === 'level') {
        root.position.y = n.level * 4 + (n.level > 23 ? 4 : 0)
        root.visible = n === lobby
      }
      if (n.type === 'spawn') root.position.set(...n.position)
      if (n.type === 'slab') root.add(new Mesh(new BoxGeometry(12, 0.2, 12).translate(0, -0.1, 0)))
      if (n.parentId) sceneRegistry.nodes.get(n.parentId)!.add(root)
    }
    const pages = new Map([
      [floor, { id: floor, entries: new Map([['item', { storeyId: target.id }]]) }],
    ])
    const worker = Promise.withResolvers<{}>()
    let hold = false
    const workers = { run: () => (hold ? worker.promise : Promise.resolve({})) }
    const { budget, createLease, enter, residency, step, walker } = await rideEngine('tower', {
      pages,
      workers,
    })
    const visual = createLease(1)
    const pin = createLease(1)
    residency.register({
      prepareMode: () => visual,
      claimResidency: () => pin,
    })
    useInteractive.getState().initElevator(lift.id, lobby.id, 0)
    const lease = acquireWalkColliderCells(workers)
    const acquire = spyOn(lease.stream, 'acquireSupport')
    const camera = new PerspectiveCamera(55)
    afterUnmount(() => {
      worker.resolve({})
      lease.release()
    })
    useViewer.getState().enterWalkthrough('walk')
    await enter(camera)
    await step(20)
    const player = walker()
    const start = player.position.clone()
    expect(useFirstPersonHud.getState().floorLabel).toBe('Floor 00')
    hold = true
    await act(async () => useFirstPersonHud.getState().requestElevatorTeleport(lift.id, target.id))
    const ticket = acquire.mock.results[0]!.value
    const prepare = spyOn(ticket, 'prepare')
    if (floor === 5) pin.cancel()
    if (floor === 23) visual.cancel()
    await step(10, 0.05)
    expect(prepare).toHaveBeenCalledTimes(10)
    expect(budget.pending).toBe(1)
    expect(ticket.isReady).toBe(false)
    expect(sceneRegistry.nodes.get(target.id)!.visible).toBe(false)
    expect(useFirstPersonHud.getState().floorLabel).toBe(name)
    expect(useInteractive.getState().elevators[lift.id]).toMatchObject({
      carY: baseY,
      doorOpen: 0,
      transitPrivacy: 1,
      transitTargetLabel: name,
    })
    if (scenario === 'timeout') {
      await step(77, 0.25)
      expect(useFirstPersonHud.getState().pendingElevatorTeleport?.levelId).toBe(target.id)
      await step(1, 0.25)
      expect(useFirstPersonHud.getState().pendingElevatorTeleport).toBeNull()
      await step(1)
      expect(player.position.distanceTo(start)).toBeLessThan(0.03)
      expect(ticket.signal.aborted).toBe(true)
      expect(budget.pending).toBe(0)
      await step(1)
      expect(useFirstPersonHud.getState().floorLabel).toBe('Floor 00')
      return
    }
    if (floor === 23) await step(36, 0.25)
    // The body has gone up with the cab, and stands where it stood in it.
    const standing = start.clone().setY(start.y + baseY)
    expect(player.position.distanceTo(standing)).toBeLessThan(0.03)
    expect(useFirstPersonHud.getState().pendingElevatorTeleport?.levelId).toBe(target.id)
    worker.resolve({})
    await worker.promise
    await step(1)
    expect(ticket.isReady).toBe(true)
    await step(24, 0.1)
    expect(player.position.distanceTo(standing)).toBeLessThan(0.03)
    expect(useInteractive.getState().elevators[lift.id]?.doorOpen).toBe(0)
    for (let frame = 0; frame < 50 && useFirstPersonHud.getState().pendingElevatorTeleport; frame++)
      await step(1)
    expect(player.position.distanceTo(standing)).toBeLessThan(0.03)
    expect(useFirstPersonHud.getState().pendingElevatorTeleport).toBeNull()
    expect(useInteractive.getState().elevators[lift.id]).toMatchObject({
      currentLevelId: target.id,
      carY: baseY,
      doorOpen: 1,
      transitPrivacy: 0,
      transitTargetLabel: null,
    })
    await step(90)
    expect(player.position.y).toBeGreaterThan(baseY)
    expect(player.position.y).toBeLessThan(baseY + 2)
    expect(camera.position.y).toBeCloseTo(player.position.y + 0.45, 5)
    expect(player.position.z).toBeCloseTo(0, 3)
    key('KeyW')
    await step(60)
    key('KeyW', 'keyup')
    expect(player.position.z).toBeLessThan(-1.5)
    expect(player.position.y).toBeGreaterThan(baseY + 0.9)
    expect(budget.pending).toBe(0)
  })
}

test('a drone tells the level it flies on, and has no floor pinned for it', async () => {
  const building = BuildingNode.parse({ id: 'building_drone' })
  const levels = [0, 1].map((level) =>
    LevelNode.parse({ id: `level_drone_${level}`, level, height: 4, parentId: building.id }),
  )
  building.children = levels.map((level) => level.id)
  const site = SiteNode.parse({ id: 'site_drone', children: [building.id] })
  const nodes = [site, building, ...levels]
  setNodes(nodes)
  for (const node of nodes) {
    const object = registerObject(node)
    if (node.type === 'level') object.add(box([10, 0.2, 10]))
  }
  const pinned: string[] = []
  const pin = (name: string) => () => void pinned.push(name)
  const engine = {
    residency: {
      epoch: {},
      setActiveFloorWindow: pin('window'),
      pinFloorPages: pin('pages'),
      clearActiveFloorWindow() {},
    },
  }
  const { WalkFloors } = await import('./first-person/walk-floors')
  const floors = new WalkFloors(engine as never)
  expect(floors.levelIdAt(new Vector3(0, 1.6, 0))).toBe(levels[0]!.id)
  expect(floors.levelIdAt(new Vector3(0, 5.6, 0))).toBe(levels[1]!.id)
  expect(floors.levelIdAt(new Vector3(40, 1.6, 0))).toBeNull()
  expect(pinned).toEqual([])

  const camera = await mount()
  camera.position.set(0, 5.6, 0)
  await enterDrone()
  await frames(12)
  expect(walkerStatus).toMatchObject({ active: false, listening: true, levelId: levels[1]!.id })
  expect(useFirstPersonHud.getState().floorLabel).toBeNull()
  await act(async () => useViewer.getState().setWalkthroughMode(false))
  expect(walkerStatus.levelId).toBeNull()
})

test('walk labels reuse the footprint within 15 cm and refresh immediately across a floor boundary', async () => {
  const { WalkFloors } = await import('./first-person/walk-floors')
  const building = BuildingNode.parse({ id: 'building_labels' })
  const levels = ['Lobby', 'Balcony'].map((name, level) =>
    LevelNode.parse({ id: `level_labels_${level}`, name, level, height: 4, parentId: building.id }),
  )
  building.children = levels.map((level) => level.id)
  setNodes([building, ...levels])
  const root = registerObject(building)
  for (const level of levels) registerObject(level, box([10, 0.2, 10]))
  const check = spyOn(root, 'worldToLocal')
  const floors = new WalkFloors(null)
  const eye = new Vector3(0, 3.49, 0)
  afterUnmount(() => floors.dispose())
  expect(floors.update(eye)).toBe(levels[0]!.id)
  expect(useFirstPersonHud.getState().floorLabel).toBe('Lobby')
  floors.update(eye.setX(0.14))
  expect(check).toHaveBeenCalledTimes(1)
  floors.update(eye.setX(0.16))
  expect(check).toHaveBeenCalledTimes(2)
  expect(floors.update(eye.setY(3.51))).toBe(levels[1]!.id)
  expect(useFirstPersonHud.getState().floorLabel).toBe('Balcony')
  expect(check).toHaveBeenCalledTimes(3)
})

test('live audio reuses one listener frame and silences paused, drone and exit states', async () => {
  const audio = new AudioMonitor()
  ground()
  useViewer.getState().setWalkthroughMode(true)
  const camera = await mount({ walkthroughAudio: audio })
  await frames(4)
  expect(audio.frames.length).toBeGreaterThan(1)
  expect(new Set(audio.frames).size).toBe(1)
  const frame = audio.frames[0]!
  expect(frame.mode).toBe('walk')
  expect(frame.position).toEqual(camera.position)
  expect(frame.coastalProximity).toBe(0)
  await renderer!.update(<LiveWalkthroughController walkthroughAudio={audio} paused />)
  await frames(1)
  expect(frame.mode).toBe('orbit')
  await enterDrone()
  await frames(1)
  expect(frame.mode).toBe('drone')
  await act(async () => useViewer.getState().setWalkthroughMode(false))
  expect(audio.disabled).toBe(1)
})

test('mount, synthetic gestures and session exit cannot start a browser audio context', async () => {
  let contexts = 0
  Object.assign(window, {
    navigator: { userActivation: { isActive: true } },
    AudioContext: class {
      constructor() {
        contexts++
      }
    },
  })
  ground()
  useViewer.getState().setWalkthroughMode(true)
  await mount()
  key('KeyW')
  documentEvents.dispatchEvent(new Event('pointerdown'))
  documentEvents.dispatchEvent(new Event('touchend'))
  await frames(3)
  await act(async () => useViewer.getState().setWalkthroughMode(false))
  expect(contexts).toBe(0)
})

test('M only toggles an unmodified walk shortcut and resumes a trusted unmute without relocking', async () => {
  const { muted, setMuted } = useAudioSettings.getState()
  const audio = new AudioMonitor()
  audio.masterVolume = 0.43
  const enable = spyOn(audio, 'setEnabled')
  const listeners = spyOn(documentEvents, 'addEventListener')
  afterUnmount(() => setMuted(muted))
  setMuted(false)
  ground()
  useViewer.getState().setWalkthroughMode(true)
  await mount({ walkthroughAudio: audio })
  lock()
  await act(async () => key('KeyP'))
  const requests = pointerLockRequests
  // Bun events cannot be trusted. Exercise the registered capture listeners directly
  // with a trusted fixture, then dispatch a real untrusted Event through the target.
  const gesture = (type: 'keydown' | 'click', overrides: Record<string, unknown> = {}) => {
    const event = {
      type,
      code: 'KeyM',
      target: null,
      isTrusted: true,
      preventDefault() {},
      stopPropagation() {},
      ...overrides,
    }
    for (const [name, listener] of listeners.mock.calls) {
      if (name === type && typeof listener === 'function')
        listener.call(documentEvents, event as unknown as Event)
    }
  }
  for (const flag of ['ctrlKey', 'metaKey', 'altKey', 'shiftKey', 'isComposing', 'repeat'])
    gesture('keydown', { [flag]: true })
  gesture('keydown', { target: { isContentEditable: true } })
  expect(useAudioSettings.getState().muted).toBe(false)
  gesture('keydown')
  expect(useAudioSettings.getState().muted).toBe(true)
  expect(audio.masterVolume).toBe(0)
  expect(enable).not.toHaveBeenCalled()
  key('KeyM')
  expect(useAudioSettings.getState().muted).toBe(false)
  expect(enable).not.toHaveBeenCalled()
  setMuted(true)
  gesture('keydown')
  expect(useAudioSettings.getState().muted).toBe(false)
  expect(audio.masterVolume).toBe(0.43)
  expect(enable.mock.calls).toEqual([[true]])
  setMuted(true)
  gesture('click', {
    target: { closest: (selector: string) => selector === '[data-walkthrough-audio-toggle]' },
  })
  expect(enable.mock.calls).toEqual([[true], [true]])
  expect(pointerLockRequests).toBe(requests)
  expect(useViewer.getState().walkthroughSuspended).toBe(true)
  await act(async () => useViewer.getState().setWalkthroughMode(false))
  expect(audio.masterVolume).toBe(0.43)
  expect(enable.mock.calls.at(-1)).toEqual([false])
})
