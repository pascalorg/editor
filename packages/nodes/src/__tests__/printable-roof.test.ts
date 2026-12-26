import { expect, test } from 'bun:test'
import {
  type AnyNode,
  DoorNode,
  DormerNode,
  nodeRegistry,
  RoofSegmentNode,
  registerNode,
  SkylightNode,
  WindowNode,
} from '@pascal-app/core'
import { buildPrintableRoofSegmentSolids } from '@pascal-app/editor'
import { doorDefinition } from '../door'
import { dormerDefinition } from '../dormer'
import { skylightDefinition } from '../skylight'
import { windowDefinition } from '../window'

const on = { roofSegmentId: 'rseg_print', parentId: 'rseg_print' }
test.each([
  [doorDefinition, DoorNode.parse(on)],
  [dormerDefinition, DormerNode.parse(on)],
  [skylightDefinition, SkylightNode.parse(on)],
  [windowDefinition, WindowNode.parse(on)],
] as const)('a roof with a hole it cannot print says so: %#', (definition, child) => {
  if (!nodeRegistry.has(child.type)) registerNode(definition as never)
  const segment = RoofSegmentNode.parse({ id: 'rseg_print', children: [child.id] })
  const result = buildPrintableRoofSegmentSolids(segment, { [child.id]: child as AnyNode })
  expect(result.diagnostics).toMatchObject([
    { code: 'unsupported_roof_print_cut', nodeIds: [child.id, segment.id].sort() },
  ])
})
