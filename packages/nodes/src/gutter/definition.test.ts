import { describe, expect, test } from 'bun:test'
import { type GeometryContext, GutterNode, RoofNode, RoofSegmentNode } from '@pascal-app/core'
import { gutterDefinition } from './definition'
import { buildGutterFloorplan } from './floorplan'
import { buildGutterGeometry } from './geometry'

describe('gutter paint capability', () => {
  test('paints the complete gutter through the gutter slot', () => {
    const node = GutterNode.parse({ id: 'gutter_test', type: 'gutter' })
    const paint = gutterDefinition.capabilities.paint

    expect(gutterDefinition.capabilities.slots?.(node)).toEqual([
      { slotId: 'gutter', label: 'Gutter', default: 'library:preset-softwhite' },
    ])
    expect(paint?.materialTarget).toBe('gutter')
    expect(
      paint?.resolveRole({
        node,
        materialIndex: null,
      }),
    ).toBe('gutter')
    expect(
      paint?.buildPatch({
        node,
        role: 'gutter',
        material: undefined,
        materialPreset: 'library:metal-steel',
      }),
    ).toEqual({
      slots: { gutter: 'library:metal-steel' },
    })
  })
})

test('a gutter past the hanger limit spreads its hangers out instead of adding more, in 3D and in plan', () => {
  const roof = RoofNode.parse({})
  const segment = RoofSegmentNode.parse({ parentId: roof.id })
  const ctx = {
    parent: segment,
    children: [],
    siblings: [],
    resolve: (id: string) => (id === roof.id ? roof : undefined),
  } as unknown as GeometryContext
  const hangers = (length: number) => {
    const [strap, none] = (['strap', 'none'] as const).map((hangerStyle) => {
      const gutter = GutterNode.parse({ length, hangerStyle })
      const plan = buildGutterFloorplan(gutter, ctx)
      return {
        vertices: buildGutterGeometry(gutter).getAttribute('position').count,
        lines: plan?.kind === 'group' ? plan.children.length : 0,
      }
    })
    return {
      boxes: (strap!.vertices - none!.vertices) / 36,
      lines: strap!.lines - none!.lines,
    }
  }
  expect(hangers(2)).toEqual({ boxes: 4, lines: 3 })
  expect(hangers(5000)).toEqual({ boxes: 1000, lines: 1000 })
})
