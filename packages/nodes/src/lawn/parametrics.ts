import {
  LAWN_LIMITS,
  type LawnFlower,
  LawnNode,
  type LawnStroke,
  type ParametricDescriptor,
  type ParamField,
  type ParamGroup,
  type ParamText,
  type ParamValues,
  type SceneApi,
} from '@pascal-app/core'
import { entryKey, entryRows } from '../shared/entry-fields'
import { LawnStrokeOptions } from './stroke-options'

const SEASONS: Record<LawnNode['season'], ParamText> = {
  spring: /* i18n */ { id: 'node.lawn.season.spring', message: 'Spring' },
  summer: /* i18n */ { id: 'node.lawn.season.summer', message: 'Summer' },
  autumn: /* i18n */ { id: 'node.lawn.season.autumn', message: 'Autumn' },
  winter: /* i18n */ { id: 'node.lawn.season.winter', message: 'Winter' },
}
const SPECIES: Record<LawnFlower['species'], ParamText> = {
  daisy: /* i18n */ { id: 'node.lawn.flower.daisy', message: 'Daisy' },
  clover: /* i18n */ { id: 'node.lawn.flower.clover', message: 'Clover' },
  yarrow: /* i18n */ { id: 'node.lawn.flower.yarrow', message: 'Yarrow' },
}
const EFFECTS: Record<LawnStroke['effect'], ParamText> = {
  bare: /* i18n */ { id: 'node.lawn.effect.bare', message: 'Bare ground' },
  grass: /* i18n */ { id: 'node.lawn.effect.grass', message: 'Restore grass' },
  taller: /* i18n */ { id: 'node.lawn.effect.taller', message: 'Taller grass' },
  shorter: /* i18n */ { id: 'node.lawn.effect.shorter', message: 'Shorter grass' },
  'more-flowers': /* i18n */ { id: 'node.lawn.effect.moreFlowers', message: 'More flowers' },
  'fewer-flowers': /* i18n */ { id: 'node.lawn.effect.fewerFlowers', message: 'Fewer flowers' },
}

const rows = entryRows<LawnNode>('flowers', LawnNode, { customColor: ['color', '#fff4dd'] })

/** Writes the list as it is edited from the scene's own, if the lawn stays one it accepts. */
function editFlowers(
  id: LawnNode['id'],
  sceneApi: SceneApi,
  edit: (flowers: LawnFlower[]) => LawnFlower[],
) {
  const lawn = sceneApi.get<LawnNode>(id)
  const fields = lawn && rows.write(lawn, edit(lawn.flowers))
  if (fields) sceneApi.update(id, fields)
}

const mixGroup = (lawn: LawnNode, sceneApi: SceneApi): ParamGroup<ParamValues> => ({
  label: 'Flower mix',
  fields: [
    {
      key: 'season',
      kind: 'enum',
      label: /* i18n */ { id: 'node.lawn.parameters.season', message: 'Season' },
      options: Object.keys(SEASONS),
      optionLabels: SEASONS,
    },
    {
      key: 'flowers',
      kind: 'list',
      hint: /* i18n */ {
        id: 'node.lawn.flowers.help',
        message:
          'Choose up to three species and a positive flower density. Flowers are off until you choose them; winter has no blooms.',
      },
      items: lawn.flowers.map((flower, index) => ({
        key: String(index),
        label: SPECIES[flower.species],
        onRemove: () =>
          editFlowers(lawn.id, sceneApi, (flowers) => flowers.filter((_, at) => at !== index)),
      })),
      add: [
        {
          label: /* i18n */ { id: 'node.lawn.flowers.add', message: 'Add flower species' },
          unavailable:
            lawn.flowers.length >= LAWN_LIMITS.maxSpecies
              ? /* i18n */ {
                  id: 'node.lawn.flowers.most',
                  message: 'A lawn takes at most {max} flower species.',
                  values: { max: LAWN_LIMITS.maxSpecies },
                }
              : undefined,
          onClick: () =>
            editFlowers(lawn.id, sceneApi, (flowers) => [
              ...flowers,
              { species: 'daisy', share: 1 },
            ]),
        },
      ],
    },
  ],
})

