import {
  formatNumber,
  type MessageDescriptor,
  type ParametricDescriptor,
  type ParametricTargetContext,
  type ParamField,
  type ParamValues,
  RampNode,
  rampFacts,
  rampStations,
} from '@pascal-app/core'
import { moveRampPoint, type PlanPoint, rampSegmentFrames } from './centreline'
import { editRamp } from './edit'

/** What a stretch of the centreline is, as the inspector and the drawing tool name it. */
export const SEGMENT_TYPES = {
  line: /* i18n */ { id: 'node.ramp.segment.line', message: 'Line' },
  arc: /* i18n */ { id: 'node.ramp.segment.arc', message: 'Arc' },
}

type Row = ParamField<ParamValues>

const length = (
  key: string,
  label: MessageDescriptor,
  hint?: MessageDescriptor,
  min?: number,
): Row => ({
  key,
  label,
  hint,
  kind: 'number',
  unit: 'm',
  step: 0.05,
  min,
})

/** A row of one stretch of the centreline: `segments.<index>.<what>`. */
const segmentRow = (key: string) => {
  const [list, index, what] = key.split('.')
  return list === 'segments' && what ? { index: Number(index), what } : null
}

/** The ramp fields one row sets; a move of a point keeps the bends beside it. */
export function rampRowPatch(ramp: RampNode, patch: ParamValues): Partial<RampNode> {
  const [entry] = Object.entries(patch)
  if (!entry) return {}
  const [key, value] = entry
  const number = Number(value)
  if (key === 'startX') return moveRampPoint(ramp, 0, [number, ramp.start[1]])
  if (key === 'startZ') return moveRampPoint(ramp, 0, [ramp.start[0], number])
  const row = segmentRow(key)
  if (!row) return patch as Partial<RampNode>
  const frame = rampSegmentFrames(ramp)[row.index]
  if (!frame) return {}
  const [x, z] = frame.end
  if (row.what === 'endX') return moveRampPoint(ramp, row.index + 1, [number, z])
  if (row.what === 'endZ') return moveRampPoint(ramp, row.index + 1, [x, number])
  const { segment } = frame
  if (segment.type !== 'arc') return {}
  const turned = { ...segment, sweep: (number * Math.PI) / 180 }
  return { segments: ramp.segments.map((old, i) => (i === row.index ? turned : old)) }
}

const straightened = (ramp: RampNode, index: number, end: PlanPoint): Partial<RampNode> => ({
  segments: ramp.segments.map((old, i) => (i === index ? { type: 'line', end } : old)),
})

/** One stretch as two that meet at its middle. */
export function splitRampSegment(ramp: RampNode, index: number): Partial<RampNode> {
  const frame = rampSegmentFrames(ramp)[index]
  if (!frame) return {}
  const { segment, midpoint, end } = frame
  const halves: RampNode['segments'] =
    segment.type === 'line'
      ? [
          { type: 'line', end: midpoint },
          { type: 'line', end },
        ]
      : [
          { ...segment, sweep: segment.sweep / 2 },
          { ...segment, sweep: segment.sweep / 2 },
        ]
  return { segments: ramp.segments.flatMap((old, i) => (i === index ? halves : [old])) }
}

function measured(ramp: RampNode, { sceneApi, display }: ParametricTargetContext) {
  const fixed = (value: number, digits: number) =>
    formatNumber(value, { locale: display?.locale ?? 'en', min: digits, max: digits })
  const facts = rampFacts(ramp, sceneApi.nodes())
  return {
    lengthRise: /* i18n */ {
      id: 'node.ramp.panel.lengthRise',
      message: 'Length {length} m · Rise {rise} m',
      values: { length: fixed(facts.lengthM, 2), rise: fixed(facts.riseM, 2) },
    },
    slopes: /* i18n */ {
      id: 'node.ramp.panel.slopes',
      message: 'Average slope {average}% · Maximum {maximum}%',
      values: {
        average: fixed(facts.averageSlopePercent, 1),
        maximum: fixed(facts.maximumSlopePercent, 1),
      },
    },
    warnings: facts.warnings.map(({ message }) => message).join(' '),
  }
}

