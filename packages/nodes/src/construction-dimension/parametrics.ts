import {
  type AnyNodeId,
  type ConstructionDimensionDrawingPresentation,
  type ConstructionDimensionNode,
  type ConstructionDrawingType,
  defaultI18n,
  type MessageDescriptor,
  type ParametricDescriptor,
  type ParametricTarget,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamText,
  type ParamValues,
  resolveConstructionDimensionDrawingOverride,
  resolveConstructionDimensionDrawingPresentation,
  setConstructionDimensionDrawingPresentation,
  setConstructionDimensionDrawingSuppressedSegments,
} from '@pascal-app/core'
import { namedText } from '../shared/inspector-copy'
import { DRAWING_LABELS } from './drawing-labels'

type Field = ParamField<ParamValues>

const MODES: Record<ConstructionDimensionNode['mode'], MessageDescriptor> = {
  linear: /* i18n */ { id: 'node.constructionDimension.mode.linear', message: 'Linear' },
  radius: /* i18n */ { id: 'node.constructionDimension.mode.radius', message: 'Radius' },
  diameter: /* i18n */ { id: 'node.constructionDimension.mode.diameter', message: 'Diameter' },
  'center-mark': /* i18n */ {
    id: 'node.constructionDimension.mode.centerMark',
    message: 'Center mark',
  },
  chord: /* i18n */ { id: 'node.constructionDimension.mode.chord', message: 'Chord' },
  'arc-length': /* i18n */ {
    id: 'node.constructionDimension.mode.arcLength',
    message: 'Arc length',
  },
  angular: /* i18n */ { id: 'node.constructionDimension.mode.angular', message: 'Angular' },
  coordinate: /* i18n */ {
    id: 'node.constructionDimension.mode.coordinate',
    message: 'Coordinate',
  },
}

/** The modes with a centre to mark. */
const CENTRED: readonly ConstructionDimensionNode['mode'][] = [
  'radius',
  'diameter',
  'arc-length',
  'angular',
]

const PRESENTATIONS: Record<ConstructionDimensionDrawingPresentation, ParamText> = {
  shown: /* i18n */ { id: 'node.constructionDimension.panel.shown', message: 'Shown' },
  omit: /* i18n */ { id: 'node.constructionDimension.panel.omitted', message: 'Omitted' },
  controlled: /* i18n */ {
    id: 'node.constructionDimension.panel.controlledByFoundation',
    message: 'Controlled by foundation',
  },
}

const foundationControllers = (
  { id }: ConstructionDimensionNode,
  { sceneApi }: ParametricTargetContext,
) =>
  Object.values(sceneApi.nodes()).filter(
    (node): node is ConstructionDimensionNode =>
      node.type === 'construction-dimension' &&
      node.id !== id &&
      node.drawingType === 'foundation-plan',
  )

/** The row of a setting that holds in one drawing: another drawing's is another row. */
const drawingKey = (setting: string, drawing: ConstructionDrawingType) => `${setting}:${drawing}`

/** How the dimension reads in the drawing in view. */
function drawingFields(dimension: ConstructionDimensionNode, context: ParametricTargetContext) {
  const drawingType = context.display?.drawingType ?? 'floor-plan'
  const drawing = DRAWING_LABELS[drawingType]
  const onFloorPlan = drawingType === 'floor-plan'
  const controlled =
    onFloorPlan &&
    resolveConstructionDimensionDrawingPresentation(dimension, drawingType) === 'controlled'
  const linked = /* i18n */ {
    id: 'node.constructionDimension.panel.linkedDimensions',
    message: "Linked dimensions reuse the controller's associative anchors and update with it.",
  }
  const controllers = controlled ? foundationControllers(dimension, context) : []
  const controller: Field = {
    key: 'controllingDimensionId',
    kind: 'enum',
    label: /* i18n */ {
      id: 'node.constructionDimension.panel.foundationController',
      message: 'Foundation controller',
    },
    options: controllers.length ? controllers.map(({ id }) => id) : [''],
    optionLabels: controllers.length
      ? Object.fromEntries(
          controllers.map(({ id, name }) => [
            id,
            name
              ? namedText(name)
              : /* i18n */ {
                  id: 'node.constructionDimension.panel.foundationDimension',
                  message: 'Foundation dimension',
                },
          ]),
        )
      : {
          '': /* i18n */ {
            id: 'node.constructionDimension.panel.noFoundationDimensions',
            message: 'No foundation dimensions',
          },
        },
    hint: linked,
  }
  return [
    {
      key: drawingKey('presentation', drawingType),
      kind: 'enum',
      label: /* i18n */ {
        id: 'node.constructionDimension.panel.presentation',
        message: '{drawing} presentation',
        values: { drawing },
      },
      options: onFloorPlan ? ['shown', 'omit', 'controlled'] : ['shown', 'omit'],
      optionLabels: PRESENTATIONS,
      hint: controlled ? undefined : linked,
    },
    ...(controlled ? [controller] : []),
    {
      key: drawingKey('suppressed', drawingType),
      kind: 'text',
      label: /* i18n */ {
        id: 'node.constructionDimension.panel.suppressedSegments',
        message: '{drawing} suppressed segments',
        values: { drawing },
      },
      hint: /* i18n */ {
        id: 'node.constructionDimension.panel.segmentNumbers',
        message: 'Segment numbers start at 1 (e.g. 2, 4) and apply only in this drawing view.',
      },
    },
  ] satisfies Field[]
}

