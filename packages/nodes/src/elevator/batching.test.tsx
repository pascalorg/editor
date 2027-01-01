import { expect, test } from 'bun:test'
import {
  BuildingNode,
  ElevatorNode,
  getElevatorDoorLeafX,
  LevelNode,
  resolveElevatorDimensions,
  resolveElevatorLevels,
  sceneRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import {
  presentLevelsForCapture,
  SCENE_LAYER,
  snapLevelsToTruePositions,
  useViewer,
} from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { Group, Mesh, type Object3D, Raycaster, Vector3 } from 'three'
import { ClippingGroup } from 'three/webgpu'
import { installMountedScene, mount } from '../__tests__/harness'
import { usePartHighlight } from '../shared/part-inspection'
import { ElevatorRenderer } from './renderer'

installMountedScene()

function tower() {
  const building = BuildingNode.parse({ position: [0, 7, 0] })
  const levels = Array.from({ length: 29 }, (_, level) =>
    LevelNode.parse({ level, height: 4, parentId: building.id }),
  )
  const lift = ElevatorNode.parse({
    parentId: building.id,
    shaftStyle: 'glass',
    doorPanelStyle: 'glass-frame',
    fromLevelId: levels[1]!.id,
    toLevelId: levels[27]!.id,
    disabledLevelIds: [levels[2]!.id],
    serviceOnlyLevelIds: [levels[3]!.id],
  })
  building.children = [...levels.map((level) => level.id), lift.id]
  const nodes = Object.fromEntries([building, ...levels, lift].map((node) => [node.id, node]))
  useScene.setState({ nodes })
  useViewer.setState({
    textures: true,
    shading: 'rendered',
    levelMode: 'stacked',
    hideLevelsAboveSelection: false,
    walkthroughMode: false,
  })
  const { entries } = resolveElevatorLevels(lift, nodes)
  expect(entries).toHaveLength(27)
  return { levels, lift, entries }
}

function buttonHit(root: Object3D, ray: Raycaster) {
  return ray.intersectObject(root, true)[0]?.object.userData.elevatorButton ?? null
}

function rayAtButton(root: Object3D, kind: 'landing' | 'cab', id?: string) {
  let anchor: Object3D | undefined
  root.traverse((object) => {
    const data = object.userData.elevatorButton
    if (data?.kind === kind && data.levelId === id) anchor = object
  })
  const direction = kind === 'landing' ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0)
  return new Raycaster(
    anchor!.getWorldPosition(new Vector3()).addScaledVector(direction, -0.5),
    direction,
  )
}

test('27 landings keep batched surfaces, independent buttons and moving leaves at the collider positions', async () => {
  const { lift, entries } = tower()
  const previous = useInteractive.getState().elevators
  const stop = entries[12]!
  useInteractive.getState().initElevator(lift.id, stop.id, stop.baseY)
  const renderer = await mount(
    <group position-y={7}>
      <ElevatorRenderer node={lift} />
    </group>,
  )
  try {
    const root = sceneRegistry.nodes.get(lift.id)!
    const dimensions = resolveElevatorDimensions(lift)
    const meshes = () => {
      const result: Mesh[] = []
      root.traverse((child) => {
        if (child instanceof Mesh) result.push(child)
      })
      return result
    }
    const shaft = meshes().find((mesh) => mesh.userData.slotId === 'shaft')!
    expect(shaft.castShadow).toBe(true)
    const shaftHit = new Raycaster(
      new Vector3(0, stop.baseY + 8, 3),
      new Vector3(0, 0, -1),
    ).intersectObject(root, true)[0]!
    expect(shaftHit.object.userData.slotId).toBe('glass')
    expect(root.getObjectById(shaftHit.object.id)).toBe(shaftHit.object)
    const geometry = shaft.geometry
    expect(meshes().length).toBeLessThanOrEqual(25)
    await renderer.advanceFrames(1, 1 / 60)
    renderer.scene.instance.updateMatrixWorld(true)
    for (const index of [0, 1, 2, 12, 26]) {
      const id = entries[index]!.id
      for (const kind of ['landing', 'cab'] as const) {
        const ray = rayAtButton(root, kind, id)
        expect(buttonHit(root, ray)).toMatchObject({
          elevatorId: lift.id,
          kind,
          levelId: id,
          disabled: index === 1 || (kind === 'landing' && index === 2),
        })
      }
    }
    expect(buttonHit(root, rayAtButton(root, 'cab'))?.action).toBe('open-door')
    const doorRay = (baseY: number) =>
      new Raycaster(new Vector3(0.1, baseY + 8, -3), new Vector3(0, 0, 1))
    for (const amount of [0, 0.3, 1]) {
      await act(async () => {
        useInteractive
          .getState()
          .setElevatorState(lift.id, { doorOpen: amount, queue: [entries[20]!.id] })
      })
      await renderer.advanceFrames(1, 1 / 60)
      renderer.scene.instance.updateMatrixWorld(true)
      expect(meshes().length).toBeLessThanOrEqual(25)
      expect(shaft.geometry).toBe(geometry)
      for (const kind of ['landing', 'cab']) {
        const door = root.getObjectByName(`${kind}-door-right`)!
        expect(door.position.x).toBeCloseTo(
          getElevatorDoorLeafX('right', dimensions.doorWidth, amount, lift.doorStyle),
        )
        expect(door.getWorldPosition(new Vector3()).y).toBeCloseTo(
          7 + stop.baseY + dimensions.doorHeight / 2,
        )
        expect(doorRay(stop.baseY).intersectObject(door, true).length > 0).toBe(amount === 0)
      }
      const hits = doorRay(entries[26]!.baseY).intersectObject(root, true)
      expect(hits[0]!.object.userData.slotId).toBe('glass')
    }
    const closed = root.getObjectByName('closed-landings')!
    const doorBatch = closed.children.find((mesh) => mesh.userData.slotId === 'doors') as Mesh
    await act(async () => {
      usePartHighlight.setState({ active: { owner: Symbol(), nodeId: lift.id, part: 'doors' } })
    })
    const highlight = root.getObjectByName('part-inspection')!
    const overlay = highlight.children.find(
      (child) => (child as Mesh).geometry === doorBatch.geometry,
    ) as Mesh
    expect(overlay).toBeDefined()
    const oldGeometry = doorBatch.geometry
    const next = entries[20]!
    await act(async () => {
      useInteractive
        .getState()
        .setElevatorState(lift.id, { carY: next.baseY, currentLevelId: next.id, doorOpen: 1 })
    })
    await renderer.advanceFrames(1, 1 / 60)
    renderer.scene.instance.updateMatrixWorld(true)
    expect(root.getObjectByName('elevator-cab')!.position.y).toBe(next.baseY)
    expect(doorBatch.geometry).not.toBe(oldGeometry)
    expect(overlay.geometry === doorBatch.geometry).toBe(true)
    expect(doorRay(stop.baseY).intersectObject(closed, true).length).toBeGreaterThan(0)
    expect(doorRay(next.baseY).intersectObject(closed, true)).toHaveLength(0)
  } finally {
    await renderer.unmount()
    useInteractive.setState({ elevators: previous })
    usePartHighlight.setState({ active: null })
  }
})

