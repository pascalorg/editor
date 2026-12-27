import { afterEach, expect, test } from 'bun:test'
import { type AnyNode, LevelNode, RoofNode, WallNode } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { navigateToLevel } from '../../lib/level-selection'
import {
  inspectSearchResult,
  leaveSearchResult,
  useBimFocus,
  useObjectIsolation,
  watchInspectionLevels,
} from './bim-systems'
import { buildBuildingSystems } from './building-systems'

const ground = LevelNode.parse({ id: 'level_ground', level: 0 })
const top = LevelNode.parse({ id: 'level_roof', level: 1 })
const roof = RoofNode.parse({ id: 'roof_main', parentId: top.id })
const wall = WallNode.parse({ id: 'wall_main', parentId: ground.id, start: [0, 0], end: [2, 0] })
const index = buildBuildingSystems(
  Object.fromEntries([ground, top, roof, wall].map((n) => [n.id, n as AnyNode])),
)
const viewer = useViewer.getState()
const initialFocus = useBimFocus.getState()
let stop: (() => void) | undefined
afterEach(() => {
  stop?.()
  useViewer.setState(viewer)
  useBimFocus.setState(initialFocus)
  useObjectIsolation.setState({ ids: null })
})

test('Roof to Ground exits a system and frames the building, including a repeat click on Ground', () => {
  const restores: boolean[] = []
  stop = watchInspectionLevels(index, 'Building', (leave) => restores.push(leave))
  navigateToLevel(top.id)
  useBimFocus.setState({ key: 'roof/surfaces' })
  navigateToLevel(ground.id)
  expect(useBimFocus.getState().key).toBeNull()
  expect(useViewer.getState().selection.levelId).toBe(ground.id)
  useBimFocus.setState({ key: 'roof/surfaces' })
  navigateToLevel(ground.id)
  expect(useBimFocus.getState().key).toBeNull()
  expect(restores).toEqual([false, false])
})

test('part selection can cross floors within an isolated system, explicit navigation leaves a roof-only preset', () => {
  const restores: boolean[] = []
  stop = watchInspectionLevels(index, 'Roof', (leave) => restores.push(leave))
  navigateToLevel(top.id)
  useBimFocus.setState({ key: 'roof/surfaces', pick: 'component' })
  useViewer.getState().setSelection({ levelId: ground.id, selectedIds: [wall.id] })
  expect(useBimFocus.getState().key).toBe('roof/surfaces')
  expect(restores).toEqual([])
  navigateToLevel(ground.id)
  expect(useViewer.getState().selection.selectedIds).toEqual([])
  expect(useBimFocus.getState()).toMatchObject({ key: null, pick: 'component' })
  expect(restores).toEqual([true])
})

test('returning from isolated search results preserves the cut view and ordinary navigation does not reframe', () => {
  const restores: boolean[] = []
  stop = watchInspectionLevels(index, 'Cut', (leave) => restores.push(leave))
  useObjectIsolation.setState({ ids: [roof.id] })
  navigateToLevel(ground.id)
  expect(useObjectIsolation.getState().ids).toBeNull()
  navigateToLevel(top.id)
  expect(restores).toEqual([false])
})

test('single-result inspection ends on a floor switch and leaves manual isolation alone', () => {
  stop = watchInspectionLevels(index, 'Building', () => {})
  inspectSearchResult(wall.id)
  expect(useObjectIsolation.getState().ids).toEqual([wall.id])
  navigateToLevel(ground.id)
  expect(useObjectIsolation.getState().searchHit).toBeUndefined()
  expect(useObjectIsolation.getState().ids).toBeNull()
  useObjectIsolation.setState({ ids: [wall.id, roof.id] })
  leaveSearchResult()
  expect(useObjectIsolation.getState().ids).toEqual([wall.id, roof.id])
})
