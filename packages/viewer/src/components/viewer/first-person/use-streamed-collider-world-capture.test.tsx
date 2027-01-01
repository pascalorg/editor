import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  BuildingNode,
  ColumnNode,
  DoorNode,
  elementBaseKind,
  LevelNode,
  nodeRegistry,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { createRef } from 'react'
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three'
import { registerCompiledFrameSync } from '../../../lib/compiled-frame-sync'
import { holdLiveFrame } from '../../../lib/live-frame-hold'
import { hasActiveCapturePresentation } from '../../../systems/level/capture-presentation-stack'
import { presentLevelsForCapture } from '../../../systems/level/level-utils'
import { createNearbyMechanisms } from './nearby-mechanisms'
import { useMechanismColliders } from './use-mechanism-colliders'
import { useStreamedColliderWorld } from './use-streamed-collider-world'

const column = ColumnNode.parse({ id: 'column_cap' })
let restoreRegistry: () => void
let stopBuilds: () => void

const show = (...nodes: AnyNode[]) =>
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: nodes.map(({ id }) => id),
  } as never)

function mountTwoStoreyScene() {
  sceneRegistry.clear()
  const buildingNode = BuildingNode.parse({ id: 'building_cap', children: ['level_0', 'level_1'] })
  const level0 = LevelNode.parse({
    id: 'level_0',
    parentId: buildingNode.id,
    level: 0,
    height: 3,
    children: [],
  })
  const level1 = LevelNode.parse({
    id: 'level_1',
    parentId: buildingNode.id,
    level: 1,
    height: 3,
    children: [column.id],
  })
  const upperCol = ColumnNode.parse({ id: column.id, parentId: level1.id, position: [10, 1, 0] })
  show(buildingNode, level0, level1, upperCol)

  const bldgGroup = new Group()
  const lvl0Group = new Group()
  const lvl1Group = new Group()
  lvl1Group.position.set(0, 3, 0)
  const colGroup = new Group()
  colGroup.position.set(10, 1, 0)
  colGroup.add(new Mesh(new BoxGeometry(1, 2, 1), new MeshBasicMaterial()))
  lvl1Group.add(colGroup)
  bldgGroup.add(lvl0Group, lvl1Group)
  bldgGroup.updateMatrixWorld(true)

  sceneRegistry.nodes.set(buildingNode.id, bldgGroup)
  sceneRegistry.byType.building!.add(buildingNode.id)
  sceneRegistry.nodes.set(level0.id, lvl0Group)
  sceneRegistry.byType.level!.add(level0.id)
  sceneRegistry.nodes.set(level1.id, lvl1Group)
  sceneRegistry.byType.level!.add(level1.id)
  sceneRegistry.nodes.set(upperCol.id, colGroup)
  sceneRegistry.byType.column!.add(upperCol.id)

  return { bldgGroup, lvl1Group, colGroup }
}

const FOCUS = new Vector3(0, 1.65, -3)
const focus = () => FOCUS
const onTimeout = () => {}

async function mountWalk() {
  const body = createRef<null>()
  const nearby = createNearbyMechanisms()
  let now!: ReturnType<typeof useStreamedColliderWorld>
  function Walk() {
    const { colliders } = useMechanismColliders({
      active: true,
      engine: null,
      nearby,
      body,
      focus,
    })
    now = useStreamedColliderWorld({
      active: true,
      engine: null,
      body,
      focus,
      isUnplaced: () => false,
      mechanisms: colliders,
      onTimeout,
    })
    return null
  }
  let renderer!: Awaited<ReturnType<typeof create>>
  await act(async () => {
    renderer = await create(<Walk />)
  })
  const pass = (count: number) => act(async () => renderer.advanceFrames(count, 0.016))
  await pass(2)
  return {
    pass,
    unmount: () => act(async () => renderer.unmount()),
    ground: () => now.ground,
  }
}

