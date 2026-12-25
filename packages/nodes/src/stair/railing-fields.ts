import type {
  MessageDescriptor,
  ParamField,
  ParamGroup,
  ParamText,
  ParamValues,
  StairNode,
  StairRailingMode,
  StairRailingStyle,
} from '@pascal-app/core'

// A stair's guards and its separate handrail as inspector fields. The handrail's keys are
// `handrail.<field>`, and `handrail.<end>.<field>` for how it ends.

type Handrail = NonNullable<StairNode['handrail']>
type HandrailEnd = NonNullable<Handrail['bottom']>
const HANDRAIL = 'handrail.'
const NEW_HANDRAIL: Handrail = { mode: 'both', height: 0.9, diameter: 0.045, offset: 0.06 }
const NEW_END: HandrailEnd = { extension: 0, return: 'none', returnLength: 0.1 }

const SIDES: Record<StairRailingMode, MessageDescriptor> = {
  none: /* i18n */ { id: 'node.stair.panel.none', message: 'None' },
  left: /* i18n */ { id: 'node.stair.panel.left', message: 'Left' },
  right: /* i18n */ { id: 'node.stair.panel.right', message: 'Right' },
  both: /* i18n */ { id: 'node.stair.panel.both', message: 'Both' },
}

const STYLES: Record<StairRailingStyle, MessageDescriptor> = {
  balusters: /* i18n */ { id: 'node.stair.panel.balusters', message: 'Balusters' },
  'post-and-rail': /* i18n */ { id: 'node.stair.panel.postRail', message: 'Post & rail' },
  cable: /* i18n */ { id: 'node.stair.panel.cable', message: 'Cable' },
  boards: /* i18n */ { id: 'node.stair.panel.boards', message: 'Boards' },
  glass: /* i18n */ { id: 'node.stair.panel.glass', message: 'Glass' },
  metal: /* i18n */ { id: 'node.stair.panel.metal', message: 'Metal' },
}

/** Panels run through the turns: these styles have no per-flight layout. */
const continuousOnly = (style: StairNode['railingStyle']) => style === 'glass' || style === 'metal'

const sides = (key: string, label: ParamText): ParamField<ParamValues> => ({
  key,
  kind: 'enum',
  display: 'segmented',
  label,
  options: Object.keys(SIDES),
  optionLabels: SIDES,
})

const measure = (
  key: string,
  label: ParamText,
  min: number,
  step: number,
): ParamField<ParamValues> => ({
  key: HANDRAIL + key,
  kind: 'number',
  label,
  unit: 'm',
  min,
  step,
  precision: 3,
})

function endFields(handrail: Handrail, end: 'bottom' | 'top'): ParamField<ParamValues>[] {
  const reaches = ['wall', 'post'].includes(handrail[end]?.return ?? 'none')
  return [
    measure(
      `${end}.extension`,
      end === 'bottom'
        ? /* i18n */ {
            id: 'node.stair.railingControls.bottomExtension',
            message: 'Bottom sloped extension',
          }
        : /* i18n */ {
            id: 'node.stair.railingControls.topExtension',
            message: 'Top horizontal extension',
          },
      0,
      0.05,
    ),
    {
      key: `${HANDRAIL}${end}.return`,
      kind: 'enum',
      label:
        end === 'bottom'
          ? /* i18n */ { id: 'node.stair.railingControls.bottomReturn', message: 'Bottom return' }
          : /* i18n */ { id: 'node.stair.railingControls.topReturn', message: 'Top return' },
      options: ['none', 'wall', 'post', 'floor'],
      optionLabels: {
        none: /* i18n */ { id: 'node.stair.railingControls.noReturn', message: 'No return' },
        wall: /* i18n */ { id: 'node.stair.railingControls.wallFacing', message: 'Wall-facing' },
        post: /* i18n */ { id: 'node.stair.railingControls.postFacing', message: 'Post-facing' },
        floor: /* i18n */ { id: 'node.stair.railingControls.floor', message: 'Floor' },
      },
    },
    ...(reaches
      ? [
          {
            ...measure(
              `${end}.returnLength`,
              /* i18n */ {
                id: 'node.stair.railingControls.returnLength',
                message: 'Return length',
              },
              0,
              0.01,
            ),
            hint: /* i18n */ {
              id: 'node.stair.railingControls.setTheLengthToReachThe',
              message: 'Set the length to reach the wall or post.',
            },
          },
        ]
      : []),
  ]
}

