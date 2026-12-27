import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  CeilingNode,
  canHostOnTop,
  createSceneApi,
  LevelNode,
  nodeRegistry,
  registerNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { ProceduralItemNode, parseRecipe, shelfRecipe } from '@pascal-app/core/procedural-items'
import { usePlacementPreview, withGizmoHandles } from '@pascal-app/editor'
import { proceduralItemDefinition } from './definition'

globalThis.requestAnimationFrame ??= () => 0
globalThis.cancelAnimationFrame ??= () => {}

const recipe = parseRecipe({
  ...shelfRecipe,
  mounting: { attachTo: 'ceiling', reference: 'top' },
  surfaces: [{ id: 'top', label: 'Top', position: [0, 'height', 0], size: ['width', 'depth'] }],
})
const ceiling = CeilingNode.parse({
  id: 'ceiling_session',
  parentId: 'level_session',
  polygon: [
    [-4, -4],
    [4, -4],
    [4, 4],
    [-4, 4],
  ],
})
const level = LevelNode.parse({ id: ceiling.parentId, height: 3, children: [ceiling.id] })
const node = ProceduralItemNode.parse({
  id: 'procedural-item_session',
  recipe,
  parentId: ceiling.id,
})
let restore: () => void
let previous: ReturnType<typeof useScene.getState>
beforeEach(() => {
  restore = nodeRegistry._snapshot()
  previous = useScene.getState()
  registerNode(proceduralItemDefinition)
  useScene.setState({
    nodes: {
      [level.id]: level,
      [ceiling.id]: { ...ceiling, children: [node.id] },
      [node.id]: node,
    } as never,
    readOnly: false,
  })
  useScene.temporal.getState().clear()
})
afterEach(() => {
  useLiveNodeOverrides.getState().clear(node.id)
  usePlacementPreview.getState().clear()
  useScene.setState(previous)
  restore()
})

test('definition gates floor lift and hosting, portals parameter arrows, and draws the hanging glyph', () => {
  const scene = createSceneApi(useScene)
  expect(proceduralItemDefinition.capabilities.hostable?.parents).toContain('ceiling')
  expect(
    proceduralItemDefinition.capabilities.floorPlaced?.applies?.(node as unknown as AnyNode),
  ).toBe(false)
  expect(canHostOnTop(node as unknown as AnyNode)).toBe(false)
  const handles = proceduralItemDefinition.handles
  if (typeof handles !== 'function') throw new Error('Expected handles')
  expect(
    handles(node, scene)
      .filter((h) => h.kind === 'extent')
      .every((h) => h.portal === 'grandparent'),
  ).toBe(true)
  expect(
    withGizmoHandles(node as AnyNode, handles(node, scene) as never).some(
      (h) => h.kind === 'angle',
    ),
  ).toBe(true)
  const glyph = proceduralItemDefinition.floorplan!(node, {
    resolve: (id: AnyNodeId) => useScene.getState().nodes[id],
    children: [],
    siblings: [],
    parent: ceiling,
  } as never)
  expect(glyph).toMatchObject({ kind: 'rect', x: -0.6, y: -0.2, width: 1.2, height: 0.4 })
})
