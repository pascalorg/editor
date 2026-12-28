import { describe, expect, jest, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  LevelNode,
  SiteNode,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { startTerraceDraft, useEditor, useInteractionScope } from '@pascal-app/editor'
import { useNodeEvents, useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { Window } from 'happy-dom'
import { Object3D, Vector3 } from 'three'
import { FloorRegionControls3D } from '../../../editor/src/components/editor/floor-region-controls'
import { SelectionManager } from '../../../editor/src/components/editor/selection-manager'
import { useKeyboard } from '../../../editor/src/hooks/use-keyboard'
import { armToolShortcut, type ToolShortcutId } from '../../../editor/src/lib/tool-shortcuts'
import { builtinPlugin } from '../index'
import { installMountedScene, mount } from './harness'

installMountedScene()

const site = SiteNode.parse({ id: 'site_a', children: ['building_a'] })
const building = BuildingNode.parse({
  id: 'building_a',
  parentId: site.id,
  children: ['level_ground', 'level_upper'],
})
const ground = LevelNode.parse({ id: 'level_ground', parentId: building.id, level: 0 })
const upper = LevelNode.parse({
  id: 'level_upper',
  parentId: building.id,
  level: 1,
  children: ['wall_a'],
})
const wall = WallNode.parse({ id: 'wall_a', parentId: upper.id, start: [0, 0], end: [4, 0] })

/** The upper floor of the building in hand, nothing armed: what a tool must hand back. */
function seed() {
  useScene.setState({
    nodes: Object.fromEntries(
      [site, building, ground, upper, wall].map((node) => [node.id, node]),
    ) as Record<AnyNodeId, AnyNode>,
    rootNodeIds: [site.id],
    readOnly: false,
  })
  useScene.temporal.getState().clear()
  useEditor.setState({ viewLayouts: {} })
  useEditor.getState().setPhase('building')
  useEditor.getState().armToolMode({ mode: 'select' })
  useViewer.setState({ cameraDragging: false, inputDragging: false, hoveredId: null })
  useViewer.getState().setSelection({ buildingId: building.id, levelId: upper.id })
}

const context = () => {
  const { phase, mode, tool } = useEditor.getState()
  const { buildingId, levelId, selectedIds } = useViewer.getState().selection
  // The terrace tool draws in select mode: what it holds is its scope.
  const scope = useInteractionScope.getState().scope.kind
  return { phase, mode, tool, scope, buildingId, levelId, selectedIds }
}

const kinds = [
  ...builtinPlugin.nodes.filter((d) => d.placement || d.tool).map((d) => d.kind),
  'item',
  'room',
  'zone',
  'measurement',
  'section-marker',
  'property-line',
]
/** V is the lineset's and the liquid line's own key: it turns their run upright. */
const ownsV = (tool: string | null) => {
  const family = builtinPlugin.nodes.find((d) => d.kind === tool)?.placement
  return family?.family === 'draw-along-path' && family.options.vertical
}
type Press = (key: string) => Promise<void>
const arming: [string, (press: Press) => void | Promise<void>][] = [
  ...kinds.map(
    (tool) =>
      [`${tool} tool`, () => useEditor.getState().armToolMode({ mode: 'build', tool })] as [
        string,
        () => void,
      ],
  ),
  ...kinds.map(
    (tool) =>
      [`${tool} by setTool`, () => useEditor.getState().setTool(tool)] as [string, () => void],
  ),
  ...(['edit', 'delete', 'material-paint', 'terrain-sculpt'] as const).map(
    (mode) => [`${mode} mode`, () => useEditor.getState().setMode(mode)] as [string, () => void],
  ),
  ...['b', 'f', 'g', 'm', 'p', 'x', 'z'].map(
    (key) =>
      [`the ${key.toUpperCase()} key`, (press: Press) => press(key)] as [
        string,
        (press: Press) => Promise<void>,
      ],
  ),
  ...(['door', 'window', 'stair', 'roof'] as ToolShortcutId[]).map(
    (id) => [`the ${id} shortcut`, () => armToolShortcut(id)] as [string, () => void],
  ),
  ['the terrace tool', () => void startTerraceDraft()],
  [
    'terrain, then a door from the Build panel',
    () => {
      useEditor.getState().setMode('terrain-sculpt')
      useEditor.getState().setPhase('building')
      useEditor.getState().setTool('door')
    },
  ],
  [
    'terrain, then the wall tool, then terrain again',
    () => {
      useEditor.getState().setMode('terrain-sculpt')
      useEditor.getState().setTool('wall')
      useEditor.getState().setMode('terrain-sculpt')
    },
  ],
]

async function keyboardAndCanvas() {
  const dom = new Window()
  for (const name of ['addEventListener', 'removeEventListener', 'dispatchEvent'] as const)
    Object.assign(window, { [name]: dom[name].bind(dom) })
  let pointer!: ReturnType<typeof useNodeEvents>
  function Canvas() {
    pointer = useNodeEvents(wall, 'wall')
    useKeyboard()
    return (
      <>
        <SelectionManager />
        <FloorRegionControls3D />
      </>
    )
  }
  await mount(<Canvas />)
  const press = (key: string) =>
    act(async () => {
      dom.dispatchEvent(new dom.KeyboardEvent('keydown', { key, bubbles: true }) as never)
      jest.advanceTimersByTime(200)
    })
  const event = () => ({
    button: 0,
    point: new Vector3(2, 1, 0),
    object: new Object3D(),
    stopPropagation() {},
    nativeEvent: {},
  })
  const hover = async () => {
    await act(async () => {
      pointer.onPointerLeave?.(event() as never)
      pointer.onPointerEnter?.(event() as never)
      pointer.onPointerMove?.(event() as never)
    })
    return useViewer.getState().hoveredId
  }
  return { press, hover }
}

describe('leaving a tool puts back what arming it took', () => {
  for (const key of ['Escape', 'v'])
    test(`${key}: phase, mode, floor and what the pointer finds, for every tool`, async () => {
      seed()
      const { press, hover } = await keyboardAndCanvas()
      const before = context()
      const found = await hover()
      expect(found).toBe(wall.id)
      const wrong: string[] = []
      for (const [name, arm] of arming) {
        await act(async () => seed())
        await act(async () => arm(press))
        if (JSON.stringify(context()) === JSON.stringify(before))
          wrong.push(`${name}: was not armed`)
        if (key === 'v' && ownsV(useEditor.getState().tool)) continue
        await press(key)
        const after = { ...context(), hovered: await hover() }
        if (JSON.stringify(after) !== JSON.stringify({ ...before, hovered: found }))
          wrong.push(`${name}: ${JSON.stringify(after)}`)
      }
      expect(wrong).toEqual([])
    })
})
