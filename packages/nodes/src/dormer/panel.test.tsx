import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  clearSceneHistory,
  createDormerDefaultWindow,
  DormerNode,
  LevelNode,
  type ParametricTargetContext,
  RoofNode,
  RoofSegmentNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { dormerParametrics } from './parametrics'

let restoreScene: ReturnType<typeof useScene.getState>
let restoreViewer: ReturnType<typeof useViewer.getState>
let restoreOverrides: ReturnType<typeof useLiveNodeOverrides.getState>
beforeEach(() => {
  restoreScene = useScene.getState()
  restoreViewer = useViewer.getState()
  restoreOverrides = useLiveNodeOverrides.getState()
  useViewer.setState({ unit: 'metric' })
})
afterEach(() => {
  useScene.setState(restoreScene, true)
  useViewer.setState(restoreViewer, true)
  useLiveNodeOverrides.setState(restoreOverrides, true)
  clearSceneHistory()
})

function seed() {
  const building = BuildingNode.parse({ id: 'building_b', children: ['level_l'] })
  const level = LevelNode.parse({ id: 'level_l', parentId: building.id, children: ['roof_r'] })
  const roof = RoofNode.parse({ id: 'roof_r', parentId: level.id, children: ['rseg_s'] })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_s',
    parentId: roof.id,
    roofType: 'gable',
    width: 12,
    depth: 8,
    pitch: 45,
    wallHeight: 2,
    children: ['dormer_d'],
  })
  const dormer = DormerNode.parse({
    id: 'dormer_d',
    parentId: segment.id,
    roofSegmentId: segment.id,
    roofType: 'conical',
    position: [0, 4.123, 2],
    rotation: 0.37,
    width: 1.4,
    depth: 1.8,
    height: 0.6,
    children: ['window_w'],
  })
  const window = {
    ...createDormerDefaultWindow(dormer, 'window_w'),
    position: [0.1, -2, 0] as [number, number, number],
  }
  const nodes: Record<string, AnyNode> = Object.fromEntries(
    [building, level, roof, segment, dormer, window].map((node) => [node.id, node]),
  )
  useScene.setState({ nodes, rootNodeIds: [building.id], dirtyNodes: new Set(), readOnly: false })
  useViewer
    .getState()
    .setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [dormer.id] })
  clearSceneHistory()
  const before = structuredClone(useScene.getState().nodes)
  return { dormer, window: before[window.id], before }
}

function targetContext(): ParametricTargetContext {
  return {
    sceneApi: {
      nodes: () => useScene.getState().nodes,
      get: (id) => useScene.getState().nodes[id as AnyNode['id']],
      update: (id, patch) => useScene.getState().updateNode(id, patch),
      markDirty: (id) => useScene.getState().markDirty(id),
    },
  } as ParametricTargetContext
}

test('generated dormer inspector presets and native metadata expose conical without losing existing profiles', () => {
  const { dormer } = seed()
  const field = dormerParametrics.groups
    ?.flatMap((group) => group.fields)
    .find((entry) => entry.key === 'roofType')
  expect(field?.kind).toBe('enum')
  if (field?.kind !== 'enum') throw new Error('Missing native own-roof selector')
  expect(field.options).toEqual(
    expect.arrayContaining([
      'hip',
      'gable',
      'shed',
      'gambrel',
      'dutch',
      'mansard',
      'flat',
      'conical',
    ]),
  )
  const target = dormerParametrics.target!
  const ctx = targetContext()
  const groups = target.groups(dormer, ctx)
  const roofPreset = groups
    .flatMap((g) => g.fields)
    .find((f) => f.key === 'roofType' && f.kind === 'preset')
  expect(roofPreset?.kind).toBe('preset')
  if (roofPreset?.kind === 'preset') {
    expect(roofPreset.presets.map((p) => p.id)).toContain('conical')
  }
  expect(target.value!(dormer, 'width', ctx)).toBe(1.4)
  expect(target.value!(dormer, 'depth', ctx)).toBe(1.8)
  expect(target.value!(dormer, 'roofHeight', ctx)).toBe(0.49)
})

test('native conical inspector dimension preview/commit keeps arbitrary yaw/Y and edited child in one undo', () => {
  const f = seed()
  const target = dormerParametrics.target!
  const ctx = targetContext()
  const preview = target.preview!(f.dormer, { width: 1.6 }, ctx)
  expect(preview).toEqual({ width: 1.6 })
  expect(useScene.getState().nodes).toEqual(f.before)
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  target.commit!(f.dormer, { width: 1.6 }, ctx)
  expect(useScene.getState().nodes[f.dormer.id]).toMatchObject({
    width: 1.6,
    depth: 1.8,
    roofType: 'conical',
    position: [0, 4.123, 2],
    rotation: 0.37,
  })
  expect(useScene.getState().nodes[f.window.id]).toEqual(f.window)
  expect(useLiveNodeOverrides.getState().get(f.dormer.id)).toBeUndefined()
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  useScene.temporal.getState().undo()
  expect(useScene.getState().nodes).toEqual(f.before)
})

test('native inspector refuses a footprint crossing ridge/eave without an undo entry or hidden geometry rewrite', () => {
  const f = seed()
  const target = dormerParametrics.target!
  const ctx = targetContext()
  expect(target.preview!(f.dormer, { depth: 5 }, ctx)).toBeNull()
  expect(useScene.getState().nodes).toEqual(f.before)
  target.commit!(f.dormer, { depth: 5 }, ctx)
  expect(useScene.getState().nodes).toEqual(f.before)
  expect(useLiveNodeOverrides.getState().get(f.dormer.id)).toBeUndefined()
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
})
