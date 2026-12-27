import {
  getRailingWallConfig,
  getRailingWallHeight,
  type MessageDescriptor,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamValues,
  RAILING_GUARD_HEIGHT,
  RAILING_GUARD_HEIGHT_TALL,
  RAILING_SPHERE_LIMIT,
  type RailingWallConfig,
  type RailingWallStyle,
} from '@pascal-app/core'
import { openingGroup, smallLength } from '../shared/opening-fields'
import {
  getRailingWallUpdate,
  RAILING_CAPPED_STYLES,
  railingHeightPreset,
  railingStylePatch,
} from './railing-wall-panel-model'
import type { WallNode } from './schema'

const PREFIX = 'railing/'
/** A guard is never this big: the cap only bounds the sliders. */
const MAX_LENGTH = 1000

const STYLES: Record<RailingWallStyle, MessageDescriptor> = {
  'post-and-rail': /* i18n */ { id: 'node.wall.railing.postAndRail', message: 'Post & rail' },
  balusters: /* i18n */ { id: 'node.wall.railing.balusters', message: 'Balusters' },
  cable: /* i18n */ { id: 'node.wall.railing.cable', message: 'Cable' },
  boards: /* i18n */ { id: 'node.wall.railing.boards', message: 'Boards' },
  glass: /* i18n */ { id: 'node.wall.railing.glass', message: 'Glass' },
  metal: /* i18n */ { id: 'node.wall.railing.metal', message: 'Metal' },
}

type InfillLabels = { size: MessageDescriptor; gap: MessageDescriptor | null }
const BALUSTERS: InfillLabels = {
  size: /* i18n */ { id: 'node.wall.railing.balusterSize', message: 'Baluster size' },
  gap: /* i18n */ { id: 'node.wall.railing.balusterGap', message: 'Baluster gap' },
}
/** What a style's infill is called, and its gap where it has one. */
const INFILL: Record<RailingWallStyle, InfillLabels> = {
  'post-and-rail': BALUSTERS,
  balusters: BALUSTERS,
  metal: {
    size: /* i18n */ { id: 'node.wall.railing.barSize', message: 'Bar size' },
    gap: /* i18n */ { id: 'node.wall.railing.barGap', message: 'Bar gap' },
  },
  cable: {
    size: /* i18n */ { id: 'node.wall.railing.cableSize', message: 'Cable size' },
    gap: /* i18n */ { id: 'node.wall.railing.cableGap', message: 'Cable gap' },
  },
  boards: {
    size: /* i18n */ { id: 'node.wall.railing.boardWidth', message: 'Board width' },
    gap: /* i18n */ { id: 'node.wall.railing.boardGap', message: 'Board gap' },
  },
  glass: {
    size: /* i18n */ { id: 'node.wall.railing.glassThickness', message: 'Glass thickness' },
    gap: null,
  },
}

/** A railing's rows: its style and guard height, its posts and its infill. */
export function railingGroups(
  wall: WallNode,
  context: ParametricTargetContext,
): ParamGroup<ParamValues>[] {
  const config = getRailingWallConfig(wall)
  const infill = INFILL[config.style]
  const size = (
    key: keyof RailingWallConfig,
    label: MessageDescriptor,
    min: number,
  ): ParamField<ParamValues> => ({
    ...smallLength(context),
    key: `${PREFIX}${key}`,
    label,
    min,
    max: MAX_LENGTH,
  })
  // IRC R312.1.3: no opening in a guard may pass a 4 in sphere.
  const opensPastSphere =
    (infill.gap !== null && config.infillGap >= RAILING_SPHERE_LIMIT) ||
    config.bottomClearance >= RAILING_SPHERE_LIMIT
  return [
    ...openingGroup('Railing', [
      {
        key: `${PREFIX}style`,
        kind: 'enum',
        label: /* i18n */ { id: 'node.wall.railingWallPanel.style', message: 'Style' },
        options: Object.keys(STYLES),
        optionLabels: STYLES,
      },
      {
        key: `${PREFIX}guard`,
        kind: 'preset',
        label: /* i18n */ { id: 'node.wall.railingWallPanel.height', message: 'Height' },
        presets: [
          {
            id: '36',
            label: /* i18n */ { id: 'node.wall.railingWallPanel.n36In', message: '36 in' },
            patch: { [`${PREFIX}guard`]: RAILING_GUARD_HEIGHT },
          },
          {
            id: '42',
            label: /* i18n */ { id: 'node.wall.railingWallPanel.n42In', message: '42 in' },
            patch: { [`${PREFIX}guard`]: RAILING_GUARD_HEIGHT_TALL },
          },
        ],
      },
      {
        ...smallLength(context),
        key: 'height',
        min: 0.1,
        max: MAX_LENGTH,
        label: /* i18n */ { id: 'node.wall.railingWallPanel.height', message: 'Height' },
      },
      RAILING_CAPPED_STYLES.has(config.style) && {
        key: `${PREFIX}cap`,
        kind: 'boolean',
        label: /* i18n */ { id: 'node.wall.railingWallPanel.n2x6Cap', message: '2x6 cap' },
      },
    ]),
    ...openingGroup('Posts', [
      size(
        'postSpacing',
        /* i18n */ { id: 'node.wall.railing.maxSpacing', message: 'Max spacing' },
        0.1,
      ),
      size('postSize', /* i18n */ { id: 'node.wall.railing.postSize', message: 'Post size' }, 0.01),
    ]),
    ...openingGroup('Infill', [
      size('infillSize', infill.size, 0.003),
      infill.gap && size('infillGap', infill.gap, 0),
      {
        ...size(
          'bottomClearance',
          /* i18n */ { id: 'node.wall.railing.floorClearance', message: 'Floor clearance' },
          0,
        ),
        ...(opensPastSphere
          ? {
              hint: /* i18n */ {
                id: 'node.wall.railingWallPanel.aGuardSOpeningsMustNot',
                message: "A guard's openings must not pass a 4 in sphere (IRC R312.1.3).",
              },
            }
          : {}),
      } as ParamField<ParamValues>,
    ]),
  ]
}

export function railingFieldValue(wall: WallNode, key: string): unknown {
  if (key === 'height') return getRailingWallHeight(wall)
  if (!key.startsWith(PREFIX)) return undefined
  const property = key.slice(PREFIX.length)
  if (property === 'guard') return railingHeightPreset(getRailingWallHeight(wall))
  return getRailingWallConfig(wall)[property as keyof RailingWallConfig]
}

export function railingFieldPatch(
  wall: WallNode,
  key: string,
  value: unknown,
): Partial<WallNode> | null {
  if (!key.startsWith(PREFIX)) return null
  const property = key.slice(PREFIX.length)
  if (property === 'guard') return { height: Number(value) }
  return getRailingWallUpdate(
    wall,
    property === 'style' ? railingStylePatch(value as RailingWallStyle) : { [property]: value },
  )
}