export const rampParametrics: ParametricDescriptor<RampNode> = {
  groups: [],
  extractionGroups: [
    { label: 'Profile', fields: [] },
    { label: 'Centreline', fields: [] },
  ],
  target: {
    groups(ramp, context) {
      const { lengthRise, slopes, warnings } = measured(ramp, context)
      const indexed = (message: MessageDescriptor, index: number): MessageDescriptor => ({
        ...message,
        values: { index: index + 1 },
      })
      return [
        {
          label: 'Profile',
          defaultExpanded: true,
          fields: [
            length(
              'width',
              /* i18n */ { id: 'node.item.panel.width', message: 'Width' },
              undefined,
              0.1,
            ),
            length(
              'startHeight',
              /* i18n */ { id: 'node.ramp.startHeight', message: 'Start height' },
              /* i18n */ {
                id: 'node.ramp.panel.heights',
                message:
                  'Heights are absolute in the Site frame. Terrain regrades with each edit when cut and fill is on.',
              },
            ),
            length(
              'endHeight',
              /* i18n */ { id: 'node.ramp.endHeight', message: 'End height' },
              lengthRise,
            ),
            length(
              'startTransition',
              /* i18n */ { id: 'node.ramp.panel.startTransition', message: 'Start transition' },
              undefined,
              0,
            ),
            length(
              'endTransition',
              /* i18n */ { id: 'node.ramp.panel.endTransition', message: 'End transition' },
              undefined,
              0,
            ),
            length(
              'thickness',
              /* i18n */ { id: 'node.wall.panel.thickness', message: 'Thickness' },
              undefined,
              0.01,
            ),
            length(
              'retainingHeight',
              /* i18n */ { id: 'node.ramp.panel.retainingHeight', message: 'Retaining height' },
              undefined,
              0,
            ),
            {
              key: 'maxSlopePercent',
              label: /* i18n */ { id: 'node.ramp.panel.slopeLimit', message: 'Slope limit' },
              hint: slopes,
              kind: 'number',
              unit: '%',
              step: 0.5,
              min: 0.5,
            },
            ...(warnings
              ? [
                  {
                    key: 'warnings',
                    label: /* i18n */ {
                      id: 'node.ramp.panel.measured',
                      message: 'Measured profile',
                    },
                    kind: 'text' as const,
                    readOnly: true,
                  },
                ]
              : []),
            {
              key: 'use',
              label: /* i18n */ { id: 'node.ramp.panel.use', message: 'Use' },
              kind: 'enum',
              options: ['vehicle', 'pedestrian'],
              optionLabels: {
                vehicle: /* i18n */ { id: 'node.ramp.panel.vehicle', message: 'Vehicle' },
                pedestrian: /* i18n */ { id: 'node.ramp.panel.pedestrian', message: 'Pedestrian' },
              },
            },
            {
              key: 'terrainMode',
              label: /* i18n */ { id: 'node.site.panel.terrain', message: 'Terrain' },
              kind: 'enum',
              options: ['cut-fill', 'none'],
              optionLabels: {
                'cut-fill': /* i18n */ { id: 'node.ramp.panel.cutFill', message: 'Cut and fill' },
                none: /* i18n */ { id: 'node.ramp.panel.leaveTerrain', message: 'Leave terrain' },
              },
            },
          ],
        },
        {
          label: 'Centreline',
          defaultExpanded: true,
          fields: [
            length('startX', /* i18n */ { id: 'node.ramp.panel.startX', message: 'Start X' }),
            length('startZ', /* i18n */ { id: 'node.ramp.panel.startZ', message: 'Start Z' }),
            ...ramp.segments.flatMap(({ type }, index) => [
              length(
                `segments.${index}.endX`,
                indexed(
                  /* i18n */ { id: 'node.ramp.centreline.segmentEndX', message: 'End X {index}' },
                  index,
                ),
              ),
              length(
                `segments.${index}.endZ`,
                indexed(
                  /* i18n */ { id: 'node.ramp.centreline.segmentEndZ', message: 'End Z {index}' },
                  index,
                ),
              ),
              ...(type === 'arc'
                ? [
                    {
                      key: `segments.${index}.sweep`,
                      label: indexed(
                        /* i18n */ {
                          id: 'node.ramp.centreline.segmentSweep',
                          message: 'Arc sweep {index}',
                        },
                        index,
                      ),
                      kind: 'number' as const,
                      unit: '°',
                      step: 1,
                    },
                  ]
                : []),
            ]),
          ],
        },
      ]
    },
    value(ramp, key, context) {
      if (key === 'startX') return ramp.start[0]
      if (key === 'startZ') return ramp.start[1]
      if (key === 'warnings') return measured(ramp, context).warnings
      const row = segmentRow(key)
      if (!row) return ramp[key as keyof RampNode]
      const frame = rampSegmentFrames(ramp)[row.index]
      if (row.what === 'endX') return frame?.end[0]
      if (row.what === 'endZ') return frame?.end[1]
      return frame?.segment.type === 'arc' ? (frame.segment.sweep * 180) / Math.PI : undefined
    },
    // The ground is regraded once, on release: until then the ramp alone moves.
    preview(ramp, patch) {
      try {
        const fields = rampRowPatch(ramp, patch)
        rampStations(RampNode.parse({ ...ramp, ...fields }))
        return fields
      } catch {
        return null
      }
    },
    commit: (ramp, patch, { sceneApi }) =>
      editRamp(sceneApi, ramp.id, (fresh) => rampRowPatch(fresh, patch)),
    actions: (ramp, { sceneApi }) =>
      rampSegmentFrames(ramp).flatMap(({ segment }, index) => {
        const action = (
          label: MessageDescriptor,
          edit: (fresh: RampNode) => Partial<RampNode>,
        ) => ({
          label: { ...label, values: { index: index + 1 } },
          onClick: (live: RampNode) => editRamp(sceneApi, live.id, edit),
        })
        return [
          ...(segment.type === 'arc'
            ? [
                action(
                  /* i18n */ {
                    id: 'node.ramp.centreline.straightenSegment',
                    message: 'Straighten segment {index}',
                  },
                  (fresh) => {
                    const frame = rampSegmentFrames(fresh)[index]
                    return frame ? straightened(fresh, index, frame.end) : {}
                  },
                ),
              ]
            : []),
          action(
            /* i18n */ {
              id: 'node.ramp.centreline.splitSegment',
              message: 'Split segment {index}',
            },
            (fresh) => splitRampSegment(fresh, index),
          ),
        ]
      }),
  },
}
