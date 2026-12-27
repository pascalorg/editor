import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { DuctSegmentNode, LevelNode, nodeRegistry, registerNode } from '@pascal-app/core'
import { ductFittingDefinition } from '../duct-fitting/definition'
import * as autoFitting from '../shared/auto-fitting'
import { ductSegmentDefinition } from './definition'
import { editDuct } from './edit-operation'
import { ductSegmentParametrics } from './parametrics'

let restore: ReturnType<typeof nodeRegistry._snapshot>
beforeEach(() => {
  restore = nodeRegistry._snapshot()
  registerNode(ductSegmentDefinition)
  registerNode(ductFittingDefinition)
})
afterEach(() => restore())

const level = LevelNode.parse({})
const duct = DuctSegmentNode.parse({
  parentId: level.id,
  shape: 'round',
  diameter: 6 * 0.0254,
  path: [
    [0, 0, 0],
    [6, 0, 0],
  ],
})
const offset = { nodeId: duct.id, action: 'offset' as const, from: 1, to: 4, offset: 1 }

test('an obstacle offset whose bends cannot be planned refuses without partial edits', () => {
  const nodes = { [level.id]: level, [duct.id]: duct }
  const before = JSON.stringify(nodes)
  const plan = spyOn(autoFitting, 'planElbowAtPort').mockReturnValue(null)
  let error: unknown
  let planned = 0
  try {
    editDuct(nodes, offset)
  } catch (caught) {
    error = caught
  } finally {
    planned = plan.mock.calls.length
    plan.mockRestore()
  }
  expect(planned).toBeGreaterThan(0)
  expect(error).toMatchObject({ name: 'AgentRefusal', code: 'duct_offset_angle' })
  expect(JSON.stringify(nodes)).toBe(before)
  expect(() => editDuct(nodes, offset)).not.toThrow()
})

test('Swap W/H applies once to the supplied scene and refuses a width too tall to swap', () => {
  const run = DuctSegmentNode.parse({ ...duct, shape: 'rect', width: 0.4064, height: 0.2032 })
  const nodes = { [level.id]: level, [run.id]: run }
  const patches: unknown[] = []
  const actions = ductSegmentParametrics.target!.actions!(run, {
    sceneApi: { nodes: () => nodes, applyChanges: (patch: unknown) => patches.push(patch) },
  } as never)
  const swap = actions.find((action) => action.label === 'Swap W/H')!
  expect(swap.enabledIf?.(run)).toBe(true)
  expect(patches).toHaveLength(0)
  swap.onClick(run)
  expect(patches).toMatchObject([
    { update: [{ id: run.id, data: { width: 0.2032, height: 0.4064 } }] },
  ])
  const tooWide = { ...run, width: 1.27 }
  nodes[run.id] = tooWide
  expect(swap.enabledIf?.(tooWide)).toBe(false)
  swap.onClick(tooWide)
  expect(patches).toHaveLength(1)
})