const hitAtY = (ground: ReturnType<typeof useStreamedColliderWorld>['ground'], y: number) =>
  new Raycaster(new Vector3(10, y, -3), new Vector3(0, 0, 1)).intersectObjects(
    ground.world()?.meshes ?? [],
    false,
  ).length > 0

beforeEach(() => {
  stopBuilds = registerCompiledFrameSync({
    sync() {},
    settle: async () => {},
    pending: () => 0,
  })
  restoreRegistry = nodeRegistry._snapshot()
  for (const kind of ['door', 'column'] as const)
    nodeRegistry._register({
      kind,
      elementBase: Boolean(elementBaseKind(kind)),
      schemaVersion: elementBaseKind(kind)?.version ?? 1,
      category: 'structure',
      capabilities: {},
      extensions: { 'pascal:viewer': { opens: kind === 'door' || undefined } },
    } as unknown as AnyNodeDefinition)
  useScene.setState({ dirtyNodes: new Set() } as never)
})

afterEach(() => {
  stopBuilds()
  sceneRegistry.clear()
  restoreRegistry()
  useScene.setState({ nodes: {}, rootNodeIds: [], dirtyNodes: new Set() } as never)
})

test('starting a walk during a capture hold defers initial collider acquisition until capture restores', async () => {
  const door = DoorNode.parse({ id: 'door_cap', width: 1, height: 2.1 })
  show(door, column)
  const colGroup = new Group()
  colGroup.position.set(10, 8, 0)
  colGroup.add(new Mesh(new BoxGeometry(1, 2, 1), new MeshBasicMaterial()))
  colGroup.updateMatrixWorld(true)
  sceneRegistry.nodes.set(column.id, colGroup)
  sceneRegistry.byType.column!.add(column.id)

  const releaseCapture = holdLiveFrame()
  const { ground, pass, unmount } = await mountWalk()
  try {
    expect(ground().world()).toBeNull()
    expect(ground().isStale()).toBe(true)
    expect(ground().canStep(0.25)).toBe(false)

    colGroup.position.set(10, 3, 0)
    colGroup.updateMatrixWorld(true)
    releaseCapture()
    await pass(4)

    expect(ground().world()).not.toBeNull()
    expect(ground().isStale()).toBe(false)
    expect(ground().canStep(0.25)).toBe(true)
    expect(hitAtY(ground(), 3)).toBe(true)
    expect(hitAtY(ground(), 8)).toBe(false)
  } finally {
    releaseCapture()
    await unmount()
  }
})

test('first-draw loading hold permits initial collider acquisition while keeping stepping gated', async () => {
  mountTwoStoreyScene()
  const releaseFirstDraw = holdLiveFrame(60_000, { firstDraw: true })
  const { ground, pass, unmount } = await mountWalk()
  try {
    expect(ground().world()).not.toBeNull()
    expect(ground().isStale()).toBe(true)
    expect(ground().canStep(0.25)).toBe(false)
    releaseFirstDraw()
    await pass(2)
    expect(ground().isStale()).toBe(false)
    expect(ground().canStep(0.25)).toBe(true)
  } finally {
    releaseFirstDraw()
    await unmount()
  }
})

