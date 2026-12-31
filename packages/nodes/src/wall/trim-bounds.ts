import {
  type AnyNode,
  type AnyNodeId,
  formatLinearMeasurement,
  getWallTrimFaces,
  type ParametricTargetContext,
  type ParamField,
  type ParamValues,
  type WallTrimConfig,
  type WallTrimKind,
  type WallTrimSpan,
  wallTrimPatch,
} from '@pascal-app/core'
import { editByHand } from '@pascal-app/editor'
import type { WallNode } from './schema'

const SHORTEST = 0.01
const chord = ({ start, end }: WallNode) => Math.hypot(end[0] - start[0], end[1] - start[1])

/** The stretches of a trim as an edit leaves them; the trim then shows on the faces they name. */
function spansPatch(trim: WallTrimConfig, spans: WallTrimSpan[] | undefined) {
  const faces = [...new Set(spans?.map(({ face }) => face))]
  return { spans, sides: faces.length === 2 ? 'both' : (faces[0] ?? trim.sides) } as const
}

/** Where a trim runs: the whole face, or the stretches of the wall it is bounded to. */
export function trimBoundFields(
  wall: WallNode,
  kind: WallTrimKind,
  trim: WallTrimConfig,
  { sceneApi, display }: ParametricTargetContext,
): ParamField<ParamValues>[] {
  const length = chord(wall)
  const { spans } = trim
  const write = (next: WallTrimSpan[] | undefined) => {
    const id = wall.id as AnyNodeId
    const live = sceneApi.get<WallNode>(id)
    if (!live) return
    const data = wallTrimPatch(live, kind, spansPatch(trim, next)) as Partial<AnyNode>
    editByHand([{ id, data }], () => sceneApi.update(id, data))
  }
  const faces = getWallTrimFaces(trim.sides)
  const whole = (face: WallTrimSpan['face']): WallTrimSpan => ({ face, u0: 0, u1: length })
  const metres = (value: number) => formatLinearMeasurement(value, display?.unit ?? 'metric')
  return [
    {
      key: `${kind}/spans`,
      kind: 'list',
      items: (spans ?? []).map(({ face, u0, u1 }, index) => ({
        key: `${kind}/spans/${index}`,
        label: /* i18n */ {
          id: 'node.wall.trim.stretch',
          message: 'Stretch {number}',
          values: { number: index + 1 },
        },
        detail: /* i18n */ {
          id: 'node.wall.trim.stretchSummary',
          message: '{face} · {start} – {end}',
          values: {
            face: face.toUpperCase(),
            start: metres(u0 ?? 0),
            end: metres(u1 ?? length),
          },
        },
        onRemove: () => write(spans?.filter((_, i) => i !== index)),
      })),
      empty: spans
        ? /* i18n */ { id: 'node.wall.trim.noStretch', message: 'No stretch' }
        : /* i18n */ { id: 'node.wall.trim.wholeFace', message: 'Whole face' },
      add: [
        {
          label: /* i18n */ { id: 'node.wall.trim.addStretch', message: 'Add stretch' },
          onClick: () => write(spans ? [...spans, whole(faces[0]!)] : faces.map(whole)),
        },
        ...(spans
          ? [
              {
                label: /* i18n */ { id: 'node.wall.trim.wholeFace', message: 'Whole face' },
                onClick: () => write(undefined),
              },
            ]
          : []),
      ],
    },
    ...(spans ?? []).flatMap(({ u0 = 0, u1 = length }, index): ParamField<ParamValues>[] => {
      const metre = { kind: 'number', unit: 'm', step: 0.05 } as const
      return [
        {
          key: `${kind}/spans/${index}/face`,
          kind: 'enum',
          display: 'segmented',
          label: /* i18n */ { id: 'node.wall.trim.face', message: 'Trim face' },
          options: ['a', 'b'],
          optionLabels: {
            a: /* i18n */ { id: 'node.wall.panel.sideA', message: 'Side A' },
            b: /* i18n */ { id: 'node.wall.panel.sideB', message: 'Side B' },
          },
        },
        {
          ...metre,
          key: `${kind}/spans/${index}/u0`,
          min: 0,
          max: Math.max(0, u1 - SHORTEST),
          label: /* i18n */ { id: 'node.wall.trim.start', message: 'Start' },
        },
        {
          ...metre,
          key: `${kind}/spans/${index}/u1`,
          min: Math.min(length, u0 + SHORTEST),
          max: length,
          label: /* i18n */ { id: 'node.wall.trim.end', message: 'End' },
        },
      ]
    }),
  ]
}

/** What a row of one stretch shows. */
export function trimBoundValue(
  wall: WallNode,
  trim: WallTrimConfig,
  index: string,
  property: string,
): unknown {
  const span = trim.spans?.[Number(index)]
  if (!span) return undefined
  if (property === 'face') return span.face
  return property === 'u0' ? (span.u0 ?? 0) : (span.u1 ?? chord(wall))
}

/** The trim with one end or the face of a stretch set; the other stretches stay as they are. */
export function trimBoundPatch(
  trim: WallTrimConfig,
  index: string,
  property: string,
  value: unknown,
): Partial<WallTrimConfig> {
  return spansPatch(
    trim,
    trim.spans?.map((span, i) => (i === Number(index) ? { ...span, [property]: value } : span)),
  )
}
