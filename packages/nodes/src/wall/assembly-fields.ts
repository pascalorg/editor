import {
  type AnyNode,
  type AnyNodeId,
  assemblyThickness,
  FRAMING_SPACINGS,
  GYPSUM_HALF,
  GYPSUM_SHEATHING,
  type MessageDescriptor,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamText,
  type ParamValues,
  projectWallTypes,
  resolveWallAssembly,
  WALL_ASSEMBLY_PRESETS,
  type WallAssembly,
  type WallAssemblyExteriorFinish,
  type WallAssemblyFramingKind,
  type WallAssemblyInteriorFinish,
  type WallAssemblySheathingMaterial,
  WSP_SHEATHING,
  wallAssemblyFromLegacy,
  wallAssemblyPatch,
  wallAssemblyToLegacy,
  wallAssemblyUnverifiedNote,
} from '@pascal-app/core'
import { NONE_LABEL, SPACING_LABEL } from '../shared/build-up-controls'
import { formatLayerThickness, parseLayerThickness } from '../shared/layer-thickness'
import { openingGroup } from '../shared/opening-fields'
import { EXTERIOR_FINISH_DEFAULT } from './panel-model'
import type { WallNode } from './schema'

// The assembly is the single source of `wall.thickness`: every edit goes through
// `wallAssemblyPatch`, which writes the layers and the total they make in one commit.

type Nodes = Readonly<Record<AnyNodeId, AnyNode>>
type Field = ParamField<ParamValues>
const PREFIX = 'assembly/'
const NONE = 'none'
const CUSTOM = 'custom'

const EXTERIOR: Record<WallAssemblyExteriorFinish, MessageDescriptor> = {
  none: NONE_LABEL,
  siding: /* i18n */ { id: 'node.wall.panel.lapSiding', message: 'Lap siding' },
  'fiber-cement': /* i18n */ { id: 'node.wall.panel.fiberCement', message: 'Fiber cement' },
  stucco: /* i18n */ { id: 'node.wall.panel.stucco', message: 'Stucco' },
  brick: /* i18n */ { id: 'node.wall.panel.brickVeneer', message: 'Brick veneer' },
  stone: /* i18n */ { id: 'node.wall.panel.stoneVeneer', message: 'Stone veneer' },
}
const SHEATHING: Record<WallAssemblySheathingMaterial, MessageDescriptor> = {
  none: NONE_LABEL,
  osb: /* i18n */ { id: 'node.wall.panel.osb', message: 'OSB' },
  plywood: /* i18n */ { id: 'node.wall.panel.plywood', message: 'Plywood' },
  gypsum: /* i18n */ { id: 'node.wall.panel.gypsum', message: 'Gypsum' },
}
const FRAMING: Record<WallAssemblyFramingKind, MessageDescriptor> = {
  wood: /* i18n */ { id: 'node.wall.panel.woodStuds', message: 'Wood studs' },
  lgs: /* i18n */ { id: 'node.wall.panel.steelStuds', message: 'Steel studs' },
  cmu: /* i18n */ { id: 'node.wall.panel.cmu', message: 'CMU' },
  icf: /* i18n */ { id: 'node.wall.panel.icf', message: 'ICF' },
}
const INTERIOR: Record<WallAssemblyInteriorFinish, MessageDescriptor> = {
  none: NONE_LABEL,
  drywall: /* i18n */ { id: 'node.wall.panel.drywall', message: 'Drywall' },
  plaster: /* i18n */ { id: 'node.wall.panel.plaster', message: 'Plaster' },
}

const hasStuds = (kind: WallAssemblyFramingKind) => kind === 'wood' || kind === 'lgs'
const spacingKey = (metres: number) => metres.toFixed(6)

