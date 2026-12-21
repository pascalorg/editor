import { expect, test } from 'bun:test'
import { type AnyNodeId, emitter } from '@pascal-app/core'
import { openingSettled } from './opening-settled'

test("another kind's leaf lands when its mechanism reports settled, not before", async () => {
  let landed = false
  const settled = openingSettled({ id: 'fence-gate_latch', type: 'fence-gate' }).then(() => {
    landed = true
  })
  emitter.emit('mechanism:settled', { nodeId: 'fence-gate_other' as AnyNodeId })
  await Promise.resolve()
  expect(landed).toBe(false)

  emitter.emit('mechanism:settled', { nodeId: 'fence-gate_latch' as AnyNodeId })
  await settled
  expect(landed).toBe(true)
})
