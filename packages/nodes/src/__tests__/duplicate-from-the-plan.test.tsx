import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BoxVentNode,
  ColumnNode,
  DuctFittingNode,
  PipeFittingNode,
  RoofNode,
  RoofSegmentNode,
  useScene,
} from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { duplicateNodeAndPickUp } from '../../../editor/src/components/editor/duplicate-node'
import { getMovingNode } from '../../../editor/src/store/use-interaction-scope'
import { type DrawnView, openView, storey } from './drawn-views'
import { duplicate, installEditorScene, key, level, Scene, select } from './editor-scene'
import { mountCompiled } from './harness'

let view: DrawnView | null = null
afterEach(async () => {
  await view?.close()
  view = null
})

// The page has no layout of its own.
globalThis.DOMRect ??= class {} as never
installEditorScene()

const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const steps = () => useScene.temporal.getState().pastStates.length
const fittings = [
  PipeFittingNode.parse({ id: 'pipe-fitting_a', parentId: level.id, position: [0, 0.5, 0] }),
  DuctFittingNode.parse({ id: 'duct-fitting_a', parentId: level.id, position: [0, 0.5, 0] }),
]
const roof = RoofNode.parse({ id: 'roof_a', parentId: level.id })
const segment = RoofSegmentNode.parse({ id: 'rseg_a', parentId: roof.id })
const vent = BoxVentNode.parse({ id: 'bvent_a', parentId: segment.id })
/** What a copy is, whatever its ids. */
const kinds = (id: string): unknown => [
  nodes()[id]!.type,
  ((nodes()[id] as { children?: string[] }).children ?? []).map(kinds),
]

const SOURCES = [
  ...fittings.map((fitting) => [fitting.type, [fitting]] as const),
  ['roof', [roof, segment, vent]] as const,
]
for (const from of ['its menu', 'its panel'])
  test.each(SOURCES)(
    `a %s duplicated from ${from} over the plan is a draft the plan draws, with all it holds`,
    async (_, made) => {
      const [source] = made
      storey([...made], '2d')
      select(source!, '2d')
      if (from === 'its panel') useEditor.setState({ isFloorplanHovered: false })
      const before = nodes()
      const renderer = await mountCompiled(<Scene menu />)
      try {
        if (from === 'its menu') await duplicate(renderer)
        else await act(async () => duplicateNodeAndPickUp(source!))
        const copy = getMovingNode()!
        expect(nodes()[copy.id]).toBeDefined()
        expect(kinds(copy.id)).toEqual(kinds(source!.id))
        // The plan's own mover has it, not the one of the 3D view.
        expect(useEditor.getState().movingNodeOrigin).toBe('2d')
        expect(steps()).toBe(0)
        await key('Escape')
        expect(getMovingNode()).toBeNull()
        expect(nodes()).toEqual(before)
        expect(steps()).toBe(0)
      } finally {
        await renderer.unmount()
      }
    },
  )

test.each(['2d', '3d'] as const)('Cmd+D duplicates the selection in %s', async (mode) => {
  const columns = ['a', 'b'].map((name, i) =>
    ColumnNode.parse({ id: `column_${name}`, parentId: level.id, position: [i * 3, 0, 0] }),
  )
  storey(columns, mode)
  view = await openView(mode)
  const press = async (ids: string[]) => {
    const before = Object.keys(nodes())
    useViewer.getState().setSelection({ selectedIds: ids as AnyNodeId[] })
    await view!.key('d', { metaKey: true })
    const made = Object.keys(nodes()).filter((id) => !before.includes(id))
    await view!.key('Escape')
    expect(Object.keys(nodes())).toEqual(before)
    return made.length
  }
  expect(await press([])).toBe(0)
  expect(await press(['column_a'])).toBe(1)
  expect(await press(['column_a', 'column_b'])).toBe(2)
  // Nothing is in hand, and no tool was armed on the way.
  expect(useEditor.getState().tool).toBeNull()
})
