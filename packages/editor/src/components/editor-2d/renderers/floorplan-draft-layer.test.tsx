import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { FloorplanDraftLayer } from './floorplan-draft-layer'

// A non-scaling stroke reads its width on the screen: one given in metres draws nothing to see.
test('the open leg of a fence or a run is a line one can see', () => {
  const markup = renderToStaticMarkup(
    <svg>
      <title>draft</title>
      <FloorplanDraftLayer
        anchorFill="#000"
        draftAnchorPoints={[]}
        draftFill="#000"
        draftPolygonPoints={null}
        draftStroke="#000"
        linearDraftSegment={{ x1: 0, y1: 0, x2: 4, y2: 0 }}
        polygonDraftClosingSegment={null}
        polygonDraftPolygonPoints={null}
        polygonDraftPolylinePoints={null}
        unitsPerPixel={0.02}
      />
    </svg>,
  )
  const line = markup.match(/<line[^>]*>/)?.[0] ?? ''
  expect(line).toContain('vector-effect="non-scaling-stroke"')
  expect(Number(line.match(/stroke-width="([^"]+)"/)?.[1])).toBeGreaterThanOrEqual(1)
  for (const dash of line.match(/stroke-dasharray="([^"]+)"/)?.[1]?.split(' ') ?? [])
    expect(Number(dash)).toBeGreaterThanOrEqual(1)
})
