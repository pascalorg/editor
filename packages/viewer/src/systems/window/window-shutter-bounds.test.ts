import { describe, expect, test } from 'bun:test'
import { AnyNode, type WindowNode } from '@pascal-app/core'
import { buildPlainWindowGeometry } from './window-recipe'

/**
 * Stored windows are accepted by `AnyNode` (the scene API re-parses every node
 * with it) and drawn by `buildPlainWindowGeometry`. The page fallback and the
 * geometry worker both call that builder. Louvered shutters, board-and-batten
 * shutters, and a closed roller curtain must not allocate shutter vertices in
 * proportion to an unbounded width or height.
 *
 * Operable louver sashes are not covered: their count is already clamped.
 * Panel shutters are not covered: they place a fixed set of boards.
 */

const MODEST = 8
const EXTREME = 80

function persistedWindow(fields: Record<string, unknown>): WindowNode | 'rejected' {
  const parsed = AnyNode.safeParse({ id: 'window_bounds', type: 'window', ...fields })
  if (!parsed.success || parsed.data.type !== 'window') return 'rejected'
  return parsed.data
}

/** Shutter-slot vertices from the real builder, or refusal before a result exists. */
function shutterVertices(fields: Record<string, unknown>): number | 'rejected' {
  const node = persistedWindow(fields)
  if (node === 'rejected') return 'rejected'
  let result: ReturnType<typeof buildPlainWindowGeometry>
  try {
    result = buildPlainWindowGeometry({ node, detail: 'high', depsVersion: 'live' })
  } catch {
    return 'rejected'
  }
  let count = 0
  for (const part of result.parts) {
    if (part.materialSlot === 'shutters') count += part.positions.length / 3
  }
  return count
}

function expectBounded(
  fields: Record<string, unknown>,
  dimension: 'height' | 'width' | 'shutterWidth',
) {
  const modest = shutterVertices({ ...fields, [dimension]: MODEST })
  const extreme = shutterVertices({ ...fields, [dimension]: EXTREME })
  if (extreme === 'rejected') return
  expect(modest).not.toBe('rejected')
  // Ten times the dimension must not produce anywhere near ten times the geometry.
  expect(extreme).toBeLessThanOrEqual((modest as number) * 2)
}

describe('window shutter geometry stays bounded', () => {
  test('a normal louvered window still builds shutter geometry', () => {
    const bare = shutterVertices({ width: 1.2, height: 1.5, shutters: 'none' })
    const louvered = shutterVertices({
      width: 1.2,
      height: 1.5,
      shutters: 'louvered',
      shutterOpen: 0,
    })
    expect(bare).not.toBe('rejected')
    expect(louvered).not.toBe('rejected')
    expect(louvered as number).toBeGreaterThan(bare as number)
  })

  test('a normal board-and-batten window still builds shutter geometry', () => {
    const bare = shutterVertices({ width: 1.2, height: 1.5, shutters: 'none' })
    const boarded = shutterVertices({
      width: 1.2,
      height: 1.5,
      shutters: 'board-batten',
      shutterOpen: 0,
    })
    expect(bare).not.toBe('rejected')
    expect(boarded).not.toBe('rejected')
    expect(boarded as number).toBeGreaterThan(bare as number)
  })

  test('a normal closed roller curtain builds slats beyond its guides', () => {
    for (const rollerShutter of ['box', 'concealed'] as const) {
      const open = shutterVertices({
        width: 1.2,
        height: 1.5,
        rollerShutter,
        rollerShutterOpen: 1,
      })
      const closed = shutterVertices({
        width: 1.2,
        height: 1.5,
        rollerShutter,
        rollerShutterOpen: 0,
      })
      expect(open).not.toBe('rejected')
      expect(closed).not.toBe('rejected')
      expect(closed as number).toBeGreaterThan((open as number) * 2)
    }
  })

  test('louvered shutters do not allocate a slat per step of an unbounded height', () => {
    expectBounded({ width: 1.2, shutters: 'louvered', shutterOpen: 0 }, 'height')
  })

  test('board-and-batten shutters do not allocate a board per step of an unbounded shutter width', () => {
    expectBounded(
      { height: 1.5, width: 1.2, shutters: 'board-batten', shutterOpen: 0 },
      'shutterWidth',
    )
  })

  test('board-and-batten shutters do not allocate a board per step of an unbounded window width', () => {
    expectBounded({ height: 1.5, shutters: 'board-batten', shutterOpen: 0 }, 'width')
  })

  test.each(['box', 'concealed'] as const)(
    '%s roller curtain does not allocate a slat per step of an unbounded height',
    (rollerShutter) => {
      expectBounded({ width: 1.2, shutters: 'none', rollerShutter, rollerShutterOpen: 0 }, 'height')
    },
  )
})
