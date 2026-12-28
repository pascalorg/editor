import {
  type ParametricDescriptor,
  type ParamField,
  type ParamGroup,
  type ParamText,
  type ParamValues,
  PLANTING_LIMITS,
  PlantingNode,
  PlantingSpecies,
  type SceneApi,
  useScene,
} from '@pascal-app/core'
import { entryKey, entryRows } from '../shared/entry-fields'
import { PlantingAreaControl } from './area-control'

type Plant = PlantingNode['plants'][number]

const HABITS: Record<Plant['habit'], ParamText> = {
  mound: /* i18n */ { id: 'node.planting.plants.habit.mound', message: 'Mound' },
  ball: /* i18n */ { id: 'node.planting.plants.habit.ball', message: 'Ball' },
  spike: /* i18n */ { id: 'node.planting.plants.habit.spike', message: 'Spike' },
  tuft: /* i18n */ { id: 'node.planting.plants.habit.tuft', message: 'Tuft' },
  carpet: /* i18n */ { id: 'node.planting.plants.habit.carpet', message: 'Carpet' },
}
const LAYERS: Record<Plant['layer'], ParamText> = {
  back: /* i18n */ { id: 'node.planting.plants.layer.back', message: 'Back' },
  mid: /* i18n */ { id: 'node.planting.plants.layer.mid', message: 'Middle' },
  edge: /* i18n */ { id: 'node.planting.plants.layer.edge', message: 'Edge' },
}

const rows = entryRows<PlantingNode>('plants', PlantingNode, {
  flowers: ['flowerColor', '#8062bf'],
})

/** Validates the whole list before one write; a refused edit leaves the bed as it was. */
export function editPlantingPlants(
  id: PlantingNode['id'],
  sceneApi: SceneApi,
  edit: (plants: Plant[]) => Plant[],
): boolean {
  const node = sceneApi.get(id)
  if (node?.type !== 'planting') return false
  const fields = rows.write(node, edit(node.plants.map((plant) => ({ ...plant }))))
  if (fields) sceneApi.update(id, fields)
  return !!fields
}

const plantsGroup = (bed: PlantingNode, sceneApi: SceneApi): ParamGroup<ParamValues> => ({
  label: 'Plants',
  fields: [
    {
      key: 'plants',
      kind: 'list',
      hint: /* i18n */ {
        id: 'node.planting.plants.help',
        message:
          'One to eight plant types. Back is away from the seen side (+Z); edge is nearest it. Spread is the mature width; spacing and relative share control the mix.',
      },
      items: bed.plants.map((plant, index) => ({
        key: String(index),
        label: /* i18n */ {
          id: 'node.planting.plants.plant',
          message: 'Plant {number}',
          values: { number: index + 1 },
        },
        detail: HABITS[plant.habit],
        // A bed keeps one plant.
        onRemove:
          bed.plants.length > 1
            ? () =>
                void editPlantingPlants(bed.id, sceneApi, (plants) =>
                  plants.filter((_, at) => at !== index),
                )
            : undefined,
      })),
      add: [
        {
          label: /* i18n */ { id: 'node.planting.plants.add', message: 'Add plant' },
          unavailable:
            bed.plants.length >= PLANTING_LIMITS.maxSpecies
              ? /* i18n */ {
                  id: 'node.planting.plants.most',
                  message: 'A bed takes at most {max} plant types.',
                  values: { max: PLANTING_LIMITS.maxSpecies },
                }
              : undefined,
          onClick: () =>
            void editPlantingPlants(bed.id, sceneApi, (plants) => [
              ...plants,
              PlantingSpecies.parse({}),
            ]),
        },
      ],
    },
  ],
})