const choice = <V extends string>(
  key: string,
  label: ParamText,
  optionLabels: Record<V, ParamText>,
): Field => ({ key, label, kind: 'enum', options: Object.keys(optionLabels), optionLabels })

const text = (key: string, label: ParamText, hint?: ParamText): Field => ({
  key,
  label,
  kind: 'text',
  hint,
})

const extension = (key: string, label: ParamText): Field => ({
  key,
  label,
  kind: 'number',
  min: 0,
  max: 0.5,
  step: 0.005,
})

const dimensionGroups = (
  dimension: ConstructionDimensionNode,
  context: ParametricTargetContext,
): ParamGroup<ParamValues>[] => [
  {
    label: 'Dimension',
    fields: [
      {
        key: 'mode',
        kind: 'text',
        readOnly: true,
        label: /* i18n */ { id: 'node.constructionDimension.panel.mode', message: 'Mode' },
      },
      {
        key: 'featureCount',
        kind: 'number',
        label: /* i18n */ {
          id: 'node.constructionDimension.panel.featureCount',
          message: 'Feature count',
        },
        min: 1,
        max: 999,
        step: 1,
      },
      ...(CENTRED.includes(dimension.mode)
        ? [
            {
              key: 'showCenterMark',
              kind: 'boolean',
              label: MODES['center-mark'],
            } satisfies Field,
          ]
        : []),
    ],
  },
  {
    label: 'Drawing coordination',
    fields: [
      choice(
        'drawingType',
        /* i18n */ {
          id: 'node.constructionDimension.panel.primaryDrawing',
          message: 'Primary drawing',
        },
        DRAWING_LABELS,
      ),
      ...drawingFields(dimension, context),
    ],
  },
  {
    label: 'Notation',
    fields: [
      text(
        'prefix',
        /* i18n */ { id: 'node.constructionDimension.panel.prefix', message: 'Prefix' },
      ),
      text(
        'suffix',
        /* i18n */ { id: 'node.constructionDimension.panel.suffix', message: 'Suffix' },
      ),
      text(
        'textOverride',
        /* i18n */ {
          id: 'node.constructionDimension.panel.textOverride',
          message: 'Text override',
        },
        /* i18n */ {
          id: 'node.constructionDimension.panel.emptyUsesMeasured',
          message: 'Leave empty to use the measured value.',
        },
      ),
    ],
  },
  {
    label: 'Standards',
    fields: [
      choice(
        'datumPolicy',
        /* i18n */ { id: 'node.constructionDimension.panel.datumPolicy', message: 'Datum policy' },
        {
          centerline: /* i18n */ {
            id: 'node.constructionDimension.datum.centerline',
            message: 'Centerline',
          },
          'wall-face': /* i18n */ {
            id: 'node.constructionDimension.datum.wallFace',
            message: 'Wall face',
          },
          'structural-face': /* i18n */ {
            id: 'node.constructionDimension.datum.structuralFace',
            message: 'Structural face',
          },
          'finish-face': /* i18n */ {
            id: 'node.constructionDimension.datum.finishFace',
            message: 'Finish face',
          },
        } satisfies Record<ConstructionDimensionNode['datumPolicy'], ParamText>,
      ),
      choice(
        'terminator',
        /* i18n */ { id: 'node.constructionDimension.panel.terminator', message: 'Terminator' },
        {
          'architectural-tick': /* i18n */ {
            id: 'node.constructionDimension.terminator.architecturalTick',
            message: 'Architectural tick',
          },
          'filled-arrow': /* i18n */ {
            id: 'node.constructionDimension.terminator.filledArrow',
            message: 'Filled arrow',
          },
          'open-arrow': /* i18n */ {
            id: 'node.constructionDimension.terminator.openArrow',
            message: 'Open arrow',
          },
          dot: /* i18n */ { id: 'node.constructionDimension.terminator.dot', message: 'Dot' },
        } satisfies Record<ConstructionDimensionNode['terminator'], ParamText>,
      ),
      choice(
        'textPosition',
        /* i18n */ {
          id: 'node.constructionDimension.panel.textPosition',
          message: 'Text position',
        },
        {
          above: /* i18n */ {
            id: 'node.constructionDimension.textPosition.above',
            message: 'Above line',
          },
          centered: /* i18n */ {
            id: 'node.constructionDimension.textPosition.centered',
            message: 'Centered on line',
          },
        } satisfies Record<ConstructionDimensionNode['textPosition'], ParamText>,
      ),
      {
        key: 'imperialPrecision',
        kind: 'enum',
        label: /* i18n */ {
          id: 'node.constructionDimension.panel.imperialPrecision',
          message: 'Imperial precision',
        },
        options: ['1', '1/2', '1/4', '1/8', '1/16'],
        optionLabels: {
          '1': /* i18n */ {
            id: 'node.constructionDimension.precision.inch',
            message: 'Nearest inch',
          },
          '1/2': /* i18n */ {
            id: 'node.constructionDimension.precision.half',
            message: 'Nearest 1/2 inch',
          },
          '1/4': /* i18n */ {
            id: 'node.constructionDimension.precision.quarter',
            message: 'Nearest 1/4 inch',
          },
          '1/8': /* i18n */ {
            id: 'node.constructionDimension.precision.eighth',
            message: 'Nearest 1/8 inch',
          },
          '1/16': /* i18n */ {
            id: 'node.constructionDimension.precision.sixteenth',
            message: 'Nearest 1/16 inch',
          },
        },
      },
      choice(
        'metricNotation',
        /* i18n */ {
          id: 'node.constructionDimension.panel.metricNotation',
          message: 'Metric notation',
        },
        {
          meters: /* i18n */ {
            id: 'node.constructionDimension.metric.meters',
            message: 'Meters',
          },
          millimeters: /* i18n */ {
            id: 'node.constructionDimension.metric.millimeters',
            message: 'Millimeters',
          },
        } satisfies Record<ConstructionDimensionNode['metricNotation'], ParamText>,
      ),
      extension(
        'extensionStartGap',
        /* i18n */ {
          id: 'node.constructionDimension.panel.extensionGap',
          message: 'Extension gap',
        },
      ),
      extension(
        'extensionOvershoot',
        /* i18n */ {
          id: 'node.constructionDimension.panel.extensionOvershoot',
          message: 'Extension overshoot',
        },
      ),
    ],
  },
]

