import { type MeasurementPoint, useMeasurementDraft } from '../store/use-measurement-draft'
import { type HeldPress, holdPress } from './held-press'
import { swallowNextClick } from './swallow-click'

type Draft = ReturnType<typeof useMeasurementDraft.getState>
type Owner = Parameters<Draft['beginVertexDrag']>[0]
type Shown = {
  hit: Parameters<Draft['updateDraggedVertex']>[1]
  guide: Parameters<Draft['updateDraggedVertex']>[2]
}

/** The points a dragged one may line up with: those next to it. */
export function measurementVertexSnapAnchors(
  points: readonly MeasurementPoint[],
  index: number,
  polygon: boolean,
): MeasurementPoint[] {
  if (!Number.isInteger(index) || index < 0 || index >= points.length || points.length < 2)
    return []
  const neighborIndices =
    polygon && points.length >= 3
      ? [(index - 1 + points.length) % points.length, (index + 1) % points.length]
      : [index - 1, index + 1]
  return Array.from(new Set(neighborIndices))
    .filter(
      (neighborIndex) =>
        neighborIndex >= 0 && neighborIndex < points.length && neighborIndex !== index,
    )
    .map((neighborIndex) => [...points[neighborIndex]!] as MeasurementPoint)
}

/**
 * A point of the measure being drawn, dragged. A middle becomes a point of its own once dragged;
 * clicked, it is nothing.
 */
export function holdMeasurementPoint({
  owner,
  press,
  source,
  index,
  read,
}: {
  owner: Owner
  press: PointerEvent
  source: 'vertex' | 'midpoint'
  index: number
  /** Where the pointer puts it, given what it may line up with. */
  read: (event: PointerEvent, anchors: readonly MeasurementPoint[]) => Shown | null
}): HeldPress {
  const { cursor } = document.body.style
  const point = source === 'midpoint' ? index + 1 : index
  const over = (finish: boolean) => {
    const draft = useMeasurementDraft.getState()
    if (finish) draft.finishVertexDrag(owner)
    else draft.cancelVertexDrag(owner)
    document.body.style.cursor = cursor
  }
  return holdPress({
    press,
    onStart: () => {
      const draft = useMeasurementDraft.getState()
      const began =
        source === 'vertex'
          ? draft.beginVertexDrag(owner, index)
          : draft.beginMidpointVertexDrag(owner, index)
      if (began) document.body.style.cursor = 'grabbing'
      return began
    },
    onClick: (event) => {
      if (source === 'midpoint') swallowNextClick(event ?? null)
    },
    onMove: (event) => {
      const { points, kind } = useMeasurementDraft.getState()
      const closed = kind === 'area' || kind === 'perimeter' || kind === 'volume'
      const shown = read(event, measurementVertexSnapAnchors(points, point, closed))
      if (shown) useMeasurementDraft.getState().updateDraggedVertex(owner, shown.hit, shown.guide)
    },
    onRelease: () => over(true),
    onCancel: () => over(false),
  })
}
