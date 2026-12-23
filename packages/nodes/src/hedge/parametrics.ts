import {
  type AnyNode,
  HEDGE_EDGINGS,
  HEDGE_LIMITS,
  HEDGE_PLANTS,
  HEDGE_PROFILES,
  HEDGE_SPECIES,
  HEDGE_WEATHERS,
  type HedgeNode,
  type HedgePlant,
  hedgeLeafDirectionOf,
  hedgePlantOf,
  hedgeSeasonLeafColor,
  type MessageDescriptor,
  type ParametricDescriptor,
  type ParamGroup,
  type ParamPresetOption,
  type ParamValues,
  useScene,
} from '@pascal-app/core'
import { hedgeBodyShade, hexOfLinear } from './hedge-mesh'

const PLANT_NAMES: Record<HedgePlant, MessageDescriptor> = {
  default: /* i18n */ { id: 'node.hedge.species.default', message: 'Default' },
  boxwood: /* i18n */ { id: 'node.hedge.species.boxwood', message: 'Boxwood' },
  yew: /* i18n */ { id: 'node.hedge.species.yew', message: 'Yew' },
  privet: /* i18n */ { id: 'node.hedge.species.privet', message: 'Privet' },
  laurel: /* i18n */ { id: 'node.hedge.species.laurel', message: 'Laurel' },
  beech: /* i18n */ { id: 'node.hedge.species.beech', message: 'Beech' },
  copperBeech: /* i18n */ { id: 'node.hedge.species.copperBeech', message: 'Copper beech' },
  hornbeam: /* i18n */ { id: 'node.hedge.species.hornbeam', message: 'Hornbeam' },
  leylandii: /* i18n */ { id: 'node.hedge.species.leylandii', message: 'Leylandii' },
}

/** One card per plant; choosing one also writes its look (see `deriveHedgeEdit`). */
const PLANT_PRESETS: readonly ParamPresetOption<HedgeNode>[] = HEDGE_PLANTS.map((plant) => ({
  id: plant,
  label: PLANT_NAMES[plant],
  patch: { species: plant },
}))

/** Summer first: a hedge that sets no season is shown in summer, and the list reads it so. */
const SEASON_OPTIONS = ['summer', 'autumn', 'winter', 'spring'] as const

const LEAF_DIRECTION_KEYS = ['leafTilt', 'leafLean', 'leafWander'] as const
type LeafDirectionKey = (typeof LEAF_DIRECTION_KEYS)[number]
const isLeafDirectionKey = (key: string): key is LeafDirectionKey =>
  (LEAF_DIRECTION_KEYS as readonly string[]).includes(key)

/** Fields a slider drags, so the inspector can preview them live. */
const SLIDER_KEYS = new Set([
  'height',
  'width',
  'clip',
  'seed',
  'leafSize',
  'leafDensity',
  ...LEAF_DIRECTION_KEYS,
  'colorVariation',
  'trunkHeight',
  'trunkSpacing',
  'edgingWidth',
  'edgingOffset',
])

/**
 * What an inspector edit also changes. Choosing a plant writes its usual leaf size, its colour
 * in the hedge's season and its section, which stay editable, and clears any leaf direction set
 * for the last plant; Default is the plain foliage and changes nothing else. Choosing a season
 * writes the leaf colour its plant shows then and lets the body follow the leaves again, so the
 * leaf colour picker always shows what the hedge is drawn in.
 */
export function deriveHedgeEdit(
  next: HedgeNode,
  patch: Partial<HedgeNode>,
  previous?: HedgeNode,
): Partial<HedgeNode> {
  const plant = hedgePlantOf(next.species)
  const season = next.season ?? 'summer'
  if ('species' in patch && (!previous || hedgePlantOf(previous.species) !== plant)) {
    const direction = { leafTilt: undefined, leafLean: undefined, leafWander: undefined }
    if (plant === 'default') return direction
    return { ...HEDGE_SPECIES[plant], leafColor: hedgeSeasonLeafColor(plant, season), ...direction }
  }
  if ('season' in patch && (!previous || (previous.season ?? 'summer') !== season)) {
    return { leafColor: hedgeSeasonLeafColor(plant, season), bodyColor: undefined }
  }
  return {}
}

