import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CeilingNode,
  LevelNode,
  SiteNode,
  useScene,
  ZoneNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { cancelActiveTool } from '../hooks/use-keyboard'
import useEditor from '../store/use-editor'
import useInteractionScope from '../store/use-interaction-scope'
import { selectRoomCeiling } from './room-selection-commands'

const square: [number, number][] = [
  [0, 0],
  [4, 0],
  [4, 4],
  [0, 4],
]
const site = SiteNode.parse({ id: 'site_ceiling_edit', children: ['building_ceiling_edit'] })
const building = BuildingNode.parse({
  id: 'building_ceiling_edit',
  parentId: site.id,
  children: ['level_ceiling_edit_0', 'level_ceiling_edit_1'],
})
const level = LevelNode.parse({ id: 'level_ceiling_edit_0', parentId: building.id, level: 0 })
const upper = LevelNode.parse({ id: 'level_ceiling_edit_1', parentId: building.id, level: 1 })
const zone = ZoneNode.parse({
  id: 'zone_ceiling_edit',
  parentId: level.id,
  name: 'Kitchen',
  polygon: square,
  spaceRole: 'room',
})
const ceiling = CeilingNode.parse({
  id: 'ceiling_linked',
  parentId: level.id,
  polygon: square,
  boundary: 'auto',
  zoneId: zone.id,
})
const manual = CeilingNode.parse({
  id: 'ceiling_manual',
  parentId: level.id,
  polygon: square.map(([x, z]) => [x + 10, z] as [number, number]),
})
const roomHole: [number, number][] = [
  [1, 1],
  [2, 1],
  [2, 2],
  [1, 2],
]
const cutHole: [number, number][] = [
  [2.5, 2.5],
  [3, 2.5],
  [3, 3],
  [2.5, 3],
]
const holed = CeilingNode.parse({
  id: 'ceiling_holed',
  parentId: upper.id,
  polygon: square,
  boundary: 'auto',
  zoneId: 'zone_ceiling_edit_upper',
  holes: [roomHole],
  holeMetadata: [{ source: 'room' }],
})

const snapshots = {
  scene: useScene.getState(),
  viewer: useViewer.getState(),
  editor: useEditor.getState(),
  scope: useInteractionScope.getState(),
  raf: globalThis.requestAnimationFrame,
  cancelRaf: globalThis.cancelAnimationFrame,
}

beforeEach(() => {
  // Scene updates schedule a dirty-flush frame.
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  const nodes = Object.fromEntries(
    [site, building, level, upper, zone, ceiling, manual, holed].map((node) => [node.id, node]),
  ) as Record<AnyNodeId, AnyNode>
  useScene.setState({ nodes, rootNodeIds: [site.id] })
  useViewer.setState({
    hoveredId: null,
    selection: { buildingId: building.id, levelId: level.id, zoneId: null, selectedIds: [] },
  })
  useEditor.setState({ phase: 'building', mode: 'select', room: null, hoveredRoom: null })
  useInteractionScope.setState({ scope: { kind: 'idle' } })
})

afterEach(() => {
  useScene.setState(snapshots.scene)
  useViewer.setState(snapshots.viewer)
  useEditor.setState(snapshots.editor)
  useInteractionScope.setState(snapshots.scope)
  globalThis.requestAnimationFrame = snapshots.raf
  globalThis.cancelAnimationFrame = snapshots.cancelRaf
})

const selectedIds = () => useViewer.getState().selection.selectedIds

const node = (id: string) => useScene.getState().nodes[id as AnyNodeId] as CeilingNode

describe('selecting a room’s ceiling', () => {
  test('a room selects its own ceiling, inside the room', () => {
    expect(selectRoomCeiling(zone.id)).toBe(true)
    expect(selectedIds()).toEqual([ceiling.id])
    expect(useEditor.getState().room).toEqual({ levelId: level.id, zoneId: zone.id })
    expect(selectRoomCeiling('zone_missing')).toBe(false)
  })

  test('it switches to the ceiling level and goes inside the building', () => {
    useViewer.setState({
      selection: { buildingId: building.id, levelId: upper.id, zoneId: null, selectedIds: [] },
    })
    useEditor.setState({ phase: 'site' })
    expect(selectRoomCeiling(zone.id)).toBe(true)
    expect(useEditor.getState().phase).toBe('building')
    expect(useViewer.getState().selection.levelId).toBe(level.id)
    expect(selectedIds()).toEqual([ceiling.id])
  })

  test('Escape returns to the room, even after an outline edit detached the link', () => {
    selectRoomCeiling(zone.id)
    useScene.getState().detachDerivedNode(ceiling.id as AnyNodeId, {
      polygon: square.map(([x, z]) => [x, z + 0.5] as [number, number]),
    })
    expect(node(ceiling.id).boundary).toBeUndefined()
    expect(node(ceiling.id).zoneId).toBeUndefined()
    cancelActiveTool()
    expect(useEditor.getState().room).toEqual({ levelId: level.id, zoneId: zone.id })
    expect(selectedIds()).toEqual([])
    expect(useEditor.getState().mode).toBe('select')
  })

  test('Escape on a ceiling with no room clears the selection', () => {
    useViewer.getState().setSelection({ selectedIds: [manual.id] })
    cancelActiveTool()
    expect(useEditor.getState().room).toBeNull()
    expect(selectedIds()).toEqual([])
  })
})

describe('hole and height edits of an automatic ceiling', () => {
  test('they keep the room link (only outline edits detach)', () => {
    const update = (data: Partial<CeilingNode>) =>
      useScene.getState().updateNode(ceiling.id as AnyNodeId, data)
    update({ holes: [cutHole], holeMetadata: [{ source: 'manual' }] })
    update({ height: 2.4, materialPreset: 'x' })
    expect(node(ceiling.id)).toMatchObject({ holes: [cutHole], boundary: 'auto', zoneId: zone.id })
    update({ holes: [], holeMetadata: [] })
    expect(node(ceiling.id)).toMatchObject({ holes: [], boundary: 'auto', zoneId: zone.id })
  })

  test('room-cut holes survive a write that would change one', () => {
    const moved = roomHole.map(([x, z]) => [x + 0.5, z] as [number, number])
    useScene.getState().updateNode(holed.id as AnyNodeId, { holes: [], holeMetadata: [] })
    expect(node(holed.id).holes).toEqual([roomHole])
    useScene.getState().updateNode(holed.id as AnyNodeId, {
      holes: [moved, cutHole],
      holeMetadata: [{ source: 'manual' }, { source: 'manual' }],
    })
    expect(node(holed.id).holes).toContainEqual(roomHole)
    expect(node(holed.id).boundary).toBe('auto')
  })
})