function flowerGroup(flower: LawnFlower, index: number): ParamGroup<ParamValues> {
  const at = (field: string) => entryKey('flowers', index, field)
  const color: ParamField<ParamValues> = {
    key: at('color'),
    kind: 'color',
    label: /* i18n */ { id: 'node.lawn.flowers.color', message: 'Flower color' },
  }
  return {
    label: `Flower ${index + 1}`,
    fields: [
      {
        key: at('species'),
        kind: 'enum',
        label: /* i18n */ { id: 'node.lawn.flowers.species', message: 'Species' },
        options: Object.keys(SPECIES),
        optionLabels: SPECIES,
      },
      {
        key: at('share'),
        kind: 'number',
        label: /* i18n */ { id: 'node.lawn.flowers.share', message: 'Relative share' },
        min: 0.01,
        max: 100,
        step: 0.1,
        precision: 2,
      },
      {
        key: at('customColor'),
        kind: 'boolean',
        label: /* i18n */ { id: 'node.lawn.flowers.customColor', message: 'Custom flower color' },
      },
      ...(flower.color === undefined ? [] : [color]),
    ],
  }
}

const strokesGroup = (lawn: LawnNode, sceneApi: SceneApi): ParamGroup<ParamValues> => ({
  label: 'Brush strokes',
  fields: [
    { key: 'brush', kind: 'custom', component: LawnStrokeOptions as never },
    {
      key: 'strokes',
      kind: 'list',
      items: lawn.strokes.map((stroke, index) => ({
        key: String(index),
        label: /* i18n */ {
          id: 'node.lawn.strokes.numbered',
          message: '{number}. {effect}',
          values: { number: index + 1, effect: EFFECTS[stroke.effect] },
        },
        onRemove: () => {
          const live = sceneApi.get<LawnNode>(lawn.id)
          if (live?.strokes === lawn.strokes)
            sceneApi.update(lawn.id, { strokes: live.strokes.filter((_, at) => at !== index) })
        },
      })),
    },
  ],
})

const grassGroups: ParametricDescriptor<LawnNode>['groups'] = [
  {
    label: 'Grass',
    fields: [
      {
        key: 'height',
        label: 'Height',
        kind: 'number',
        unit: 'm',
        min: LAWN_LIMITS.minHeight,
        max: LAWN_LIMITS.maxHeight,
        step: 0.01,
      },
      {
        key: 'bladeWidth',
        label: 'Blade width',
        kind: 'number',
        unit: 'm',
        min: LAWN_LIMITS.minBladeWidth,
        max: LAWN_LIMITS.maxBladeWidth,
        step: 0.001,
      },
      {
        key: 'density',
        label: 'Blades per square meter',
        kind: 'number',
        min: LAWN_LIMITS.minDensity,
        max: LAWN_LIMITS.maxDensity,
        step: 1,
      },
      {
        key: 'roughness',
        label: 'Roughness',
        kind: 'number',
        min: 0,
        max: 1,
        step: 0.05,
      },
      {
        key: 'color',
        label: 'Grass color',
        kind: 'color',
      },
      {
        key: 'edgeFade',
        label: 'Soft edge',
        kind: 'number',
        unit: 'm',
        min: 0,
        max: LAWN_LIMITS.maxEdgeFade,
        step: 0.01,
      },
      {
        key: 'wind',
        label: 'Wind',
        kind: 'number',
        min: 0,
        max: 1,
        step: 0.05,
      },
      {
        key: 'seed',
        label: 'Seed',
        kind: 'number',
        min: -2147483648,
        max: 2147483647,
        step: 1,
      },
    ],
  },
  {
    label: 'Flowers',
    fields: [
      {
        key: 'flowerDensity',
        label: 'Flower heads per square meter',
        kind: 'number',
        min: 0,
        max: LAWN_LIMITS.maxFlowerDensity,
        step: 0.1,
      },
    ],
  },
]

export const lawnParametrics: ParametricDescriptor<LawnNode> = {
  groups: grassGroups,
  extractionGroups: [
    'Flower mix',
    ...Array.from({ length: LAWN_LIMITS.maxSpecies }, (_, index) => `Flower ${index + 1}`),
    'Brush strokes',
  ].map((label) => ({ label, fields: [] })),
  target: {
    ...rows,
    groups: (lawn, { sceneApi }) => [
      ...(grassGroups as ParamGroup<ParamValues>[]),
      mixGroup(lawn, sceneApi),
      ...lawn.flowers.map(flowerGroup),
      strokesGroup(lawn, sceneApi),
    ],
  },
}
