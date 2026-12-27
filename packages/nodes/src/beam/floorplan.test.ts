import { expect, test } from 'bun:test'
import {
  BeamNode,
  createBeam,
  type FloorplanGeometry,
  type GeometryContext,
  readFloorplanGeometryMetadata,
} from '@pascal-app/core'
import { buildBeamFloorplan } from './floorplan'

const FT = 0.3048
const BEAM = createBeam({ start: [0, 0], end: [12 * FT, 0], preset: '(2)2x10', levelId: 'level_g' })
function flat(geometry: FloorplanGeometry | null): FloorplanGeometry[] {
  if (!geometry) return []
  return geometry.kind === 'group' ? geometry.children.flatMap(flat) : [geometry]
}

const view = (selected: boolean, unit: 'metric' | 'imperial' = 'imperial') =>
  ({
    viewState: { selected, highlighted: false, hovered: false, moving: false, unit },
  }) as unknown as GeometryContext

test('a beam is drawn as a dashed double outline of its width, its size beside it', () => {
  const parts = flat(buildBeamFloorplan(BEAM, view(false)))
  const outline = parts.find((part) => part.kind === 'polygon')
  expect(outline?.kind === 'polygon' && outline.strokeDasharray).toBeTruthy()
  expect(outline?.kind === 'polygon' && outline.points.length).toBe(4)
  // the outline spans the beam's 3 in across
  const zs = outline?.kind === 'polygon' ? outline.points.map((point) => point[1]) : []
  expect(Math.max(...zs) - Math.min(...zs)).toBeCloseTo(3 * 0.0254)
  expect(readFloorplanGeometryMetadata(outline as never)?.annotationObstacle).toBe('outline')
  const labels = parts.filter((part) => part.kind === 'dimension-label')
  expect(labels.map((label) => label.kind === 'dimension-label' && label.text)).toEqual([
    '(2) 2x10',
  ])
  // a click near the line picks it, at any zoom
  expect(parts.some((part) => part.kind === 'hit-line')).toBe(true)
  // unselected: no handles
  expect(parts.some((part) => part.kind === 'endpoint-handle')).toBe(false)
})

test('selected, the beam keeps its dimensions while shared descriptors own its handles', () => {
  const parts = flat(buildBeamFloorplan(BEAM, view(true)))
  expect(parts.some((part) => part.kind === 'endpoint-handle' || part.kind === 'move-arrow')).toBe(
    false,
  )
  const labels = parts.flatMap((part) => (part.kind === 'dimension-label' ? [part.text] : []))
  expect(labels).toEqual(['(2) 2x10', `12'0"`])
  expect(
    flat(buildBeamFloorplan(BEAM, view(true, 'metric'))).flatMap((part) =>
      part.kind === 'dimension-label' ? [part.text] : [],
    ),
  ).toContain('3.66m')
})

test('a beam of no length draws nothing', () => {
  expect(buildBeamFloorplan(BeamNode.parse({ start: [1, 1], end: [1, 1] }), view(false))).toBeNull()
})
