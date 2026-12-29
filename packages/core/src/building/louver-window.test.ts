import { expect, test } from 'bun:test'
import { z } from 'zod'
import { addWindowTool } from '../agent-tools/wall-openings'
import { openingScene } from './__fixtures__/wall-opening-cases'
import { planWallOpening } from './wall-openings'

test('add_window takes a louver slope and pitch in any unit, and refuses a slope past 80°', () => {
  const contract = z.object(addWindowTool.input)
  const asked = { wallId: 'wall_main', t: 0.5, windowType: 'louver' }
  const input = contract.parse({ ...asked, louverAngleDeg: '35°', louverPitch: '15 cm' })
  const { nodes } = openingScene()
  const { node } = planWallOpening(nodes, { ...input, kind: 'window' } as never)
  expect(node).toMatchObject({ windowType: 'louver', louverAngleDeg: 35, sill: true })
  expect((node as { louverPitch?: number }).louverPitch).toBeCloseTo(0.15, 9)
  expect(contract.safeParse({ ...asked, louverAngleDeg: 85 }).success).toBe(false)
  // Left out, neither is written: the viewer takes them from the opening.
  const plain = planWallOpening(nodes, { ...contract.parse(asked), kind: 'window' } as never)
  expect('louverAngleDeg' in plain.node && plain.node.louverAngleDeg).toBeFalsy()
})