/** The stud spacings to pick from: the framing list roofs and ceilings use, and a stored one off it. */
export function studSpacingChoices(stored: number | undefined) {
  const listed = FRAMING_SPACINGS.find(
    (size) => stored !== undefined && Math.abs(size - stored) < 1e-6,
  )
  const current = stored === undefined ? null : (listed ?? stored)
  return {
    sizes:
      current === null || listed !== undefined ? FRAMING_SPACINGS : [current, ...FRAMING_SPACINGS],
    current,
  }
}

/** The project's own wall types: they are kept on the site the wall stands on. */
function ownTypes(wall: WallNode, nodes: Nodes) {
  let root: AnyNode = wall
  while (root.parentId && nodes[root.parentId as AnyNodeId])
    root = nodes[root.parentId as AnyNodeId]!
  return projectWallTypes(nodes as Record<AnyNodeId, AnyNode>, [root.id])
}

export function assemblyGroups(
  wall: WallNode,
  { sceneApi, display }: ParametricTargetContext,
  /** The row that makes and edits the project's own types, after the preset they are picked from. */
  typesRow: Field,
): ParamGroup<ParamValues>[] {
  const unit = display?.unit ?? 'metric'
  const stack = wall.assembly
  // The layer rows work on the four-layer view of a stack; one it cannot express is listed.
  const layers = stack ? wallAssemblyToLegacy(stack) : null
  const types = ownTypes(wall, sceneApi.nodes())
  const known = [...WALL_ASSEMBLY_PRESETS, ...types].some(({ id }) => id === stack?.presetId)
  const choice = (
    property: string,
    label: MessageDescriptor,
    labels: Readonly<Record<string, ParamText>>,
  ): Field => ({
    key: `${PREFIX}${property}`,
    kind: 'enum',
    label,
    options: Object.keys(labels),
    optionLabels: labels,
  })
  // Typed as `5/8`, `3 1/2"` or `90mm`.
  const thickness = (property: string, label: MessageDescriptor): Field => ({
    key: `${PREFIX}${property}/thickness`,
    kind: 'text',
    label,
  })
  const readout = (key: string, label: ParamText, hint?: ParamText): Field => ({
    key: `${PREFIX}${key}`,
    kind: 'text',
    readOnly: true,
    label,
    ...(hint === undefined ? {} : { hint }),
  })
  const resolved = resolveWallAssembly(wall)
  const note = wallAssemblyUnverifiedNote(wall)
  const spacings = studSpacingChoices(layers?.framing.spacing).sizes
  const total = readout(
    'total',
    /* i18n */ { id: 'node.wall.panel.totalThickness', message: 'Total thickness' },
    note && layers
      ? /* i18n */ {
          id: 'node.wall.panel.unverifiedPresetnote',
          message: 'Unverified: {presetNote}',
          values: { presetNote: note },
        }
      : undefined,
  )
  return openingGroup('Assembly', [
    choice(
      'preset',
      /* i18n */ { id: 'node.wall.panel.preset', message: 'Preset' },
      {
        [NONE]: /* i18n */ {
          id: 'node.wall.panel.noneSingleLayer',
          message: 'None (single layer)',
        },
        ...(stack && !known
          ? { [CUSTOM]: /* i18n */ { id: 'node.wall.panel.custom', message: 'Custom' } }
          : {}),
        ...Object.fromEntries(WALL_ASSEMBLY_PRESETS.map(({ id, label }) => [id, label])),
        ...Object.fromEntries(
          types.map(({ id, label }) => [
            id,
            /* i18n */ {
              id: 'node.wall.panel.projectWallType',
              message: '{type} (this project)',
              values: { type: label },
            },
          ]),
        ),
      },
    ),
    typesRow,
    ...(layers
      ? [
          choice(
            'exterior',
            /* i18n */ { id: 'node.wall.panel.exterior', message: 'Exterior' },
            EXTERIOR,
          ),
          layers.exterior &&
            layers.exterior.finish !== 'none' &&
            thickness(
              'exterior',
              /* i18n */ {
                id: 'node.wall.panel.exteriorThickness',
                message: 'Exterior thickness',
              },
            ),
          choice(
            'sheathing',
            /* i18n */ { id: 'node.wall.panel.sheathing', message: 'Sheathing' },
            SHEATHING,
          ),
          layers.sheathing &&
            layers.sheathing.material !== 'none' &&
            thickness(
              'sheathing',
              /* i18n */ {
                id: 'node.wall.panel.sheathingThickness',
                message: 'Sheathing thickness',
              },
            ),
          choice(
            'framing',
            /* i18n */ { id: 'node.wall.panel.framing', message: 'Framing' },
            FRAMING,
          ),
          thickness(
            'framing',
            /* i18n */ {
              id: 'node.wall.panel.framingDepth',
              message: 'Framing depth',
            },
          ),
          hasStuds(layers.framing.kind) &&
            choice(
              'studs',
              /* i18n */ { id: 'node.wall.panel.studs', message: 'Studs' },
              {
                [NONE]: /* i18n */ {
                  id: 'node.wall.panel.framersDefault',
                  message: "Framer's default",
                },
                ...Object.fromEntries(
                  spacings.map((spacing) => [
                    spacingKey(spacing),
                    {
                      ...SPACING_LABEL,
                      values: {
                        spacing:
                          unit === 'imperial'
                            ? formatLayerThickness(spacing, unit)
                            : `${Math.round(spacing * 1000)} mm`,
                      },
                    },
                  ]),
                ),
              },
            ),
          choice(
            'interior',
            /* i18n */ { id: 'node.wall.panel.interior', message: 'Interior' },
            INTERIOR,
          ),
          layers.interior &&
            layers.interior.finish !== 'none' && {
              ...thickness(
                'interior',
                /* i18n */ {
                  id: 'node.wall.panel.interiorThickness',
                  message: 'Interior thickness',
                },
              ),
              ...(resolved.kind === 'partition'
                ? {
                    hint: /* i18n */ {
                      id: 'node.wall.panel.partitionTheInteriorFinishIsApplied',
                      message: 'Partition: the interior finish is applied to both faces.',
                    },
                  }
                : {}),
            },
          total,
          readout(
            'faces',
            /* i18n */ { id: 'node.wall.panel.exteriorFace', message: 'Exterior face' },
            resolved.kind === 'envelope' && resolved.exteriorSide == null
              ? /* i18n */ {
                  id: 'node.wall.panel.whichFaceIsOutsideIsUndetermined',
                  message:
                    'Which face is outside is undetermined (no room detected on either side) — the exterior layers are drawn on side B.',
                }
              : /* i18n */ {
                  id: 'node.wall.panel.layerThicknessesFollowThe2021Irc',
                  message:
                    'Layer thicknesses follow the 2021 IRC assembly data. Drafting aid, not engineering — verify with the authority having jurisdiction.',
                },
          ),
        ]
      : stack
        ? [
            ...resolved.layers.map((layer, index) => readout(`layer/${index}`, layer.material)),
            total,
          ]
        : []),
  ])
}