test('solo and hide-above slice world Y, including picks and temporary capture overrides', async () => {
  const { lift, levels } = tower()
  const renderer = await mount(
    <group position-y={7}>
      <ElevatorRenderer node={lift} />
    </group>,
  )
  try {
    const root = sceneRegistry.nodes.get(lift.id)!
    const clip = root.userData.transversalClipGroup as ClippingGroup
    expect(clip).toBeInstanceOf(ClippingGroup)
    const planes = () => clip.clippingPlanes.map((plane) => plane.constant)
    const set = async (
      levelMode: 'solo' | 'stacked' | 'exploded',
      level: number,
      hideLevelsAboveSelection = false,
      walkthroughMode = false,
    ) => {
      await act(async () => {
        useViewer.setState({
          levelMode,
          hideLevelsAboveSelection,
          walkthroughMode,
          selection: { ...useViewer.getState().selection, levelId: levels[level]!.id },
        })
      })
      renderer.scene.instance.updateMatrixWorld(true)
    }
    expect(planes()).toEqual([1e6, 1e6])
    await set('solo', 12)
    expect(root.visible).toBe(true)
    expect(clip.enabled).toBe(true)
    expect(clip.clipShadows).toBe(false)
    expect(clip.layers.mask).toBe(-1)
    expect(planes()).toEqual([59, -55])
    const pick = (index: number) => buttonHit(root, rayAtButton(root, 'landing', levels[index]!.id))
    expect(pick(12)?.levelId).toBe(levels[12]!.id)
    expect(pick(11)).toBeNull()
    expect(pick(13)).toBeNull()
    const restore = snapLevelsToTruePositions()
    expect(planes()).toEqual([1e6, 1e6])
    restore()
    expect(planes()).toEqual([59, -55])
    await set('stacked', 12, true)
    expect(planes()).toEqual([59, 1e6])
    expect(pick(11)?.levelId).toBe(levels[11]!.id)
    expect(pick(13)).toBeNull()
    sceneRegistry.nodes.set(levels[5]!.id, new Group())
    sceneRegistry.byType.level!.add(levels[5]!.id)
    const end = presentLevelsForCapture({ mode: 'solo', levelId: levels[5]!.id })
    expect(planes()).toEqual([31, -27])
    end()
    expect(planes()).toEqual([59, 1e6])
    await set('solo', 0)
    expect(root.visible).toBe(false)
    await set('solo', 28)
    expect(root.visible).toBe(false)
    for (const mode of ['stacked', 'exploded', 'solo'] as const) {
      await set(mode, 12, mode !== 'stacked', mode === 'solo')
      expect(root.visible).toBe(true)
      expect(clip.enabled).toBe(false)
      expect(planes()).toEqual([1e6, 1e6])
      expect(clip.layers.mask).toBe(1 << SCENE_LAYER)
    }
  } finally {
    await renderer.unmount()
  }
})