export function railingGroups(node: StairNode): ParamGroup<ParamValues>[] {
  const { handrail } = node
  return [
    {
      label: 'Railing',
      fields: [
        sides(
          'railingMode',
          /* i18n */ { id: 'node.stair.railing.sides', message: 'Railing sides' },
        ),
        ...((node.railingMode ?? 'none') === 'none'
          ? []
          : [
              {
                key: 'railingStyle',
                kind: 'enum',
                label: /* i18n */ { id: 'node.stair.panel.style', message: 'Style' },
                options: Object.keys(STYLES),
                optionLabels: STYLES,
              } as const,
              {
                key: 'railingHeight',
                kind: 'number',
                label: /* i18n */ { id: 'node.stair.panel.height', message: 'Height' },
                unit: 'm',
                min: 0.001,
                step: 0.02,
                precision: 2,
              } as const,
            ]),
        {
          key: 'railingPath',
          kind: 'enum',
          display: 'segmented',
          label: /* i18n */ { id: 'node.stair.railing.layout', message: 'Railing layout' },
          options: ['original', 'continuous'],
          optionLabels: {
            original: /* i18n */ {
              id: 'node.stair.railingControls.originalLayout',
              message: 'Original layout',
            },
            continuous: /* i18n */ {
              id: 'node.stair.railingControls.continuous',
              message: 'Continuous',
            },
          },
        },
      ],
    },
    {
      label: 'Handrail',
      fields: [
        {
          key: 'handrail',
          kind: 'boolean',
          label: /* i18n */ {
            id: 'node.stair.railingControls.separateHandrail',
            message: 'Separate handrail',
          },
        },
        ...(handrail
          ? [
              sides(
                `${HANDRAIL}mode`,
                /* i18n */ { id: 'node.stair.handrail.sides', message: 'Handrail sides' },
              ),
              measure(
                'height',
                /* i18n */ {
                  id: 'node.stair.railingControls.handrailHeight',
                  message: 'Handrail height',
                },
                0.001,
                0.005,
              ),
              measure(
                'diameter',
                /* i18n */ {
                  id: 'node.stair.railingControls.handrailDiameter',
                  message: 'Handrail diameter',
                },
                0.001,
                0.005,
              ),
              measure(
                'offset',
                /* i18n */ {
                  id: 'node.stair.railingControls.handrailInset',
                  message: 'Handrail inset',
                },
                0,
                0.005,
              ),
              ...endFields(handrail, 'bottom'),
              ...endFields(handrail, 'top'),
            ]
          : []),
      ],
    },
  ]
}

/** What a railing row shows; undefined for a key that is not one. */
export function railingValue(node: StairNode, key: string): unknown {
  switch (key) {
    case 'railingMode':
      return node.railingMode ?? 'none'
    case 'railingStyle':
      return node.railingStyle ?? 'balusters'
    case 'railingPath':
      return continuousOnly(node.railingStyle) ? 'continuous' : (node.railingPath ?? 'original')
    case 'handrail':
      return !!node.handrail
  }
  if (!key.startsWith(HANDRAIL)) return undefined
  const [field, sub] = key.slice(HANDRAIL.length).split('.') as [string, string | undefined]
  if (!sub) return node.handrail?.[field as 'height']
  return { ...NEW_END, ...node.handrail?.[field as 'top'] }[sub as keyof HandrailEnd]
}

/** The stored fields a railing edit writes; null for a key that is not a railing row. */
export function railingPatch(node: StairNode, patch: ParamValues): Partial<StairNode> | null {
  const [key] = Object.keys(patch)
  if (!key) return null
  const value = patch[key]
  switch (key) {
    case 'railingStyle': {
      const railingStyle = value as StairRailingStyle
      return { railingStyle, ...(continuousOnly(railingStyle) && { railingPath: 'continuous' }) }
    }
    case 'railingPath':
      return {
        railingPath: value as StairNode['railingPath'],
        ...(value === 'original' &&
          continuousOnly(node.railingStyle) && { railingStyle: 'balusters' }),
      }
    case 'handrail':
      return { handrail: value ? NEW_HANDRAIL : undefined }
  }
  if (!key.startsWith(HANDRAIL)) return null
  const handrail = node.handrail ?? NEW_HANDRAIL
  const [field, sub] = key.slice(HANDRAIL.length).split('.') as [string, string | undefined]
  return {
    handrail: {
      ...handrail,
      [field]: sub ? { ...NEW_END, ...handrail[field as 'top'], [sub]: value } : value,
    },
  }
}
