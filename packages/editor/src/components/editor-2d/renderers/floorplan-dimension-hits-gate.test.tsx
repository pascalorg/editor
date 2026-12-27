import { afterEach, expect, test } from 'bun:test'
import { FloorplanDimensionRenderer, FloorplanGeometryRenderer } from '@pascal-app/viewer/ui'
import useEditor from '../../../store/use-editor'
import useInteractionScope from '../../../store/use-interaction-scope'
import { renderCurrentMarkup } from '../../../test-utils/render-current-markup'
import { FloorplanDimensionHitsGate } from './floorplan-dimension-edit-overlay'

const before = useEditor.getState()
afterEach(() => {
  useInteractionScope.getState().end()
  useEditor.setState(before)
})

test('a length label takes clicks to type into, and lets them through while a hole is drawn under it', () => {
  useEditor.setState({ workspaceMode: 'edit', mode: 'select', isPreviewMode: false })
  const label = () =>
    renderCurrentMarkup(
      <svg>
        <FloorplanDimensionHitsGate>
          <FloorplanDimensionRenderer
            geometry={{
              kind: 'dimension',
              start: [0, 0],
              end: [1, 0],
              offsetNormal: [0, 1],
              offsetDistance: 0.3,
              extensionOvershoot: 0.1,
              text: '1 m',
            }}
          />
        </FloorplanDimensionHitsGate>
      </svg>,
    )
  expect(label()).toContain('data-floorplan-dimension-hit')
  // It hears nothing outside what is drawn: the door it lies on takes the click beside it.
  const hit = label().match(/<rect[^>]*data-floorplan-dimension-hit[^>]*>/)?.[0]
  expect(hit).toMatch(/pointer-events="(visibleFill|fill)"/)
  useInteractionScope
    .getState()
    .begin({ kind: 'reshaping', nodeId: 'slab_1', reshape: 'hole', driver: 'tool', holeIndex: -1 })
  expect(label()).not.toContain('data-floorplan-dimension-hit')
  expect(label()).toContain('1 m')
})

test('a clear area hears no stroke it does not draw; a line has nothing else to be clicked by', () => {
  type Geometry = Parameters<typeof FloorplanGeometryRenderer>[0]['geometry']
  const drawn = (geometry: object) =>
    renderCurrentMarkup(
      <svg>
        <FloorplanGeometryRenderer geometry={{ ...geometry, pointerEvents: 'all' } as Geometry} />
      </svg>,
    )
  const circle = { kind: 'circle', cx: 0, cy: 0, r: 0.1, fill: 'transparent' }
  const ends = [
    [0, 0],
    [1, 0],
  ]
  expect(drawn(circle)).toContain('stroke-width="0"')
  expect(drawn({ ...circle, stroke: 'black' })).not.toContain('stroke-width')
  for (const line of [
    { kind: 'line', x1: 0, y1: 0, x2: 1, y2: 0 },
    { kind: 'polyline', points: ends },
    { kind: 'path', d: 'M0 0L1 0' },
  ])
    expect(drawn(line)).not.toContain('stroke-width')
})