export function assemblyFieldValue(
  wall: WallNode,
  key: string,
  { sceneApi, display }: ParametricTargetContext,
): unknown {
  if (!key.startsWith(PREFIX)) return undefined
  const [field, property] = key.slice(PREFIX.length).split('/')
  const stack = wall.assembly
  const unit = display?.unit ?? 'metric'
  const shown = (metres: number | undefined) =>
    metres === undefined ? undefined : formatLayerThickness(metres, unit)
  if (field === 'preset') {
    if (!stack) return NONE
    const known = [...WALL_ASSEMBLY_PRESETS, ...ownTypes(wall, sceneApi.nodes())]
    return known.some(({ id }) => id === stack.presetId) ? stack.presetId : CUSTOM
  }
  if (!stack) return undefined
  if (field === 'total') return shown(assemblyThickness(stack))
  const resolved = resolveWallAssembly(wall)
  if (field === 'faces')
    return resolved.exteriorSide === null ? '—' : resolved.exteriorSide === 1 ? 'A' : 'B'
  if (field === 'layer') return shown(resolved.layers[Number(property)]?.thickness)
  const layers = wallAssemblyToLegacy(stack)
  if (!layers) return undefined
  if (field === 'framing') return property ? shown(layers.framing.depth) : layers.framing.kind
  if (field === 'studs') {
    const { current } = studSpacingChoices(layers.framing.spacing)
    return current === null ? NONE : spacingKey(current)
  }
  if (field === 'sheathing')
    return property ? shown(layers.sheathing?.thickness) : (layers.sheathing?.material ?? 'none')
  const finish = layers[field as 'exterior' | 'interior']
  return property ? shown(finish?.thickness) : (finish?.finish ?? 'none')
}