/** The value a field shows: what the hedge is drawn with, its own or its plant's. */
export function hedgeFieldValue(node: HedgeNode, key: string): unknown {
  const plant = hedgePlantOf(node.species)
  if (key === 'species') return plant
  if (key === 'season') return node.season ?? 'summer'
  if (key === 'leafDensity') return node.leafDensity ?? 1
  if (isLeafDirectionKey(key)) return hedgeLeafDirectionOf(plant, node)[key]
  if (key === 'bodyColor') {
    return node.bodyColor ?? hexOfLinear(hedgeBodyShade(node.leafColor, plant))
  }
  return (node as Record<string, unknown>)[key]
}

const clearField = (node: HedgeNode, key: 'bodyColor' | LeafDirectionKey) => () =>
  useScene.getState().updateNode(node.id, { [key]: undefined } as Partial<AnyNode>)

const hedgeGroups: ParamGroup<HedgeNode>[] = [
  {
    label: 'Shape',
    fields: [
      {
        key: 'height',
        kind: 'number',
        unit: 'm',
        min: HEDGE_LIMITS.minHeight,
        max: HEDGE_LIMITS.maxHeight,
        step: 0.05,
      },
      {
        key: 'width',
        kind: 'number',
        unit: 'm',
        min: HEDGE_LIMITS.minWidth,
        max: HEDGE_LIMITS.maxWidth,
        step: 0.05,
      },
      { key: 'profile', kind: 'enum', options: HEDGE_PROFILES, display: 'segmented' },
      { key: 'clip', kind: 'number', min: 0, max: 1, step: 0.05 },
      { key: 'curve', label: 'Curved line', kind: 'boolean' },
      {
        key: 'closed',
        label: 'Closed ring',
        kind: 'boolean',
        visibleIf: (n) => n.path.length > 2,
      },
      { key: 'seed', kind: 'number', min: 0, max: 9999, step: 1 },
    ],
  },
  {
    label: 'Foliage',
    fields: [
      { key: 'species', kind: 'preset', match: 'key', presets: PLANT_PRESETS },
      {
        key: 'leafSize',
        label: 'Leaf size',
        kind: 'number',
        unit: 'm',
        min: HEDGE_LIMITS.minLeafSize,
        max: HEDGE_LIMITS.maxLeafSize,
        step: 0.01,
      },
      {
        key: 'leafDensity',
        kind: 'number',
        min: HEDGE_LIMITS.minLeafDensity,
        max: HEDGE_LIMITS.maxLeafDensity,
        step: 0.05,
        default: 1,
      },
      // Plain foliage stands leaf by leaf, each its own way: there is no sprig to point.
      {
        key: 'leafTilt',
        kind: 'number',
        min: 0,
        max: HEDGE_LIMITS.maxLeafTilt,
        step: 0.05,
        visibleIf: (n) => hedgePlantOf(n.species) !== 'default',
      },
      {
        key: 'leafLean',
        kind: 'number',
        min: HEDGE_LIMITS.minLeafLean,
        max: HEDGE_LIMITS.maxLeafLean,
        step: 0.05,
        visibleIf: (n) => hedgePlantOf(n.species) !== 'default',
      },
      {
        key: 'leafWander',
        kind: 'number',
        min: 0,
        max: HEDGE_LIMITS.maxLeafWander,
        step: 0.05,
        visibleIf: (n) => hedgePlantOf(n.species) !== 'default',
      },
      { key: 'leafColor', label: 'Leaf color', kind: 'color' },
      { key: 'bodyColor', kind: 'color' },
      {
        key: 'colorVariation',
        label: 'Color variation',
        kind: 'number',
        min: 0,
        max: 1,
        step: 0.05,
      },
    ],
  },
  {
    label: 'Season',
    fields: [{ key: 'season', kind: 'enum', options: SEASON_OPTIONS }],
  },
  {
    label: 'Weather',
    fields: [{ key: 'weather', kind: 'enum', options: HEDGE_WEATHERS, display: 'segmented' }],
  },
  {
    label: 'Stilts',
    fields: [
      { key: 'stilts', kind: 'boolean' },
      {
        key: 'trunkHeight',
        label: 'Trunk height',
        kind: 'number',
        unit: 'm',
        min: HEDGE_LIMITS.minTrunkHeight,
        max: HEDGE_LIMITS.maxTrunkHeight,
        step: 0.05,
        visibleIf: (n) => n.stilts,
      },
      {
        key: 'trunkSpacing',
        label: 'Trunk spacing',
        kind: 'number',
        unit: 'm',
        min: HEDGE_LIMITS.minTrunkSpacing,
        max: HEDGE_LIMITS.maxTrunkSpacing,
        step: 0.05,
        visibleIf: (n) => n.stilts,
      },
    ],
  },
  {
    label: 'Edging',
    fields: [
      { key: 'edging', kind: 'enum', options: HEDGE_EDGINGS, display: 'select' },
      {
        key: 'edgingWidth',
        label: 'Edging width',
        kind: 'number',
        unit: 'm',
        min: HEDGE_LIMITS.minEdgingWidth,
        max: HEDGE_LIMITS.maxEdgingWidth,
        step: 0.05,
        visibleIf: (n) => n.edging !== 'none',
      },
      {
        key: 'edgingOffset',
        label: 'Edging offset',
        kind: 'number',
        unit: 'm',
        min: 0,
        max: HEDGE_LIMITS.maxEdgingOffset,
        step: 0.05,
        visibleIf: (n) => n.edging !== 'none',
      },
    ],
  },
]