function plantGroup(plant: Plant, index: number): ParamGroup<ParamValues> {
  const at = (field: string) => entryKey('plants', index, field)
  const size = (
    field: string,
    label: ParamText,
    min: number,
    max: number,
    unit?: string,
  ): ParamField<ParamValues> => ({
    key: at(field),
    label,
    kind: 'number',
    min,
    max,
    unit,
    step: 0.01,
  })
  return {
    label: `Plant ${index + 1}`,
    fields: [
      {
        key: at('habit'),
        kind: 'enum',
        label: /* i18n */ { id: 'node.planting.plants.habit', message: 'Habit' },
        options: Object.keys(HABITS),
        optionLabels: HABITS,
      },
      {
        key: at('layer'),
        kind: 'enum',
        label: /* i18n */ { id: 'node.planting.plants.layer', message: 'Layer' },
        options: Object.keys(LAYERS),
        optionLabels: LAYERS,
      },
      size(
        'height',
        /* i18n */ { id: 'node.planting.plants.height', message: 'Height' },
        PLANTING_LIMITS.minHeight,
        PLANTING_LIMITS.maxHeight,
        'm',
      ),
      size(
        'spread',
        /* i18n */ { id: 'node.planting.plants.spread', message: 'Spread' },
        PLANTING_LIMITS.minSpread,
        PLANTING_LIMITS.maxSpread,
        'm',
      ),
      size(
        'spacing',
        /* i18n */ { id: 'node.planting.plants.spacing', message: 'Spacing' },
        PLANTING_LIMITS.minSpacing,
        PLANTING_LIMITS.maxSpacing,
        'm',
      ),
      size(
        'share',
        /* i18n */ { id: 'node.planting.plants.share', message: 'Relative share' },
        0.01,
        100,
      ),
      {
        key: at('leafColor'),
        kind: 'color',
        label: /* i18n */ { id: 'node.planting.plants.leafColour', message: 'Leaf color' },
      },
      {
        key: at('flowers'),
        kind: 'boolean',
        label: /* i18n */ { id: 'node.planting.plants.flowers', message: 'Flowers' },
      },
      ...(plant.flowerColor === undefined
        ? []
        : [
            {
              key: at('flowerColor'),
              kind: 'color',
              label: /* i18n */ {
                id: 'node.planting.plants.flowerColour',
                message: 'Flower color',
              },
            } satisfies ParamField<ParamValues>,
          ]),
    ],
  }
}

const bedGroups: ParametricDescriptor<PlantingNode>['groups'] = [
  {
    label: 'Layout',
    fields: [
      {
        key: 'area',
        kind: 'custom',
        component: PlantingAreaControl,
        visibleIf: (node) => node.area !== undefined,
      },
      {
        key: 'pattern',
        kind: 'enum',
        options: ['drifts', 'mixed', 'rows'],
        display: 'segmented',
      },
      { key: 'seed', kind: 'number', min: -2147483648, max: 2147483647, step: 1 },
    ],
  },
  {
    label: 'Ground',
    fields: [
      { key: 'ground', kind: 'enum', options: ['soil', 'mulch', 'none'], display: 'segmented' },
      { key: 'edging', kind: 'enum', options: ['none', 'steel', 'stone'], display: 'segmented' },
    ],
  },
]

export const plantingParametrics: ParametricDescriptor<PlantingNode> = {
  groups: bedGroups,
  extractionGroups: [
    'Plants',
    ...Array.from({ length: PLANTING_LIMITS.maxSpecies }, (_, index) => `Plant ${index + 1}`),
  ].map((label) => ({ label, fields: [] })),
  target: {
    ...rows,
    groups: (bed, { sceneApi }) => [
      ...(bedGroups as ParamGroup<ParamValues>[]),
      plantsGroup(bed, sceneApi),
      ...bed.plants.map(plantGroup),
    ],
  },
  actions: [
    {
      label: 'Randomise',
      onClick: (node) => {
        const next = Math.floor(Math.random() * 10_000)
        useScene
          .getState()
          .updateNode(node.id, { seed: next === node.seed ? (next + 1) % 10_000 : next })
      },
    },
  ],
}
