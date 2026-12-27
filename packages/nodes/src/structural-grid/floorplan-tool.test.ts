import { describe, expect, test } from 'bun:test'
import { type AnyNode, LevelNode, StructuralGridNode } from '@pascal-app/core'
import {
  alphabeticGridLabel,
  nextStructuralGridLabel,
  structuralGridLabelFamily,
} from './placement'

describe('structural-grid drafting helpers', () => {
  test('assigns numbers to vertical axes and letters to horizontal axes', () => {
    expect(structuralGridLabelFamily([2, 0], [2, 8])).toBe('numeric')
    expect(structuralGridLabelFamily([0, 3], [8, 3])).toBe('alphabetic')
  })

  test('continues labels within the active level and direction family', () => {
    const vertical = StructuralGridNode.parse({
      id: 'structural-grid_1',
      parentId: 'building_main',
      start: [1, 0],
      end: [1, 6],
      label: '1',
    })
    const horizontal = StructuralGridNode.parse({
      id: 'structural-grid_a',
      parentId: 'building_main',
      start: [0, 1],
      end: [6, 1],
      label: 'A',
    })
    const nodes = {
      level_main: LevelNode.parse({ id: 'level_main', parentId: 'building_main' }),
      level_other: LevelNode.parse({ id: 'level_other', parentId: 'building_other' }),
      [vertical.id]: vertical,
      [horizontal.id]: horizontal,
    } as Record<string, AnyNode>

    expect(nextStructuralGridLabel(nodes, 'building_main', [2, 0], [2, 6])).toBe('2')
    expect(nextStructuralGridLabel(nodes, 'building_main', [0, 2], [6, 2])).toBe('B')
    expect(nextStructuralGridLabel(nodes, 'building_other', [2, 0], [2, 6])).toBe('1')
  })

  test('supports labels beyond Z', () => {
    expect(alphabeticGridLabel(25)).toBe('Z')
    expect(alphabeticGridLabel(26)).toBe('AA')
  })
})
