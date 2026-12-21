'use client'

import {
  PLANTING_LIMITS,
  PLANTING_MIX_IDS,
  PLANTING_MIXES,
  PLANTING_PRESET_IDS,
  type PlantingMixId,
  PlantingNode,
  type PlantingPresetId,
  PlantingSpecies,
  plantingBedInputs,
  plantingFacts,
  plantingPreset,
  plantingSiteInputs,
  useLiveNodeOverrides,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { PanelSection, SelectControl, SliderControl, ToggleControl } from '@pascal-app/editor'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'

type Species = PlantingNode['plants'][number]
type NumberField = 'height' | 'spread' | 'spacing' | 'share'
const DEFAULT_FLOWER_COLOR = '#8062bf'

/** Validate the whole list before one write; a refused edit leaves the bed as it was. */
export function editPlantingPlants(
  id: PlantingNode['id'],
  edit: (plants: Species[]) => Species[],
): boolean {
  const node = useScene.getState().nodes[id]
  if (node?.type !== 'planting') return false
  const parsed = PlantingNode.safeParse({
    ...node,
    plants: edit(node.plants.map((plant) => ({ ...plant }))),
  })
  if (!parsed.success) return false
  useScene.getState().updateNode(id, { plants: parsed.data.plants })
  return true
}

const CARPET_HEIGHT = 0.12

/** A groundcover is ankle high and a shrub is not, so crossing between them brings a height along. */
export function withHabit(plant: Species, habit: Species['habit']): Species {
  const low = Math.min(plant.height, CARPET_HEIGHT)
  if (habit === 'carpet') return { ...plant, habit, height: low }
  if (plant.habit === 'carpet' && plant.height <= Math.max(CARPET_HEIGHT, plant.spread * 0.5))
    return { ...plant, habit, height: Math.max(plant.height, Math.min(0.9, plant.spread)) }
  return { ...plant, habit }
}

function SpeciesNumber({
  id,
  index,
  field,
  value,
  min,
  max,
}: {
  id: PlantingNode['id']
  index: number
  field: NumberField
  value: number
  min: number
  max: number
}) {
  const i18n = usePascalI18n()
  const clear = useCallback(() => {
    useLiveNodeOverrides.getState().clear(id)
    useScene.getState().markDirty(id)
  }, [id])
  const labels: Record<NumberField, string> = {
    height: i18n._({ id: 'node.planting.plants.height', message: 'Height' }),
    spread: i18n._({ id: 'node.planting.plants.spread', message: 'Spread' }),
    spacing: i18n._({ id: 'node.planting.plants.spacing', message: 'Spacing' }),
    share: i18n._({ id: 'node.planting.plants.share', message: 'Relative share' }),
  }
  const preview = useCallback(
    (next: number) => {
      const node = useScene.getState().nodes[id]
      if (node?.type !== 'planting') return
      const plants = node.plants.map((plant, at) =>
        at === index ? { ...plant, [field]: next } : plant,
      )
      useLiveNodeOverrides.getState().set(id, { plants })
      useScene.getState().markDirty(id)
    },
    [id, index, field],
  )
  const commit = useCallback(
    (next: number) => {
      editPlantingPlants(id, (plants) =>
        plants.map((plant, at) => (at === index ? { ...plant, [field]: next } : plant)),
      )
      clear()
    },
    [id, index, field, clear],
  )
  return (
    <SliderControl
      label={labels[field]}
      max={max}
      min={min}
      onCancel={clear}
      onChange={preview}
      onCommit={commit}
      precision={2}
      restoreOnCommit={false}
      step={0.01}
      unit={field === 'share' ? '' : 'm'}
      value={value}
    />
  )
}

type I18n = ReturnType<typeof usePascalI18n>

/** Library names in the reader's language; the chosen name is then the bed's own. */
function presetNames(i18n: I18n): Record<PlantingPresetId, string> {
  return {
    lavender: i18n._({ id: 'node.planting.preset.lavender', message: 'Lavender' }),
    rosemary: i18n._({ id: 'node.planting.preset.rosemary', message: 'Rosemary' }),
    salvia: i18n._({ id: 'node.planting.preset.salvia', message: 'Salvia' }),
    foxglove: i18n._({ id: 'node.planting.preset.foxglove', message: 'Foxglove' }),
    catmint: i18n._({ id: 'node.planting.preset.catmint', message: 'Catmint' }),
    geranium: i18n._({ id: 'node.planting.preset.geranium', message: 'Hardy geranium' }),
    coneflower: i18n._({ id: 'node.planting.preset.coneflower', message: 'Coneflower' }),
    rudbeckia: i18n._({ id: 'node.planting.preset.rudbeckia', message: 'Black-eyed Susan' }),
    rose: i18n._({ id: 'node.planting.preset.rose', message: 'Shrub rose' }),
    hydrangea: i18n._({ id: 'node.planting.preset.hydrangea', message: 'Hydrangea' }),
    box: i18n._({ id: 'node.planting.preset.box', message: 'Box ball' }),
    hosta: i18n._({ id: 'node.planting.preset.hosta', message: 'Hosta' }),
    fern: i18n._({ id: 'node.planting.preset.fern', message: 'Fern' }),
    reedGrass: i18n._({ id: 'node.planting.preset.reedGrass', message: 'Feather reed grass' }),
    fountainGrass: i18n._({ id: 'node.planting.preset.fountainGrass', message: 'Fountain grass' }),
    blueFescue: i18n._({ id: 'node.planting.preset.blueFescue', message: 'Blue fescue' }),
    thyme: i18n._({ id: 'node.planting.preset.thyme', message: 'Creeping thyme' }),
    periwinkle: i18n._({ id: 'node.planting.preset.periwinkle', message: 'Periwinkle' }),
  }
}

function mixNames(i18n: I18n): Record<PlantingMixId, string> {
  return {
    cottage: i18n._({ id: 'node.planting.mix.cottage', message: 'Cottage' }),
    prairie: i18n._({ id: 'node.planting.mix.prairie', message: 'Prairie' }),
    mediterranean: i18n._({ id: 'node.planting.mix.mediterranean', message: 'Mediterranean' }),
    shade: i18n._({ id: 'node.planting.mix.shade', message: 'Shade' }),
    formal: i18n._({ id: 'node.planting.mix.formal', message: 'Formal' }),
  }
}

export function namedPreset(id: PlantingPresetId, names: Record<PlantingPresetId, string>) {
  return { ...plantingPreset(id), name: names[id] }
}

function automaticName(plant: Species, i18n: I18n): string {
  const flowers = plant.flowerColor !== undefined
  switch (plant.habit) {
    case 'ball':
      return i18n._({ id: 'node.planting.plants.auto.ball', message: 'Clipped ball' })
    case 'spike':
      return flowers
        ? i18n._({ id: 'node.planting.plants.auto.spike', message: 'Flower spikes' })
        : i18n._({ id: 'node.planting.plants.auto.leafySpike', message: 'Leafy spikes' })
    case 'tuft':
      return i18n._({ id: 'node.planting.plants.auto.tuft', message: 'Ornamental grass' })
    case 'carpet':
      return flowers
        ? i18n._({
            id: 'node.planting.plants.auto.floweringCarpet',
            message: 'Flowering groundcover',
          })
        : i18n._({ id: 'node.planting.plants.auto.carpet', message: 'Groundcover' })
    default:
      return flowers
        ? i18n._({ id: 'node.planting.plants.auto.floweringMound', message: 'Flowering shrub' })
        : i18n._({ id: 'node.planting.plants.auto.mound', message: 'Leafy shrub' })
  }
}

/**
 * What each plant is called in the panel: the owner's name for it, or one that describes it. A
 * described name is never saved, so it follows the plant's form and the reader's language.
 */
export function plantLabels(plants: readonly Species[], i18n: I18n): string[] {
  const taken = new Set(plants.flatMap(({ name }) => (name ? [name] : [])))
  return plants.map((plant) => {
    if (plant.name) return plant.name
    const base = automaticName(plant, i18n)
    let label = base
    for (let number = 2; taken.has(label); number++) label = `${base} ${number}`
    taken.add(label)
    return label
  })
}

function SpeciesName({
  value,
  label,
  onCommit,
}: {
  value?: string
  label: string
  onCommit: (name?: string) => void
}) {
  const i18n = usePascalI18n()
  const [draft, setDraft] = useState(label)
  useEffect(() => setDraft(label), [label])
  const commit = () => {
    const typed = draft.trim().slice(0, 60)
    // Emptied, or left as it was: an unnamed plant keeps its automatic name.
    const next = typed === label ? value : typed || undefined
    if (next !== value) onCommit(next)
    else setDraft(label)
  }
  // Enter submits the form, which leaves the field; leaving it saves the name.
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        event.currentTarget.querySelector('input')?.blur()
      }}
    >
      <label className="flex items-center justify-between gap-2 text-xs">
        {i18n._({ id: 'node.planting.plants.name', message: 'Name' })}
        <input
          className="h-7 min-w-0 flex-1 rounded-[7px] bg-control px-2 text-right text-[13px] shadow-control"
          maxLength={60}
          onBlur={commit}
          onChange={(event) => setDraft(event.target.value)}
          value={draft}
        />
      </label>
    </form>
  )
}

