import { afterEach, expect, test } from 'bun:test'
import type { AnyNodeId } from '@pascal-app/core'
import { clearHandleReadout, useHandleReadout } from '../../../store/use-handle-readout'
import { renderCurrentMarkup } from '../../../test-utils/render-current-markup'
import { FloorplanPlacementReason } from '../../editor-2d/renderers/floorplan-placement-preview-layer'
import { HandleReadoutPlan } from './handle-readout'

afterEach(clearHandleReadout)

test('in plan a label under the dragged end keeps clear of what the pointer says there', () => {
  useHandleReadout.setState({
    nodeId: 'wall_readout' as AnyNodeId,
    items: [
      { text: 'below', at: [2, -0.3, 1] },
      { text: '90°', at: [2, 0.34, 1] },
    ],
  })
  const labels = renderCurrentMarkup(
    <svg>
      <HandleReadoutPlan rotationDeg={0} toPlan={(_, at) => [at[0], at[2]]} unitsPerPixel={1} />
    </svg>,
  )
  const [below, above] = [...labels.matchAll(/foreignObject height="(\d+)"[^>]* y="(-?\d+)"/g)].map(
    ([, height, y]) => ({ top: Number(y), bottom: Number(y) + Number(height) }),
  )
  expect(above!.bottom).toBeLessThan(0)
  const reason = renderCurrentMarkup(
    <svg>
      <FloorplanPlacementReason
        notice
        reason={'one\ntwo\nthree'}
        sceneRotationDeg={0}
        unitsPerPixel={1}
        x={2}
        y={1}
      />
    </svg>,
  )
  // The last line's own baseline; the lines before it stack up from there.
  const from = Number(reason.match(/<text[^>]* y="(-?\d+)"/)![1])
  const steps = [...reason.matchAll(/dy="(-?\d+)"/g)].map(([, dy]) => Number(dy))
  expect(from + steps.reduce((sum, dy) => sum + dy, 0)).toBeLessThan(0)
  expect(below!.top).toBeGreaterThan(0)
})