test('nested capture presentations restore cleanly in both LIFO and out-of-order sequences across hold expiry', async () => {
  for (const order of ['lifo', 'outer-first'] as const) {
    for (const overlapFirstDraw of [false, true]) {
      const { bldgGroup, lvl1Group } = mountTwoStoreyScene()
      const releaseFirstDraw = overlapFirstDraw
        ? holdLiveFrame(60_000, { firstDraw: true })
        : () => {}
      const releaseCapture = holdLiveFrame(25)
      const restoreOuter = presentLevelsForCapture({ mode: 'exploded' })
      const restoreInner = presentLevelsForCapture({ mode: 'exploded' })
      bldgGroup.updateMatrixWorld(true)
      const explodedY = lvl1Group.position.y + 1
      expect(explodedY).toBeGreaterThan(5)

      const { ground, pass, unmount } = await mountWalk()
      try {
        await new Promise((resolve) => setTimeout(resolve, 50))
        await pass(2)
        expect(ground().world()).toBeNull()
        expect(ground().isStale()).toBe(true)
        expect(ground().canStep(0.25)).toBe(false)

        if (order === 'lifo') {
          restoreInner()
          expect(hasActiveCapturePresentation()).toBe(true)
          await pass(2)
          expect(ground().world()).toBeNull()
          restoreOuter()
        } else {
          // Outer released first must NOT unwind early or let inner re-install exploded Y.
          restoreOuter()
          expect(hasActiveCapturePresentation()).toBe(true)
          await pass(2)
          expect(ground().world()).toBeNull()
          restoreInner()
        }
        expect(hasActiveCapturePresentation()).toBe(false)
        bldgGroup.updateMatrixWorld(true)
        releaseCapture()
        releaseFirstDraw()
        await pass(4)

        expect(lvl1Group.position.y).toBe(3)
        expect(ground().world()).not.toBeNull()
        expect(ground().isStale()).toBe(false)
        expect(ground().canStep(0.25)).toBe(true)
        expect(hitAtY(ground(), 4)).toBe(true)
        expect(hitAtY(ground(), explodedY)).toBe(false)
      } finally {
        restoreInner()
        restoreOuter()
        releaseCapture()
        releaseFirstDraw()
        await unmount()
      }
    }
  }
})

test('an initial compiled-frame sync failure in nested presentLevelsForCapture rolls back outer presentation and resyncs compiled frames', () => {
  const { bldgGroup, lvl1Group } = mountTwoStoreyScene()
  let syncedLevel1Y = lvl1Group.position.y
  const stopMirrorSync = registerCompiledFrameSync({
    sync() {
      bldgGroup.updateMatrixWorld(true)
      syncedLevel1Y = lvl1Group.position.y
    },
    settle: async () => {},
    pending: () => 0,
  })
  const restoreOuter = presentLevelsForCapture({ mode: 'exploded' })
  const outerY = lvl1Group.position.y
  expect(outerY).toBeGreaterThan(5)
  expect(syncedLevel1Y).toBe(outerY)

  let failNextSync = true
  const stopThrowingSync = registerCompiledFrameSync({
    sync() {
      if (failNextSync) {
        failNextSync = false
        throw new Error('injected sync failure')
      }
    },
    settle: async () => {},
    pending: () => 0,
  })
  try {
    expect(() => presentLevelsForCapture({ mode: 'exploded' })).toThrow('injected sync failure')
    // Outer presentation stayed intact at its exploded Y, and compiled-frame listeners resynced back to outerY.
    expect(lvl1Group.position.y).toBe(outerY)
    expect(syncedLevel1Y).toBe(outerY)
    expect(hasActiveCapturePresentation()).toBe(true)
  } finally {
    stopThrowingSync()
    restoreOuter()
    stopMirrorSync()
  }
  expect(lvl1Group.position.y).toBe(3)
  expect(syncedLevel1Y).toBe(3)
  expect(hasActiveCapturePresentation()).toBe(false)
})

