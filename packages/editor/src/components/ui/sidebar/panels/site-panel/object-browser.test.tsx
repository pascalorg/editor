import { afterEach, expect, test } from 'bun:test'
import { type AnyNode, type AnyNodeId, useScene, WallNode } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { renderCurrentMarkup } from '../../../../../test-utils/render-current-markup'
import { systemIndex, useBimFocus } from '../../../../editor/bim-systems'
import ObjectBrowser from './object-browser'
import SystemExplorer from './system-explorer'

const scene = useScene.getState()
const viewer = useViewer.getState()
afterEach(() => {
  useBimFocus.setState({ key: null })
  useScene.setState(scene)
  useViewer.setState(viewer)
})

function seed(count: number) {
  const nodes = Object.fromEntries(
    Array.from({ length: count }, (_, i) => {
      const id = `furniture_${i}`
      return [
        id,
        {
          id,
          type: 'furniture',
          containedIn: null,
          name: `Chair ${i}`,
          visible: i !== 0,
          metadata: {},
          parentId: null,
        },
      ]
    }),
  ) as Record<string, AnyNode>
  nodes.wall_main = WallNode.parse({
    id: 'wall_main',
    type: 'wall',
    start: [0, 0],
    end: [1, 0],
    name: 'North wall',
    metadata: {},
    parentId: null,
  })
  nodes.outlet_test = {
    id: 'outlet_test',
    type: 'outlet',
    containedIn: null,
    name: 'Duplex',
    parentId: null,
    metadata: { bim: { host: 'wall_main' } },
    distribution: { comment: 'Check with field team' },
  } as unknown as AnyNode
  useScene.setState({ nodes, rootNodeIds: [] })
  useViewer.getState().setSelection({ selectedIds: ['outlet_test' as AnyNodeId] })
}

test('the object browser bounds rendered rows and still resolves a selected outlet and its host in a later page', () => {
  seed(115)
  const markup = renderCurrentMarkup(<ObjectBrowser />)
  expect(markup.match(/data-object-id=/g)?.length).toBeLessThanOrEqual(32)
  expect(markup).toContain('data-object-id="outlet_test"')
  expect(markup).toContain('117 matches')
  expect(markup).toContain('116 scene-visible')
  expect(markup).toContain('Check with field team')
  expect(markup).toContain('Host · North wall')
  expect(markup).toContain('Select visible · 100 max')
})
test('bounded visible selections and non-MEP comments remain available on the inventory', () => {
  seed(2)
  useViewer.getState().setSelection({ selectedIds: ['wall_main'] })
  const markup = renderCurrentMarkup(<ObjectBrowser />)
  expect(markup).toContain('Mounted here · 1')
  expect(markup).toContain('Edit &amp; comment')
  expect(markup).toContain('Select visible · 3')
})

test('Systems starts with disciplines and categories and resolves selected mounted objects directly', () => {
  seed(115)
  const details = renderCurrentMarkup(<SystemExplorer />)
  expect(details).toContain('Check with field team')
  expect(details).toContain('Host · North wall')
  expect(details).toContain('Edit &amp; comment')
  useViewer.getState().setSelection({ selectedIds: [] })
  const overview = renderCurrentMarkup(<SystemExplorer />)
  expect(overview).toContain('data-system-key="mep"')
  expect(overview).toContain('data-system-key="furniture"')
  expect(overview).not.toContain('data-system-object=')
  expect(overview).toContain('group/row')
  expect(overview).not.toContain('data-treenode-id=')
})

test('Systems paginates the deep group of a viewport-selected component', () => {
  seed(115)
  useViewer.getState().setSelection({ selectedIds: [] })
  const { membership } = systemIndex(
    useScene.document.view().nodes,
    useScene.getState().collections,
  )
  const key = membership.get('furniture_1')!.key
  useBimFocus.setState({ key })
  const markup = renderCurrentMarkup(<SystemExplorer />)
  expect(markup.match(/data-system-object=/g)?.length).toBe(16)
  expect(markup).toContain('1–16 / 115')
  expect(markup).toContain('Show all')
})