/** The wall with one assembly row edited; null for a key that is not one, or a value it cannot read. */
export function assemblyFieldPatch(
  wall: WallNode,
  key: string,
  value: unknown,
  { sceneApi, display }: ParametricTargetContext,
): Partial<WallNode> | null {
  if (!key.startsWith(PREFIX)) return null
  const [field, property] = key.slice(PREFIX.length).split('/')
  if (field === 'preset') {
    if (value === NONE) return { assembly: undefined }
    const chosen = [...WALL_ASSEMBLY_PRESETS, ...ownTypes(wall, sceneApi.nodes())].find(
      ({ id }) => id === value,
    )
    return chosen ? wallAssemblyPatch(structuredClone(chosen.assembly)) : null
  }
  const layers = wall.assembly && wallAssemblyToLegacy(wall.assembly)
  if (!layers) return null
  const thickness = property ? parseLayerThickness(String(value), display?.unit ?? 'metric') : null
  if (property && thickness === null) return null
  const edited = editedLayer(layers, field!, value, thickness)
  // A changed layer is no longer the preset it came from.
  return edited
    ? wallAssemblyPatch(wallAssemblyFromLegacy({ ...layers, ...edited, preset: undefined }))
    : null
}

function editedLayer(
  layers: WallAssembly,
  field: string,
  value: unknown,
  thickness: number | null,
): Partial<WallAssembly> | null {
  const { framing } = layers
  switch (field) {
    case 'exterior': {
      if (thickness !== null)
        return { exterior: { finish: layers.exterior?.finish ?? 'siding', thickness } }
      const finish = value as WallAssemblyExteriorFinish
      return { exterior: { finish, thickness: EXTERIOR_FINISH_DEFAULT[finish] } }
    }
    case 'sheathing': {
      if (thickness !== null)
        return { sheathing: { material: layers.sheathing?.material ?? 'osb', thickness } }
      const material = value as WallAssemblySheathingMaterial
      return {
        sheathing: {
          material,
          thickness:
            material === 'none' ? 0 : material === 'gypsum' ? GYPSUM_SHEATHING : WSP_SHEATHING,
        },
      }
    }
    case 'framing': {
      if (thickness !== null) return { framing: { ...framing, depth: thickness } }
      const kind = value as WallAssemblyFramingKind
      // Block and ICF have no studs to space.
      const { spacing, ...rest } = framing
      return { framing: { ...rest, kind, ...(hasStuds(kind) && spacing ? { spacing } : {}) } }
    }
    case 'studs': {
      const { sizes } = studSpacingChoices(framing.spacing)
      const spacing = sizes.find((size) => spacingKey(size) === value)
      return {
        framing: {
          kind: framing.kind,
          depth: framing.depth,
          ...(spacing === undefined ? {} : { spacing }),
        },
      }
    }
    case 'interior': {
      if (thickness !== null)
        return { interior: { finish: layers.interior?.finish ?? 'drywall', thickness } }
      const finish = value as WallAssemblyInteriorFinish
      return {
        interior: {
          finish,
          thickness: finish === 'none' ? 0 : (layers.interior?.thickness ?? GYPSUM_HALF),
        },
      }
    }
    default:
      return null
  }
}