/** What a row writes: the settings of one drawing are kept in its own entry. */
function dimensionPatch(
  dimension: ConstructionDimensionNode,
  patch: ParamValues,
  context: ParametricTargetContext,
): Partial<ConstructionDimensionNode> {
  const [[key, value] = ['', undefined]] = Object.entries(patch)
  const [setting, drawing] = key.split(':') as [string, ConstructionDrawingType]
  if (setting === 'presentation') {
    const next = value as ConstructionDimensionDrawingPresentation
    return {
      drawingOverrides: setConstructionDimensionDrawingPresentation(dimension, drawing, next),
      ...(next === 'controlled' && !dimension.controllingDimensionId
        ? { controllingDimensionId: foundationControllers(dimension, context)[0]?.id ?? null }
        : {}),
    }
  }
  if (setting === 'suppressed')
    return {
      drawingOverrides: setConstructionDimensionDrawingSuppressedSegments(
        dimension,
        drawing,
        String(value)
          .split(/[,\s]+/)
          .map((part) => Number.parseInt(part, 10) - 1)
          .filter((index) => index >= 0),
      ),
    }
  if (key === 'controllingDimensionId' && !value) return {}
  if (key === 'textOverride') return { textOverride: String(value).trim() || null }
  return patch as Partial<ConstructionDimensionNode>
}

const dimensionTarget: ParametricTarget<ConstructionDimensionNode> = {
  groups: dimensionGroups,
  value: (dimension, key, { display }) => {
    const [setting, drawing] = key.split(':') as [string, ConstructionDrawingType]
    if (setting === 'presentation')
      return resolveConstructionDimensionDrawingPresentation(dimension, drawing)
    if (setting === 'suppressed')
      return (
        resolveConstructionDimensionDrawingOverride(dimension, drawing)?.suppressedSegmentIndexes ??
        []
      )
        .map((index) => index + 1)
        .join(', ')
    if (key === 'mode') return (display?.i18n ?? defaultI18n)._(MODES[dimension.mode])
    return dimension[key as keyof ConstructionDimensionNode] ?? ''
  },
  preview: dimensionPatch,
  commit: (dimension, patch, context) => {
    const fields = dimensionPatch(dimension, patch, context)
    if (Object.keys(fields).length) context.sceneApi.update(dimension.id as AnyNodeId, fields)
  },
}

export const constructionDimensionParametrics: ParametricDescriptor<ConstructionDimensionNode> = {
  groups: [],
  extractionGroups: ['Dimension', 'Drawing coordination', 'Notation', 'Standards'].map((label) => ({
    label,
    fields: [],
  })),
  target: dimensionTarget,
}
