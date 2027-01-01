import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { AnyNode, AnyNodeId } from '@pascal-app/core'
import { getLevelElevations, nodeRegistry, sceneRegistry, useScene } from '@pascal-app/core'
import {
  BATCHED_LAYER,
  hideFromScene,
  presentLevelsForCapture,
  SCENE_LAYER,
  SHADOW_ONLY_LAYER,
} from '@pascal-app/viewer'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { BoxGeometry, Mesh, Object3D, Plane, Vector3 } from 'three'
import { ClippingGroup } from 'three/webgpu'
import { subscribeViewerFrameRequests } from '../../lib/frame-demand'
import useViewer from '../../store/use-viewer'
import { releaseLevel, setHeldLevelY } from './level-hold'
import { LevelSystem } from './level-system'
import {
  isTransversalHiddenByPresentation,
  // The package entry resolves to the built `dist/`; transversal clipping is exercised on source.
  presentLevelsForCapture as presentSourceLevelsForCapture,
  resolveTransversalPresentation,
  StoreyPresentation,
  snapLevelsToTruePositions,
} from './level-utils'
import type { StoreyWorkerFactory } from './storey-slicer'
import { clipStoreyBands, type SliceRequest } from './storey-slicer.worker'

const names = ['cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT'] as const
const saved = new Map<string, PropertyDescriptor | undefined>()
beforeEach(() => {
  for (const key of names) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
  globalThis.cancelAnimationFrame ??= () => {}
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
})
afterEach(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

let previousViewerState = useViewer.getState()

beforeEach(() => {
  previousViewerState = useViewer.getState()
})

function setupLevels(baseElevations: number[], height = 2.5) {
  const buildingId = 'building_base-elevation-system-test'
  const levels = baseElevations.map((baseElevation, level) => ({
    object: 'node',
    id: `level_base-elevation-system-${level}`,
    type: 'level',
    parentId: buildingId,
    visible: true,
    metadata: {},
    children: [],
    level,
    baseElevation,
    height,
  }))
  const building = {
    object: 'node',
    id: buildingId,
    type: 'building',
    parentId: null,
    visible: true,
    metadata: {},
    children: levels.map((level) => level.id),
  }

  const nodes = Object.fromEntries(
    [building, ...levels].map((node) => [node.id, node]),
  ) as unknown as Record<AnyNodeId, AnyNode>
  useScene.setState({ nodes })

  const objects = levels.map((level) => {
    const object = new Object3D()
    object.position.y = -100
    sceneRegistry.nodes.set(level.id, object)
    sceneRegistry.byType.level!.add(level.id)
    return object
  })

  return { building, levels, objects }
}

function hideLevel(levelId: string) {
  const nodes = useScene.getState().nodes
  const level = nodes[levelId as AnyNodeId]!
  useScene.setState({ nodes: { ...nodes, [levelId]: { ...level, visible: false } } })
}

function setLevelMode(
  mode: 'stacked' | 'exploded' | 'solo',
  selectedLevelId: string | null = null,
) {
  useViewer.setState({
    levelMode: mode,
    selection: { ...useViewer.getState().selection, levelId: selectedLevelId },
  })
}

async function updateLevelPresentation(delta: number) {
  const renderer = await create(createElement(LevelSystem))
  try {
    await renderer.advanceFrames(1, delta)
  } finally {
    await renderer.unmount()
  }
}

afterEach(() => {
  sceneRegistry.clear()
  useScene.setState({ nodes: {} as Record<AnyNodeId, AnyNode> })
  useViewer.setState({
    levelMode: previousViewerState.levelMode,
    hideLevelsAboveSelection: false,
    levelsRevealing: [],
    selection: previousViewerState.selection,
  })
})

describe('updateLevelPresentation', () => {
  test('writes offset positions to the registry transform used by floorplan and selection', async () => {
    const { objects } = setupLevels([0, 1.25, 0])
    setLevelMode('stacked')

    await updateLevelPresentation(1 / 12)

    expect(objects.map((object) => object.position.y)).toEqual([0, 3.75, 6.25])
  })

  test('keeps offset-aware positions in exploded and solo modes', async () => {
    const { levels, objects } = setupLevels([1, 0.5])

    setLevelMode('exploded')
    await updateLevelPresentation(1 / 12)
    expect(objects.map((object) => object.position.y)).toEqual([1, 9])

    objects.forEach((object) => {
      object.position.y = -100
    })
    setLevelMode('solo', levels[1]!.id)
    await updateLevelPresentation(1 / 12)
    expect(objects.map((object) => object.position.y)).toEqual([1, 4])
    expect(objects[0]!.visible).toBe(false)
    expect(objects[1]!.visible).toBe(true)
  })

  test('separates floors over multiple frames after idle and returns to exact base heights', async () => {
    const { objects } = setupLevels([1, 0.5])
    setLevelMode('stacked')
    const renderer = await create(createElement(LevelSystem))
    try {
      await renderer.advanceFrames(1, 1 / 60)
      setLevelMode('exploded')
      await renderer.advanceFrames(1, 3)
      expect(objects[1]!.position.y).toBeGreaterThan(4)
      expect(objects[1]!.position.y).toBeLessThan(9)
      await renderer.advanceFrames(60, 1 / 60)
      expect(objects[1]!.position.y).toBe(9)
      setLevelMode('stacked')
      await renderer.advanceFrames(1, 2)
      expect(objects[1]!.position.y).toBeGreaterThan(4)
      await renderer.advanceFrames(60, 1 / 60)
      expect(objects[1]!.position.y).toBe(4)
    } finally {
      await renderer.unmount()
    }
  })

  test('hides a level the author hid, outside solo too', async () => {
    const { levels, objects } = setupLevels([0, 1])
    hideLevel(levels[0]!.id)
    setLevelMode('stacked')

    await updateLevelPresentation(1 / 12)

    expect(objects[0]!.visible).toBe(false)
    expect(objects[1]!.visible).toBe(true)
  })

  test('keeps a level the author hid out of the solo shadow-caster branch', async () => {
    const { levels, objects } = setupLevels([0, 1])
    hideLevel(levels[1]!.id)
    setLevelMode('solo', levels[0]!.id)

    await updateLevelPresentation(1 / 12)

    expect(objects[0]!.visible).toBe(true)
    expect(objects[1]!.visible).toBe(false)
  })
})

describe("the editor's level display", () => {
  test('stacked, hiding every level above the selected one', async () => {
    const { levels, objects } = setupLevels([0, 0, 0])
    setLevelMode('stacked', levels[1]!.id)
    useViewer.setState({ hideLevelsAboveSelection: true })
    await updateLevelPresentation(1 / 12)
    // Stacked positions, no exploded gap.
    expect(objects.map((object) => object.position.y)).toEqual([0, 2.5, 5])
    // Below and the selected level show; the one above casts shadows only.
    expect(objects.map((object) => object.visible)).toEqual([true, true, true])
    expect(objects[2]!.layers.isEnabled(0)).toBe(false)
    expect(objects[0]!.layers.isEnabled(0)).toBe(true)
    expect(objects[1]!.layers.isEnabled(0)).toBe(true)

    // The top level selected: everything shows again.
    setLevelMode('stacked', levels[2]!.id)
    await updateLevelPresentation(1 / 12)
    expect(objects.every((object) => object.visible && object.layers.isEnabled(0))).toBe(true)
  })

  test('decides from the level index alone: the levels above the selected one hide in every building', async () => {
    const level = (id: string, parentId: string, index: number) => ({
      object: 'node',
      id,
      type: 'level',
      parentId,
      visible: true,
      metadata: {},
      children: [],
      level: index,
      height: 2.5,
    })
    const building = (id: string, children: string[]) => ({
      object: 'node',
      id,
      type: 'building',
      parentId: null,
      visible: true,
      metadata: {},
      children,
    })
    const levels = [
      level('level_a_m1', 'building_a', -1),
      level('level_a_g', 'building_a', 0),
      level('level_b_m1', 'building_b', -1),
      level('level_b_g', 'building_b', 0),
    ]
    useScene.setState({
      nodes: Object.fromEntries(
        [
          building('building_a', ['level_a_m1', 'level_a_g']),
          building('building_b', ['level_b_m1', 'level_b_g']),
          ...levels,
        ].map((node) => [node.id, node]),
      ) as unknown as Record<AnyNodeId, AnyNode>,
    })
    const objects = new Map(
      levels.map((entry) => {
        const object = new Object3D()
        sceneRegistry.nodes.set(entry.id, object)
        sceneRegistry.byType.level!.add(entry.id)
        return [entry.id, object] as const
      }),
    )
    // The first house's basement selected: the second house's basement shows as it does, and both
    // ground floors are hidden, whichever house they belong to.
    setLevelMode('stacked', 'level_a_m1')
    useViewer.setState({ hideLevelsAboveSelection: true })
    await updateLevelPresentation(1 / 12)
    const drawn = (id: string) => objects.get(id)!.layers.isEnabled(0)
    expect(['level_a_m1', 'level_a_g', 'level_b_m1', 'level_b_g'].map(drawn)).toEqual([
      true,
      false,
      true,
      false,
    ])
  })

  test('a full-building capture shows the hidden upper levels for its render', async () => {
    const { levels, objects } = setupLevels([0, 0])
    setLevelMode('stacked', levels[0]!.id)
    useViewer.setState({ hideLevelsAboveSelection: true })
    await updateLevelPresentation(1 / 12)
    expect(objects[1]!.layers.isEnabled(0)).toBe(false)
    const restore = snapLevelsToTruePositions()
    expect(objects[1]!.layers.isEnabled(0)).toBe(true)
    restore()
    expect(objects[1]!.layers.isEnabled(0)).toBe(false)
  })
})

describe('a level a construction reveal is playing on', () => {
  test('shows above the selected level while its work plays, and steps aside after', async () => {
    const { levels, objects } = setupLevels([0, 0])
    setLevelMode('stacked', levels[0]!.id)
    useViewer.setState({ hideLevelsAboveSelection: true })
    await updateLevelPresentation(1 / 12)
    expect(objects[1]!.layers.isEnabled(0)).toBe(false)

    useViewer.setState({ levelsRevealing: [levels[1]!.id] })
    await updateLevelPresentation(1 / 12)
    expect(objects[1]!.visible).toBe(true)
    expect(objects[1]!.layers.isEnabled(0)).toBe(true)

    useViewer.setState({ levelsRevealing: [] })
    await updateLevelPresentation(1 / 12)
    expect(objects[1]!.layers.isEnabled(0)).toBe(false)
  })

  test('shows in solo, where every other level is hidden', async () => {
    const { levels, objects } = setupLevels([0, 0])
    setLevelMode('solo', levels[0]!.id)
    useViewer.setState({ levelsRevealing: [levels[1]!.id] })
    await updateLevelPresentation(1 / 12)
    expect(objects.map((object) => object.visible)).toEqual([true, true])
  })

  test('stays hidden when the author hid it', async () => {
    const { levels, objects } = setupLevels([0, 0])
    hideLevel(levels[1]!.id)
    setLevelMode('stacked', levels[0]!.id)
    useViewer.setState({ levelsRevealing: [levels[1]!.id] })
    await updateLevelPresentation(1 / 12)
    expect(objects[1]!.visible).toBe(false)
  })
})

describe('snapLevelsToTruePositions', () => {
  test.each(['missing', 'unmounted', 'unindexed', 'hidden-level', 'hidden-building'])(
    'refuses Solo for a %s floor before changing the live presentation',
    (condition) => {
      const { building, levels, objects } = setupLevels([0.5, 1.25])
      const selected = levels[1]!
      if (condition === 'missing') {
        const nodes = { ...useScene.getState().nodes }
        delete nodes[selected.id as AnyNodeId]
        useScene.setState({ nodes })
      } else if (condition === 'unmounted') sceneRegistry.nodes.delete(selected.id)
      else if (condition === 'unindexed') sceneRegistry.byType.level!.delete(selected.id)
      else hideLevel(condition === 'hidden-level' ? selected.id : building.id)
      const snapshot = () =>
        objects.map((obj) => ({
          y: obj.position.y,
          visible: obj.visible,
          mask: obj.layers.mask,
        }))
      const before = snapshot()
      const graph = useScene.getState().nodes
      const preferences = useViewer.getState()
      expect(() => presentLevelsForCapture({ mode: 'solo', levelId: selected.id })).toThrow()
      expect(snapshot()).toEqual(before)
      expect(useScene.getState().nodes).toBe(graph)
      expect(useViewer.getState()).toBe(preferences)
    },
  )

  test('captures exact Solo and Exploded states, retaining batch masks and restoring live state', () => {
    const { levels, objects } = setupLevels([0.5, 1.25, 0])
    objects[0]!.visible = false
    hideFromScene(objects[1]!, 'shadow-only')
    hideFromScene(objects[2]!, 'isolated')
    const batchSource = new Object3D()
    objects[1]!.add(batchSource)
    hideFromScene(batchSource, 'batched')
    const snapshot = () =>
      objects.map((obj) => ({ y: obj.position.y, visible: obj.visible, mask: obj.layers.mask }))
    const before = snapshot()
    const graph = useScene.getState().nodes
    const preferences = useViewer.getState()
    const batchMask = batchSource.layers.mask
    let restore = presentLevelsForCapture({ mode: 'exploded' })
    expect(objects.map((obj) => obj.position.y)).toEqual([0.5, 9.25, 16.75])
    expect(objects.every((obj) => obj.visible)).toBe(true)
    expect(objects.map((obj) => obj.layers.isEnabled(SCENE_LAYER))).toEqual([true, true, false])
    expect(objects[2]!.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(false)
    expect(batchSource.layers.isEnabled(BATCHED_LAYER)).toBe(true)
    expect(batchSource.layers.isEnabled(SCENE_LAYER)).toBe(false)
    restore()
    expect(snapshot()).toEqual(before)
    expect(batchSource.layers.mask).toBe(batchMask)
    restore = presentLevelsForCapture({ mode: 'solo', levelId: levels[1]!.id })
    expect(objects.map((obj) => obj.position.y)).toEqual([0.5, 4.25, 6.75])
    expect(objects[0]!.visible).toBe(false)
    expect(objects[1]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(objects[2]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
    expect(objects[2]!.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(false)
    restore()
    expect(snapshot()).toEqual(before)
    restore = presentLevelsForCapture({ mode: 'solo', levelId: levels[2]!.id })
    expect(objects[2]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
    restore()
    expect(snapshot()).toEqual(before)
    restore = presentLevelsForCapture({ mode: 'stacked' })
    expect(objects.map((obj) => obj.position.y)).toEqual([0.5, 4.25, 6.75])
    expect(objects.map((obj) => obj.layers.isEnabled(SCENE_LAYER))).toEqual([true, true, false])
    restore()
    expect(snapshot()).toEqual(before)
    expect(batchSource.layers.mask).toBe(batchMask)
    expect(useScene.getState().nodes).toBe(graph)
    expect(useViewer.getState()).toBe(preferences)
  })

  test('bakes offset-aware stacked positions and restores the prior presentation', () => {
    const { objects } = setupLevels([0.5, 1.25])
    objects[0]!.position.y = 10
    objects[0]!.visible = false
    objects[1]!.position.y = 20

    const restore = snapLevelsToTruePositions()

    expect(objects.map((object) => object.position.y)).toEqual([0.5, 4.25])
    expect(objects.map((object) => object.visible)).toEqual([true, true])

    restore()

    expect(objects.map((object) => object.position.y)).toEqual([10, 20])
    expect(objects.map((object) => object.visible)).toEqual([false, true])
  })

  test('leaves a level the author hid hidden, matching the export', () => {
    const { levels, objects } = setupLevels([0.5, 1.25])
    hideLevel(levels[0]!.id)
    objects[0]!.visible = true

    const restore = snapLevelsToTruePositions()

    expect(objects.map((object) => object.visible)).toEqual([false, true])

    restore()

    expect(objects.map((object) => object.visible)).toEqual([true, true])
  })
})

describe('a level held by a construction reveal', () => {
  test('stays at the height the reveal gives it, and eases from there once released', async () => {
    const { levels, objects } = setupLevels([0, 0])
    setLevelMode('stacked')
    await updateLevelPresentation(1 / 12)
    expect(objects.map((object) => object.position.y)).toEqual([0, 2.5])

    setHeldLevelY(levels[1]!.id, 4)
    await updateLevelPresentation(1 / 12)
    expect(objects.map((object) => object.position.y)).toEqual([0, 4])

    releaseLevel(levels[1]!.id)
    await updateLevelPresentation(1 / 60)
    const [, eased] = objects.map((object) => object.position.y)
    expect(eased!).toBeLessThan(4)
    expect(eased!).toBeGreaterThan(2.5)
  })

  test('a level that has just mounted cuts every level to its height, none slides through another', async () => {
    const { levels, objects } = setupLevels([0, 0])
    setLevelMode('stacked')
    await updateLevelPresentation(1 / 12)
    // The ground floor and a roof level stand; a restored floor between them mounts at the origin.
    useViewer.setState({ levelMode: 'stacked' })
    const restored = new Object3D()
    sceneRegistry.nodes.set('level_restored' as AnyNodeId, restored)
    sceneRegistry.byType.level!.add('level_restored' as AnyNodeId)
    const nodes = useScene.getState().nodes
    const upper = nodes[levels[1]!.id as AnyNodeId] as unknown as { level: number }
    useScene.setState({
      nodes: {
        ...nodes,
        [levels[1]!.id]: { ...upper, level: 2 },
        level_restored: {
          ...(nodes[levels[1]!.id as AnyNodeId] as object),
          id: 'level_restored',
          level: 1,
        },
      } as unknown as Record<AnyNodeId, AnyNode>,
    })
    await updateLevelPresentation(1 / 60)
    expect(restored.position.y).toBe(2.5)
    expect(objects[1]!.position.y).toBe(5)
  })
})

describe('transversal item presentation visibility', () => {
  function setupTransversalScene() {
    const buildingId = 'building_transversal-test'
    const lMinus1 = {
      object: 'node',
      id: 'level_t_m1',
      type: 'level',
      parentId: buildingId,
      visible: true,
      metadata: {},
      children: [],
      level: -1,
      baseElevation: -3.6,
      height: 3.6,
    }
    const l0 = {
      object: 'node',
      id: 'level_t_0',
      type: 'level',
      parentId: buildingId,
      visible: true,
      metadata: {},
      children: [],
      level: 0,
      baseElevation: 0,
      height: 3.6,
    }
    const l1 = {
      object: 'node',
      id: 'level_t_1',
      type: 'level',
      parentId: buildingId,
      visible: true,
      metadata: {},
      children: [],
      level: 1,
      baseElevation: 0,
      height: 3.2,
    }
    const roof = {
      object: 'node',
      id: 'level_t_roof',
      type: 'level',
      name: 'Roof',
      parentId: buildingId,
      visible: true,
      metadata: { role: 'roof' },
      children: [],
      level: 2,
      baseElevation: 0,
      height: 0.5,
    }
    const shell = {
      object: 'node',
      id: 'item_t_shell',
      type: 'item',
      parentId: buildingId,
      visible: true,
      metadata: {},
      children: [],
      position: [0, 3.6, 0] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number],
      scale: [1, 1, 1] as [number, number, number],
      transversal: 'envelope' as const,
      asset: {
        id: 'a1',
        category: 'roof',
        name: 'Shell',
        dimensions: [20, 4.0, 20] as [number, number, number],
      },
    }
    const buttress = {
      object: 'node',
      id: 'item_t_buttress',
      type: 'item',
      parentId: buildingId,
      visible: true,
      metadata: {},
      children: [],
      position: [0, -4.0, 0] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number],
      scale: [1, 1, 1] as [number, number, number],
      transversal: 'structure' as const,
      asset: {
        id: 'a2',
        category: 'structure',
        name: 'Buttress',
        dimensions: [10, 4.0, 10] as [number, number, number],
      },
    }
    const shaft = {
      object: 'node',
      id: 'item_t_shaft',
      type: 'item',
      parentId: buildingId,
      visible: true,
      metadata: {},
      children: [],
      position: [0, 0, 0] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number],
      scale: [1, 1, 1] as [number, number, number],
      transversal: 'shaft' as const,
      asset: {
        id: 'a3',
        category: 'chimney',
        name: 'Flue',
        dimensions: [1, 8.0, 1] as [number, number, number],
      },
    }
    const building = {
      object: 'node',
      id: buildingId,
      type: 'building',
      parentId: null,
      visible: true,
      metadata: {},
      position: [0, 36, 0],
      children: [lMinus1.id, l0.id, l1.id, roof.id, shell.id, buttress.id, shaft.id],
    }
    const nodes = Object.fromEntries(
      [building, lMinus1, l0, l1, roof, shell, buttress, shaft].map((n) => [n.id, n]),
    ) as unknown as Record<AnyNodeId, AnyNode>
    useScene.setState({ nodes })
    return { nodes, lMinus1, l0, l1, roof, shell, buttress, shaft }
  }

  test('hides upper envelope shell during Edit hideAbove cutaway and reveals it on Roof / Preview', () => {
    const { nodes, lMinus1, l0, l1, roof, shell, buttress, shaft } = setupTransversalScene()

    // Preview / full house (hideAbove: false): everything visible
    expect(
      isTransversalHiddenByPresentation(shell, nodes, {
        levelMode: 'stacked',
        hideAbove: false,
        selectedLevelId: l0.id,
      }),
    ).toBe(false)

    // Edit cutaway on L-1, L0, L1 (hideAbove: true): shell extends above cut plane → hidden
    expect(
      isTransversalHiddenByPresentation(shell, nodes, {
        levelMode: 'stacked',
        hideAbove: true,
        selectedLevelId: lMinus1.id,
      }),
    ).toBe(true)
    expect(
      isTransversalHiddenByPresentation(shell, nodes, {
        levelMode: 'stacked',
        hideAbove: true,
        selectedLevelId: l0.id,
      }),
    ).toBe(true)
    expect(
      isTransversalHiddenByPresentation(shell, nodes, {
        levelMode: 'stacked',
        hideAbove: true,
        selectedLevelId: l1.id,
      }),
    ).toBe(true)

    // Edit cutaway on Roof (highest level): nothing above is hidden → visible
    expect(
      isTransversalHiddenByPresentation(shell, nodes, {
        levelMode: 'stacked',
        hideAbove: true,
        selectedLevelId: roof.id,
      }),
    ).toBe(false)

    // Lower cliff buttress ([-4, 0]) stays visible beneath L-1, L0, L1, Roof in hideAbove
    expect(
      isTransversalHiddenByPresentation(buttress, nodes, {
        levelMode: 'stacked',
        hideAbove: true,
        selectedLevelId: l0.id,
      }),
    ).toBe(false)

    // Chimney shaft ([0, 8]) hides on L-1 (below its base), stays visible on L0 and L1
    expect(
      isTransversalHiddenByPresentation(shaft, nodes, {
        levelMode: 'stacked',
        hideAbove: true,
        selectedLevelId: lMinus1.id,
      }),
    ).toBe(true)
    expect(
      isTransversalHiddenByPresentation(shaft, nodes, {
        levelMode: 'stacked',
        hideAbove: true,
        selectedLevelId: l0.id,
      }),
    ).toBe(false)

    // Solo mode: hides envelope/structure on occupied floors, shows envelope on Roof, shows shaft only where traversed
    expect(
      isTransversalHiddenByPresentation(shell, nodes, {
        levelMode: 'solo',
        hideAbove: false,
        selectedLevelId: l0.id,
      }),
    ).toBe(true)
    expect(
      isTransversalHiddenByPresentation(shell, nodes, {
        levelMode: 'solo',
        hideAbove: false,
        selectedLevelId: roof.id,
      }),
    ).toBe(false)
    expect(
      isTransversalHiddenByPresentation(shaft, nodes, {
        levelMode: 'solo',
        hideAbove: false,
        selectedLevelId: lMinus1.id,
      }),
    ).toBe(true)
    expect(
      isTransversalHiddenByPresentation(shaft, nodes, {
        levelMode: 'solo',
        hideAbove: false,
        selectedLevelId: l0.id,
      }),
    ).toBe(false)

    // Exploded mode hides all transversals
    expect(
      isTransversalHiddenByPresentation(shell, nodes, {
        levelMode: 'exploded',
        hideAbove: false,
        selectedLevelId: roof.id,
      }),
    ).toBe(true)
  })

  test('snapLevelsToTruePositions and presentLevelsForCapture handle transversal item visibility', () => {
    const { l0, shell } = setupTransversalScene()
    const l0Obj = new Object3D()
    const shellObj = new Object3D()
    shellObj.visible = false
    sceneRegistry.nodes.set(l0.id as AnyNodeId, l0Obj)
    sceneRegistry.byType.level!.add(l0.id as AnyNodeId)
    sceneRegistry.nodes.set(shell.id as AnyNodeId, shellObj)
    sceneRegistry.byType.item!.add(shell.id as AnyNodeId)

    try {
      const restoreSnap = snapLevelsToTruePositions()
      expect(shellObj.visible).toBe(true)
      restoreSnap()
      expect(shellObj.visible).toBe(false)

      shellObj.visible = true
      const restoreSolo = presentLevelsForCapture({ mode: 'solo', levelId: l0.id })
      expect(shellObj.visible).toBe(false)
      restoreSolo()
      expect(shellObj.visible).toBe(true)
    } finally {
      sceneRegistry.nodes.delete(l0.id as AnyNodeId)
      sceneRegistry.byType.level!.delete(l0.id as AnyNodeId)
      sceneRegistry.nodes.delete(shell.id as AnyNodeId)
      sceneRegistry.byType.item!.delete(shell.id as AnyNodeId)
    }
  })

  test('resolveTransversalPresentation slices multi-storey transversals to the selected floor band', () => {
    const { nodes, lMinus1, l0, l1, roof, shell, buttress, shaft } = setupTransversalScene()
    // Building at world Y 36; storeys L-1 [-3.6, 0], L0 [0, 3.6], L1 [3.6, 6.8], Roof [6.8, ...).
    // Shell envelope spans [3.6, 7.6], buttress structure [-4, 0], shaft [0, 8].
    const pres = (
      item: Parameters<typeof resolveTransversalPresentation>[0],
      levelMode: 'stacked' | 'exploded' | 'solo' | 'manual',
      hideAbove: boolean,
      selectedLevelId: string | null,
    ) => resolveTransversalPresentation(item, nodes, { levelMode, hideAbove, selectedLevelId })
    const band = (
      p: ReturnType<typeof resolveTransversalPresentation>,
      minY: number | null,
      maxY: number | null,
    ) => {
      expect(p.visible).toBe(true)
      expect(p.clipBand).not.toBeNull()
      for (const [actual, expected] of [
        [p.clipBand!.minY, minY],
        [p.clipBand!.maxY, maxY],
      ] as const) {
        if (expected === null) expect(actual).toBeNull()
        else expect(actual!).toBeCloseTo(expected, 9)
      }
    }
    const whole = { visible: true, clipBand: null }
    const hidden = { visible: false, clipBand: null }

    expect(pres({ ...shell, transversal: undefined }, 'solo', false, l0.id)).toEqual(whole)
    expect(pres(shell, 'exploded', false, roof.id)).toEqual(hidden)
    expect(pres(shell, 'stacked', false, l0.id)).toEqual(whole)
    expect(pres(shell, 'solo', false, null)).toEqual(whole)

    // Solo: every kind overlapping the storey is clipped to that storey's world band.
    expect(pres(shell, 'solo', false, l0.id)).toEqual(hidden)
    band(pres(shell, 'solo', false, l1.id), 39.6, 42.8)
    band(pres(shell, 'solo', false, roof.id), 42.8, null)
    band(pres(shaft, 'solo', false, l0.id), 36, 39.6)
    expect(pres(shaft, 'solo', false, lMinus1.id)).toEqual(hidden)
    band(pres(buttress, 'solo', false, lMinus1.id), 32.4, 36)
    expect(pres(buttress, 'solo', false, l0.id)).toEqual(hidden)

    // Edit cutaway (hideAbove): items crossing the cut plane are sliced at it, not removed.
    expect(pres(shell, 'stacked', true, l0.id)).toEqual(hidden)
    band(pres(shell, 'stacked', true, l1.id), null, 42.8)
    band(pres(shell, 'manual', true, l1.id), null, 42.8)
    band(pres(shaft, 'stacked', true, l0.id), null, 39.6)
    expect(pres(shaft, 'stacked', true, lMinus1.id)).toEqual(hidden)
    expect(pres(buttress, 'stacked', true, l0.id)).toEqual(whole)
    expect(pres(buttress, 'stacked', true, lMinus1.id)).toEqual(whole)
    expect(pres(shell, 'stacked', true, roof.id)).toEqual(whole)
  })

  test('captures disable and restore a transversal ClippingGroup, and present the solo floor band', () => {
    const { l0, l1, shell } = setupTransversalScene()
    const clipGroup = new ClippingGroup()
    clipGroup.clippingPlanes = [
      new Plane(new Vector3(0, -1, 0), 39.6),
      new Plane(new Vector3(0, 1, 0), 1e6),
    ]
    clipGroup.enabled = true
    clipGroup.layers.mask = -1
    const shellObj = new Object3D()
    shellObj.userData.transversalClipGroup = clipGroup
    const levelObjs = [l0, l1].map((level) => {
      const obj = new Object3D()
      sceneRegistry.nodes.set(level.id as AnyNodeId, obj)
      sceneRegistry.byType.level!.add(level.id as AnyNodeId)
      return obj
    })
    sceneRegistry.nodes.set(shell.id as AnyNodeId, shellObj)
    sceneRegistry.byType.item!.add(shell.id as AnyNodeId)
    const live = () => ({
      visible: shellObj.visible,
      enabled: clipGroup.enabled,
      top: clipGroup.clippingPlanes[0]!.constant,
      bottom: clipGroup.clippingPlanes[1]!.constant,
      mask: clipGroup.layers.mask,
    })
    const before = live()

    const restoreSnap = snapLevelsToTruePositions()
    expect(clipGroup.enabled).toBe(false)
    expect(clipGroup.layers.mask).toBe(1 << SCENE_LAYER)
    expect(shellObj.visible).toBe(true)
    restoreSnap()
    expect(live()).toEqual(before)

    const restoreSolo = presentSourceLevelsForCapture({ mode: 'solo', levelId: l1.id })
    expect(shellObj.visible).toBe(true)
    expect(clipGroup.enabled).toBe(true)
    expect(clipGroup.layers.mask).toBe(-1)
    const [top, bottom] = clipGroup.clippingPlanes as [Plane, Plane]
    expect(top.constant).toBeCloseTo(42.8, 9)
    expect(bottom.constant).toBeCloseTo(-39.6, 9)
    // Three keeps fragments where normal·p + constant >= 0: only the L1 band survives.
    for (const [y, kept] of [
      [39.5, false],
      [40, true],
      [42.7, true],
      [42.9, false],
    ] as const) {
      const p = new Vector3(0, y, 0)
      expect(top.distanceToPoint(p) >= 0 && bottom.distanceToPoint(p) >= 0).toBe(kept)
    }
    restoreSolo()
    expect(live()).toEqual(before)

    const restoreHidden = presentSourceLevelsForCapture({ mode: 'solo', levelId: l0.id })
    expect(shellObj.visible).toBe(false)
    expect(clipGroup.enabled).toBe(false)
    restoreHidden()
    expect(live()).toEqual(before)
    expect(levelObjs).toHaveLength(2)
  })

  test('only the current worker generation can replace a shell, and both cache cycles release it', () => {
    const { nodes, l0, l1, shaft } = setupTransversalScene()
    const elevations = getLevelElevations(nodes)
    const root = new Object3D()
    const mesh = new Mesh(new BoxGeometry(1, 8, 1).translate(0, 4, 0))
    const sibling = new Mesh(new BoxGeometry(2, 8, 1).translate(0, 4, 0))
    root.add(mesh, sibling)
    root.visible = false
    sceneRegistry.nodes.set(shaft.id, root)
    sceneRegistry.byType.item!.add(shaft.id)
    const replies: (() => void)[] = []
    let terminated = 0
    const presentation = new StoreyPresentation(() => {
      const worker: ReturnType<StoreyWorkerFactory> = {
        onmessage: null,
        onerror: null,
        onmessageerror: null,
        postMessage({ id, input }: SliceRequest) {
          const send = worker.onmessage!
          replies.push(() =>
            send.call(
              worker as Worker,
              new MessageEvent('message', { data: { id, slices: clipStoreyBands(input) } }),
            ),
          )
        },
        terminate() {
          terminated++
        },
      }
      return worker
    })
    const update = (levelMode: 'exploded' | 'solo' | 'stacked', hideAbove = false) =>
      presentation.update(nodes, elevations, { levelMode, hideAbove, selectedLevelId: l1.id }, [])
    let wakes = 0
    const unsubscribe = subscribeViewerFrameRequests((reason) => {
      if (reason === 'storey-slicer') wakes++
    })
    try {
      update('exploded')
      update('exploded')
      expect(root.visible).toBe(true)
      expect(mesh.children).toHaveLength(0)
      expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
      expect(replies).toHaveLength(1)
      update('stacked')
      expect(terminated).toBe(1)
      update('solo')
      replies[0]!()
      expect(wakes).toBe(0)
      replies[1]!()
      update('solo')
      expect(wakes).toBe(1)
      expect(mesh.children).toHaveLength(0)
      expect(sibling.children).toHaveLength(0)
      replies[2]!()
      update('solo')
      expect(wakes).toBe(2)
      const parts = [...mesh.children, ...sibling.children] as Mesh[]
      expect(parts.length).toBeGreaterThan(2)
      expect(parts.filter((p) => p.visible).map((p) => p.userData.storeyId)).toEqual([l1.id, l1.id])
      const released = new Map(parts.map((p) => [p.geometry, 0]))
      for (const g of released.keys())
        g.addEventListener('dispose', () => released.set(g, released.get(g)! + 1))
      update('stacked', true)
      expect(mesh.children.filter((p) => p.visible).map((p) => p.userData.storeyId)).toEqual([
        l0.id,
        l1.id,
      ])
      update('stacked')
      expect([...released.values()].every((n) => n === 1)).toBe(true)
      update('exploded')
      expect(mesh.children[0]).toBe(parts[0])
      expect(replies).toHaveLength(3)
      expect(mesh.children.find((p) => p.userData.storeyId === l1.id)?.position.y).toBe(5)
      mesh.geometry.getAttribute('position').needsUpdate = true
      update('exploded')
      expect([...released.values()].every((n) => n === 2)).toBe(true)
      mesh.position.y = 1
      update('exploded')
      replies[3]!()
      presentation.dispose()
      replies[4]!()
      expect(wakes).toBe(2)
      expect(mesh.children).toHaveLength(0)
      expect(sibling.children).toHaveLength(0)
      expect(mesh.layers.mask).toBe(1)
      expect(terminated).toBe(4)
    } finally {
      presentation.dispose()
      unsubscribe()
    }
  })

  test('worker startup failure retries synchronously on the next live frame', () => {
    const { nodes, shaft } = setupTransversalScene()
    const mesh = new Mesh(new BoxGeometry(1, 8, 1).translate(0, 4, 0))
    sceneRegistry.nodes.set(shaft.id, mesh)
    sceneRegistry.byType.item!.add(shaft.id)
    let attempts = 0
    const presentation = new StoreyPresentation(() => {
      attempts++
      throw new Error('module workers blocked')
    })
    const update = () =>
      presentation.update(
        nodes,
        getLevelElevations(nodes),
        { levelMode: 'exploded', hideAbove: false, selectedLevelId: null },
        [],
      )
    update()
    expect(mesh.children).toHaveLength(0)
    update()
    expect(attempts).toBe(1)
    expect(mesh.children.length).toBeGreaterThan(1)
    presentation.dispose()
    expect(mesh.layers.mask).toBe(1)
  })

  test('a mounted facade follows floor motion, cut masks, nested captures and full restoration', async () => {
    const { l0, l1, roof, shaft } = setupTransversalScene()
    const root = new Object3D()
    const clip = new ClippingGroup()
    clip.clippingPlanes = [new Plane(new Vector3(0, -1, 0)), new Plane(new Vector3(0, 1, 0))]
    root.userData.transversalClipGroup = clip
    root.visible = false
    const source = new Mesh(new BoxGeometry(1, 8, 1).translate(0, 4, 0))
    const original = source.geometry
    root.add(clip)
    clip.add(source)
    sceneRegistry.nodes.set(shaft.id, root)
    sceneRegistry.byType.item!.add(shaft.id)
    for (const level of [l0, l1, roof]) {
      sceneRegistry.nodes.set(level.id, new Object3D())
      sceneRegistry.byType.level!.add(level.id)
    }
    const ids = () => [
      ...new Set(
        source.children
          .filter((child) => child.visible && child.layers.isEnabled(SCENE_LAYER))
          .map((child) => child.userData.storeyId),
      ),
    ]
    setLevelMode('exploded')
    const renderer = await create(createElement(LevelSystem))
    try {
      await renderer.advanceFrames(1, 1 / 60)
      expect(root.visible).toBe(true)
      expect(clip.enabled).toBe(false)
      expect(ids()).toEqual([l0.id, l1.id, roof.id])
      expect(source.layers.isEnabled(SCENE_LAYER)).toBe(false)
      const upper = source.children.find((child) => child.userData.storeyId === l1.id)!
      expect(upper.position.y).toBeCloseTo(5, 8)
      const restoreSolo = presentSourceLevelsForCapture({ mode: 'solo', levelId: l1.id })
      expect(ids()).toEqual([l1.id])
      expect(clip.enabled).toBe(false)
      expect(clip.clippingPlanes[0]!.constant).toBeCloseTo(42.8)
      expect(clip.clippingPlanes[1]!.constant).toBeCloseTo(-39.6)
      const endExport = snapLevelsToTruePositions()
      expect(source.children).toHaveLength(0)
      expect(source.layers.mask).toBe(1)
      expect(source.geometry).toBe(original)
      endExport()
      expect(ids()).toEqual([l1.id])
      restoreSolo()
      expect(ids()).toEqual([l0.id, l1.id, roof.id])
      expect(source.children).toContain(upper)
      setLevelMode('solo', l1.id)
      await renderer.advanceFrames(1, 1 / 60)
      expect(ids()).toEqual([l1.id])
      expect(upper.position.y).toBeCloseTo(4, 8)
      setLevelMode('stacked', l1.id)
      useViewer.setState({ hideLevelsAboveSelection: true })
      await renderer.advanceFrames(1, 1)
      expect(ids()).toEqual([l0.id, l1.id])
      expect(upper.position.y).toBe(0)
      useViewer.setState({ hideLevelsAboveSelection: false })
      await renderer.advanceFrames(1, 1)
      expect(source.children).toHaveLength(0)
      expect(source.layers.mask).toBe(1)
      setLevelMode('exploded')
      await renderer.advanceFrames(1, 1)
      expect(source.children).toContain(upper)
    } finally {
      await renderer.unmount()
    }
    expect(source.children).toHaveLength(0)
    expect(source.layers.mask).toBe(1)
  })

  test('settled non-binary level elevations do not suffer 1-ULP lerp drift across varying frame deltas', async () => {
    const { objects } = setupLevels([-3.6, 0, 3.6], 3.6)
    setLevelMode('stacked')
    const renderer = await create(createElement(LevelSystem))
    try {
      await renderer.advanceFrames(1, 1 / 60)
      const settled = objects.map((object) => object.position.y)
      expect(settled.some((y) => Math.abs(Math.abs(y) - 3.6) < 1e-6)).toBe(true)
      for (const dt of [1 / 60, 1 / 40, 1 / 30, 1 / 20, 1 / 15, 1 / 60]) {
        await renderer.advanceFrames(1, dt)
        expect(objects.map((object) => object.position.y)).toEqual(settled)
        for (let i = 0; i < objects.length; i++) {
          expect(Object.is(objects[i]!.position.y, settled[i]!)).toBe(true)
        }
      }
    } finally {
      await renderer.unmount()
    }
  })

  test('plugin kinds declaring the transversal capability participate in presentation, slicing and captures', () => {
    const { nodes, l0, l1 } = setupTransversalScene()
    const buildingId = l0.parentId
    const pluginKind = 'custom:atrium-core'
    const coreNode = {
      object: 'node',
      id: 'custom_atrium_core_1',
      type: pluginKind,
      parentId: buildingId,
      visible: true,
      metadata: {},
      children: [],
      baseY: 0,
      spanHeight: 8,
    } as unknown as AnyNode

    const restoreRegistry = nodeRegistry._snapshot()
    const clipGroup = new ClippingGroup()
    clipGroup.clippingPlanes = [
      new Plane(new Vector3(0, -1, 0), 1e6),
      new Plane(new Vector3(0, 1, 0), 1e6),
    ]
    const root = new Object3D()
    root.userData.transversalClipGroup = clipGroup
    const mesh = new Mesh(new BoxGeometry(1, 8, 1).translate(0, 4, 0))
    root.add(clipGroup)
    clipGroup.add(mesh)

    try {
      nodeRegistry._register({
        kind: pluginKind,
        schemaVersion: 1,
        capabilities: {
          transversal: (raw) => {
            const custom = raw as unknown as { baseY: number; spanHeight: number }
            return {
              bottomY: custom.baseY,
              topY: custom.baseY + custom.spanHeight,
              exploded: 'whole',
              sliceable: true,
            }
          },
        },
      } as never)

      const updatedNodes = {
        ...nodes,
        [coreNode.id]: coreNode,
      } as Record<AnyNodeId, AnyNode>
      useScene.setState({ nodes: updatedNodes })
      for (const level of [l0, l1]) {
        sceneRegistry.nodes.set(level.id as AnyNodeId, new Object3D())
        sceneRegistry.byType.level!.add(level.id as AnyNodeId)
      }
      sceneRegistry.nodes.set(coreNode.id, root)
      sceneRegistry.byType[pluginKind]!.add(coreNode.id)

      // Presentation band matches building Y (36) + L1 [3.6, 6.8] → [39.6, 42.8].
      const solo = resolveTransversalPresentation(coreNode, updatedNodes, {
        levelMode: 'solo',
        hideAbove: false,
        selectedLevelId: l1.id,
      })
      expect(solo.visible).toBe(true)
      expect(solo.clipBand?.minY).toBeCloseTo(39.6, 9)
      expect(solo.clipBand?.maxY).toBeCloseTo(42.8, 9)
      expect(
        resolveTransversalPresentation(coreNode, updatedNodes, {
          levelMode: 'exploded',
          hideAbove: false,
          selectedLevelId: null,
        }),
      ).toEqual({ visible: true, clipBand: null })

      // Capture presentation slices the plugin node across storeys without built-in kind checks.
      const restoreSolo = presentSourceLevelsForCapture({ mode: 'solo', levelId: l1.id })
      expect(
        mesh.children
          .filter((child) => child.visible && child.layers.isEnabled(SCENE_LAYER))
          .map((child) => child.userData.storeyId),
      ).toEqual([l1.id])

      // Full-building snap suspends slices and restores authored mesh visibility.
      const restoreSnap = snapLevelsToTruePositions()
      expect(mesh.children).toHaveLength(0)
      expect(root.visible).toBe(true)
      restoreSnap()
      restoreSolo()

      // Unclipped Exploded captures honor `span.exploded` ahead of `unclippedRole`.
      const hiddenKind = 'custom:unclipped-hidden'
      const wholeKind = 'custom:unclipped-whole'
      nodeRegistry._register({
        kind: hiddenKind,
        schemaVersion: 1,
        capabilities: {
          transversal: () => ({
            bottomY: 0,
            topY: 8,
            exploded: 'hidden',
            sliceable: false,
          }),
        },
      } as never)
      nodeRegistry._register({
        kind: wholeKind,
        schemaVersion: 1,
        capabilities: {
          transversal: () => ({
            bottomY: 0,
            topY: 8,
            exploded: 'whole',
            sliceable: false,
            unclippedRole: 'structure',
          }),
        },
      } as never)
      const hiddenNode = {
        object: 'node',
        id: 'custom_hidden_1',
        type: hiddenKind,
        parentId: buildingId,
        visible: true,
        metadata: {},
        children: [],
      } as unknown as AnyNode
      const wholeNode = {
        object: 'node',
        id: 'custom_whole_1',
        type: wholeKind,
        parentId: buildingId,
        visible: true,
        metadata: {},
        children: [],
      } as unknown as AnyNode
      const hiddenObj = new Object3D()
      const wholeObj = new Object3D()
      useScene.setState({
        nodes: {
          ...updatedNodes,
          [hiddenNode.id]: hiddenNode,
          [wholeNode.id]: wholeNode,
        } as Record<AnyNodeId, AnyNode>,
      })
      sceneRegistry.nodes.set(hiddenNode.id, hiddenObj)
      sceneRegistry.byType[hiddenKind]!.add(hiddenNode.id)
      sceneRegistry.nodes.set(wholeNode.id, wholeObj)
      sceneRegistry.byType[wholeKind]!.add(wholeNode.id)

      const restoreExploded = presentSourceLevelsForCapture({ mode: 'exploded' })
      expect(hiddenObj.visible).toBe(false)
      expect(wholeObj.visible).toBe(true)
      restoreExploded()
      expect(hiddenObj.visible).toBe(true)
      expect(wholeObj.visible).toBe(true)
    } finally {
      restoreRegistry()
      mesh.geometry.dispose()
    }
  })
})