test('reentrant middle release during inner restoration unwinds in LIFO order without dropping an active outer capture', async () => {
  const { bldgGroup, lvl1Group } = mountTwoStoreyScene()
  const releaseCapture = holdLiveFrame(25)
  const restoreOuter = presentLevelsForCapture({ mode: 'exploded' })
  const explodedY = lvl1Group.position.y
  expect(explodedY).toBeGreaterThan(5)
  const restoreMiddle = presentLevelsForCapture({ mode: 'stacked' })
  const restoreInner = presentLevelsForCapture({ mode: 'exploded' })
  bldgGroup.updateMatrixWorld(true)

  let triggerReentrantRelease = false
  let reentrantCalls = 0
  const stopSync = registerCompiledFrameSync({
    sync() {
      if (triggerReentrantRelease) {
        triggerReentrantRelease = false
        reentrantCalls += 1
        // Release middle while inner's unwind is still running!
        restoreMiddle()
      }
    },
    settle: async () => {},
    pending: () => 0,
  })

  const { ground, pass, unmount } = await mountWalk()
  try {
    await new Promise((resolve) => setTimeout(resolve, 50))
    await pass(2)
    expect(ground().world()).toBeNull()

    triggerReentrantRelease = true
    restoreInner()
    expect(reentrantCalls).toBe(1)
    // Outer capture is STILL active: level stays at outer's explodedY and collider gate stays closed!
    expect(hasActiveCapturePresentation()).toBe(true)
    expect(lvl1Group.position.y).toBe(explodedY)
    await pass(2)
    expect(ground().world()).toBeNull()
    expect(ground().canStep(0.25)).toBe(false)

    // Releasing outer now restores true Y = 3 and installs correct colliders at Y = 4.
    restoreOuter()
    bldgGroup.updateMatrixWorld(true)
    releaseCapture()
    await pass(4)

    expect(hasActiveCapturePresentation()).toBe(false)
    expect(lvl1Group.position.y).toBe(3)
    expect(ground().world()).not.toBeNull()
    expect(ground().isStale()).toBe(false)
    expect(ground().canStep(0.25)).toBe(true)
    expect(hitAtY(ground(), 4)).toBe(true)
    expect(hitAtY(ground(), explodedY + 1)).toBe(false)
  } finally {
    stopSync()
    restoreInner()
    restoreMiddle()
    restoreOuter()
    releaseCapture()
    await unmount()
  }
})

test('reentrant outer release during nested setup never reinstates exploded colliders (success or failure)', async () => {
  for (const throwOnSync of [false, true]) {
    const { bldgGroup, lvl1Group } = mountTwoStoreyScene()
    const releaseCapture = holdLiveFrame(25)
    const restoreOuter = presentLevelsForCapture({ mode: 'exploded' })
    const explodedY = lvl1Group.position.y
    expect(explodedY).toBeGreaterThan(5)

    let armed = true
    const stopSync = registerCompiledFrameSync({
      sync() {
        bldgGroup.updateMatrixWorld(true)
        if (armed) {
          armed = false
          restoreOuter()
          if (throwOnSync) throw new Error('setup sync failed')
        }
      },
      settle: async () => {},
      pending: () => 0,
    })

    const { ground, pass, unmount } = await mountWalk()
    let restoreInner: (() => void) | null = null
    try {
      if (throwOnSync) {
        expect(() => presentLevelsForCapture({ mode: 'stacked' })).toThrow('setup sync failed')
        // Both inner (failed) and outer (reentrantly released) unwound cleanly to Y = 3.
        expect(hasActiveCapturePresentation()).toBe(false)
      } else {
        restoreInner = presentLevelsForCapture({ mode: 'stacked' })
        expect(hasActiveCapturePresentation()).toBe(true)
        await new Promise((resolve) => setTimeout(resolve, 50))
        await pass(2)
        expect(ground().world()).toBeNull()
        restoreInner()
        expect(hasActiveCapturePresentation()).toBe(false)
      }

      bldgGroup.updateMatrixWorld(true)
      releaseCapture()
      await pass(4)

      expect(lvl1Group.position.y).toBe(3)
      expect(ground().world()).not.toBeNull()
      expect(ground().isStale()).toBe(false)
      expect(ground().canStep(0.25)).toBe(true)
      expect(hitAtY(ground(), 4)).toBe(true)
      expect(hitAtY(ground(), explodedY + 1)).toBe(false)
    } finally {
      stopSync()
      restoreInner?.()
      restoreOuter()
      releaseCapture()
      await unmount()
    }
  }
})