function SpeciesRow({
  node,
  plant,
  index,
  label,
  count,
}: {
  node: PlantingNode
  plant: Species
  index: number
  label: string
  count?: number
}) {
  const i18n = usePascalI18n()
  const update = (patch: Partial<Species>) =>
    editPlantingPlants(node.id, (plants) =>
      plants.map((entry, at) => (at === index ? { ...entry, ...patch } : entry)),
    )
  return (
    <fieldset className="space-y-2 rounded-lg border border-border p-3">
      <legend className="px-1 text-xs font-medium">
        {label}
        {count !== undefined &&
          i18n._({
            id: 'node.planting.plants.count',
            message: ' · {count, plural, one {# plant} other {# plants}}',
            values: { count },
          })}
      </legend>
      <SpeciesName
        label={label}
        onCommit={(name) =>
          editPlantingPlants(node.id, (plants) =>
            plants.map((entry, at) => {
              if (at !== index) return entry
              const { name: _old, ...rest } = entry
              return name ? { ...rest, name } : rest
            }),
          )
        }
        value={plant.name}
      />
      <SelectControl
        label={i18n._({ id: 'node.planting.plants.habit', message: 'Habit' })}
        onChange={(habit) => update(withHabit(plant, habit))}
        options={[
          {
            value: 'mound',
            label: i18n._({ id: 'node.planting.plants.habit.mound', message: 'Mound' }),
          },
          {
            value: 'ball',
            label: i18n._({ id: 'node.planting.plants.habit.ball', message: 'Ball' }),
          },
          {
            value: 'spike',
            label: i18n._({ id: 'node.planting.plants.habit.spike', message: 'Spike' }),
          },
          {
            value: 'tuft',
            label: i18n._({ id: 'node.planting.plants.habit.tuft', message: 'Tuft' }),
          },
          {
            value: 'carpet',
            label: i18n._({ id: 'node.planting.plants.habit.carpet', message: 'Carpet' }),
          },
        ]}
        value={plant.habit}
      />
      <SelectControl
        label={i18n._({ id: 'node.planting.plants.layer', message: 'Layer' })}
        onChange={(layer) => update({ layer })}
        options={[
          {
            value: 'back',
            label: i18n._({ id: 'node.planting.plants.layer.back', message: 'Back' }),
          },
          {
            value: 'mid',
            label: i18n._({ id: 'node.planting.plants.layer.mid', message: 'Middle' }),
          },
          {
            value: 'edge',
            label: i18n._({ id: 'node.planting.plants.layer.edge', message: 'Edge' }),
          },
        ]}
        value={plant.layer}
      />
      <SpeciesNumber
        field="height"
        id={node.id}
        index={index}
        max={PLANTING_LIMITS.maxHeight}
        min={PLANTING_LIMITS.minHeight}
        value={plant.height}
      />
      <SpeciesNumber
        field="spread"
        id={node.id}
        index={index}
        max={PLANTING_LIMITS.maxSpread}
        min={PLANTING_LIMITS.minSpread}
        value={plant.spread}
      />
      <SpeciesNumber
        field="spacing"
        id={node.id}
        index={index}
        max={PLANTING_LIMITS.maxSpacing}
        min={PLANTING_LIMITS.minSpacing}
        value={plant.spacing}
      />
      <SpeciesNumber
        field="share"
        id={node.id}
        index={index}
        max={100}
        min={0.01}
        value={plant.share}
      />
      <label className="flex items-center justify-between text-xs">
        {i18n._({ id: 'node.planting.plants.leafColour', message: 'Leaf color' })}
        <input
          onChange={(event) => update({ leafColor: event.target.value })}
          type="color"
          value={plant.leafColor}
        />
      </label>
      <ToggleControl
        checked={plant.flowerColor !== undefined}
        label={i18n._({ id: 'node.planting.plants.flowers', message: 'Flowers' })}
        onChange={(checked) => update({ flowerColor: checked ? DEFAULT_FLOWER_COLOR : undefined })}
      />
      {plant.flowerColor && (
        <label className="flex items-center justify-between text-xs">
          {i18n._({ id: 'node.planting.plants.flowerColour', message: 'Flower color' })}
          <input
            onChange={(event) => update({ flowerColor: event.target.value })}
            type="color"
            value={plant.flowerColor}
          />
        </label>
      )}
      <button
        className="rounded-full border border-border px-3 py-1 text-xs disabled:opacity-40"
        disabled={node.plants.length <= 1}
        onClick={() =>
          editPlantingPlants(node.id, (plants) => plants.filter((_, at) => at !== index))
        }
        type="button"
      >
        {i18n._({ id: 'node.planting.plants.remove', message: 'Remove plant' })}
      </button>
    </fieldset>
  )
}

