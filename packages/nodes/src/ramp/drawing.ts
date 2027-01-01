import { RampNode, rampDefaultTransitionLength, type ToolOption } from '@pascal-app/core'
import { create } from 'zustand'
import { type PlanPoint, rampSegmentThrough } from './centreline'
import { SEGMENT_TYPES } from './parametrics'

type RampDraft = Pick<RampNode, 'width' | 'startHeight' | 'endHeight'> & { shape: 'line' | 'arc' }

/** What the next ramp is drawn with. Heights are in the Site's frame. */
export const useRampDraft = create<RampDraft>(() => ({
  shape: 'line',
  width: 3,
  startHeight: 0,
  endHeight: -1.5,
}))

/** Straight from point to point, or an arc for each endpoint and the bend picked after it. */
export function drawnCentreline(
  [start, ...rest]: readonly PlanPoint[],
  shape: RampDraft['shape'],
): Pick<RampNode, 'start' | 'segments'> | null {
  if (!(start && rest.length)) return null
  const segments: RampNode['segments'] = []
  if (shape === 'line') for (const end of rest) segments.push({ type: 'line', end })
  else {
    let from = start
    for (let i = 0; i < rest.length; i += 2) {
      const [end, bend] = [rest[i]!, rest[i + 1]]
      segments.push(bend ? rampSegmentThrough(from, end, bend) : { type: 'line', end })
      from = end
    }
  }
  return { start, segments }
}

/** The ramp through the points drawn so far, as the tool's options make it. */
export function draftRamp(node: RampNode): Partial<RampNode> {
  const { shape, ...options } = useRampDraft.getState()
  const line = drawnCentreline((node as { path?: PlanPoint[] }).path ?? [], shape)
  const drafted = { name: 'Ramp', ...options, ...line }
  try {
    const transition = rampDefaultTransitionLength(RampNode.parse({ ...node, ...drafted }))
    return { ...drafted, startTransition: transition, endTransition: transition }
  } catch {
    // Why it cannot be built is said when the ramp is planned.
    return drafted
  }
}

const subscribe = (onChange: () => void) => useRampDraft.subscribe(onChange)

const number = (
  key: 'width' | 'startHeight' | 'endHeight',
  label: ToolOption['label'],
  min?: number,
): ToolOption => ({
  id: key,
  label,
  choices: [],
  input: { min, step: 0.05, unit: 'm' },
  subscribe,
  value: () => String(useRampDraft.getState()[key]),
  set: (value) => {
    const next = Number(value)
    if (Number.isFinite(next) && next >= (min ?? -Infinity)) useRampDraft.setState({ [key]: next })
  },
})

export const rampToolOptions: readonly ToolOption[] = [
  {
    id: 'shape',
    label: /* i18n */ { id: 'node.ramp.draft.title', message: 'Draw ramp centreline' },
    subscribe,
    value: () => useRampDraft.getState().shape,
    set: (shape) => {
      if (shape === 'line' || shape === 'arc') useRampDraft.setState({ shape })
    },
    choices: (['line', 'arc'] as const).map((value) => ({
      value,
      label: SEGMENT_TYPES[value],
      description: /* i18n */ {
        id: 'node.ramp.draft.points',
        message: 'Click points, then press Enter. Arc: click an endpoint, then its bend.',
      },
    })),
  },
  number('width', /* i18n */ { id: 'node.item.panel.width', message: 'Width' }, 0.1),
  number('startHeight', /* i18n */ { id: 'node.ramp.startHeight', message: 'Start height' }),
  number('endHeight', /* i18n */ { id: 'node.ramp.endHeight', message: 'End height' }),
]