export const hedgeParametrics: ParametricDescriptor<HedgeNode> = {
  derive: (next, patch, previous) => deriveHedgeEdit(next, patch, previous),
  groups: hedgeGroups,
  // A single hedge shows its plant's own leaf direction and the body shade that follows its
  // leaves until it sets its own, each with a dot that goes back to following. The target
  // renderer does not read visibleIf, so fields hidden for this hedge are left out here.
  target: {
    groups: (node) =>
      hedgeGroups
        .map((group) => ({
          ...group,
          fields: group.fields
            .filter((field) => field.visibleIf?.(node) ?? true)
            .map((field) => {
              const key = String(field.key)
              if (key !== 'bodyColor' && !isLeafDirectionKey(key)) return field
              if (node[key] === undefined) return field
              return { ...field, overridden: true, resetOverride: clearField(node, key) }
            }),
        }))
        .filter((group) => group.fields.length > 0) as unknown as ParamGroup<ParamValues>[],
    value: (node, key) => hedgeFieldValue(node, key),
    preview: (node, patch) =>
      Object.keys(patch).every((key) => SLIDER_KEYS.has(key))
        ? (patch as Partial<HedgeNode>)
        : null,
    commit: (node, patch, { sceneApi }) => {
      const edit = patch as Partial<HedgeNode>
      const derived = deriveHedgeEdit({ ...node, ...edit }, edit, node)
      sceneApi.update(node.id, { ...edit, ...derived } as Partial<AnyNode>)
    },
  },
  actions: [
    {
      label: 'Randomise',
      // Another seed, another hedge of the same numbers: one write, one undo step.
      onClick: (hedge) => {
        const next = Math.floor(Math.random() * 10_000)
        useScene
          .getState()
          .updateNode(hedge.id, { seed: next === hedge.seed ? (next + 1) % 10_000 : next })
      },
    },
  ],
}