type SceneNodes = ReturnType<typeof useScene.getState>['nodes']

/**
 * The same retained scatter the bed draws, so the list is what gets planted. Laying a bed out
 * costs about a frame, so it is redone only when the bed or something near it changes.
 */
function usePlantingFacts(planting: PlantingNode) {
  const readInputs = useMemo(() => {
    let seen: SceneNodes | undefined
    let inputs: unknown[] = []
    return ({ nodes }: { nodes: SceneNodes }) => {
      if (nodes !== seen) {
        seen = nodes
        const site = planting.parentId ? plantingSiteInputs(planting.parentId, nodes) : null
        inputs = plantingBedInputs(planting, site)
      }
      return inputs
    }
  }, [planting])
  const inputs = useScene(useShallow(readInputs))
  // biome-ignore lint/correctness/useExhaustiveDependencies: inputs stands for every scene node the layout reads.
  return useMemo(() => plantingFacts(planting, useScene.getState().nodes), [planting, inputs])
}

export default function PlantingPlantsPanel({ node }: { node: PlantingNode }) {
  const i18n = usePascalI18n()
  const current = useScene((state) => state.nodes[node.id])
  const planting = current?.type === 'planting' ? current : node
  const facts = usePlantingFacts(planting)
  const presets = presetNames(i18n)
  const mixes = mixNames(i18n)
  const labels = plantLabels(planting.plants, i18n)
  const full = planting.plants.length >= PLANTING_LIMITS.maxSpecies
  return (
    <PanelSection title={i18n._({ id: 'node.planting.plants.title', message: 'Plants' })}>
      <p className="mb-3 text-xs text-muted-foreground">
        {i18n._({
          id: 'node.planting.plants.help',
          message:
            'One to eight plant types. Back is away from the seen side (+Z); edge is nearest it. Spread is the mature width; spacing and relative share control the mix.',
        })}
      </p>
      <div className="space-y-3">
        <SelectControl<PlantingMixId | ''>
          label={i18n._({ id: 'node.planting.plants.mix', message: 'Use a mix' })}
          onChange={(mix) => {
            if (!mix) return
            editPlantingPlants(planting.id, () =>
              PLANTING_MIXES[mix].plants.map((id) => namedPreset(id, presets)),
            )
          }}
          options={PLANTING_MIX_IDS.map((id) => ({ value: id, label: mixes[id] }))}
          value=""
        />
        <p className="text-xs text-muted-foreground">
          {i18n._({
            id: 'node.planting.plants.total',
            message: '{count, plural, one {# plant} other {# plants}} in this bed',
            values: { count: facts.plants },
          })}
        </p>
        {planting.plants.map((plant, index) => (
          <SpeciesRow
            count={facts.bySpecies[index]?.count}
            index={index}
            key={`${planting.id}-${index}`}
            label={labels[index] as string}
            node={planting}
            plant={plant}
          />
        ))}
        {!full && (
          <SelectControl<PlantingPresetId | ''>
            label={i18n._({
              id: 'node.planting.plants.addFromLibrary',
              message: 'Add from library',
            })}
            onChange={(id) => {
              if (!id) return
              editPlantingPlants(planting.id, (plants) => [...plants, namedPreset(id, presets)])
            }}
            options={PLANTING_PRESET_IDS.map((id) => ({ value: id, label: presets[id] }))}
            value=""
          />
        )}
        <button
          className="rounded-full border border-border px-3 py-1 text-xs disabled:opacity-40"
          disabled={full}
          onClick={() =>
            editPlantingPlants(planting.id, (plants) => [...plants, PlantingSpecies.parse({})])
          }
          type="button"
        >
          {i18n._({ id: 'node.planting.plants.add', message: 'Add plant' })}
        </button>
      </div>
    </PanelSection>
  )
}
