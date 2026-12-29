import {
  type AnyNode,
  defaultI18n,
  LAWN_LIMITS,
  LawnBuildError,
  LawnNode,
  type MessageDescriptor,
  planLawn,
  SITE_GROUND_DEPENDENCY_TYPES,
  type ToolOption,
} from '@pascal-app/core'
import {
  DRAWING_OUTLINE_EXTENSION_KEY,
  type DrawingOutlineExtension,
  polygonPointHandles,
} from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { siteFloorplanDependencies } from '../shared/site-ground-invalidation'
import { LAWN_BRUSH_EFFECTS, lawnBrushColor, lawnStroke, useLawnAuthoring } from './brush'
import { lawnParametrics } from './parametrics'
import { lawnRefusalMessage } from './refusal'

const LAWN_DEPENDENCY_TYPES = [...SITE_GROUND_DEPENDENCY_TYPES, 'planting'] as const
const subscribe = (callback: () => void) => useLawnAuthoring.subscribe(callback)
const brushVisible = { subscribe, value: () => useLawnAuthoring.getState().mode === 'brush' }
const flowerVisible = {
  subscribe,
  value: () => brushVisible.value() && useLawnAuthoring.getState().effect === 'more-flowers',
}
const effects: Record<(typeof LAWN_BRUSH_EFFECTS)[number], MessageDescriptor> = {
  bare: /* i18n */ { id: 'node.lawn.effect.bare', message: 'Bare ground' },
  grass: /* i18n */ { id: 'node.lawn.effect.grass', message: 'Restore grass' },
  taller: /* i18n */ { id: 'node.lawn.effect.taller', message: 'Taller grass' },
  shorter: /* i18n */ { id: 'node.lawn.effect.shorter', message: 'Shorter grass' },
  'more-flowers': /* i18n */ { id: 'node.lawn.effect.moreFlowers', message: 'More flowers' },
  'fewer-flowers': /* i18n */ { id: 'node.lawn.effect.fewerFlowers', message: 'Fewer flowers' },
}
function numericOption(
  key: 'radiusM' | 'strength' | 'flowerDensity',
  label: string | MessageDescriptor,
  min: number,
  max: number,
  step: number,
  unit?: string,
): ToolOption {
  return {
    id: key,
    label,
    choices: [],
    subscribe,
    input: { min, max, step, unit },
    visible:
      key === 'flowerDensity'
        ? {
            subscribe,
            value: () =>
              flowerVisible.value() && useLawnAuthoring.getState().flowerSpecies !== 'existing',
          }
        : brushVisible,
    value: () => String(useLawnAuthoring.getState()[key]),
    set: (value) => {
      const number = Number(value)
      if (Number.isFinite(number) && number >= min && number <= max)
        useLawnAuthoring.setState({ [key]: number })
    },
  }
}
/**
 * Whether the renderer can build this lawn, as the translated reason it cannot. Drawing, outline
 * handles and moves all ask this before anything is saved.
 */
export function lawnRefusal(
  node: LawnNode,
  nodes: Readonly<Record<string, AnyNode>>,
): string | null {
  const parsed = LawnNode.safeParse(node)
  if (!parsed.success) return lawnRefusalMessage('outline', defaultI18n)
  try {
    planLawn(parsed.data, nodes)
    return null
  } catch (error) {
    if (!(error instanceof LawnBuildError)) throw error
    return lawnRefusalMessage(
      error.code === 'lawn_empty' ? 'outline-empty' : 'outline-budget',
      defaultI18n,
    )
  }
}

const toolOptions: ToolOption[] = [
  {
    id: 'mode',
    label: /* i18n */ { id: 'node.lawn.tool.mode', message: 'Lawn tool' },
    subscribe,
    value: () => useLawnAuthoring.getState().mode,
    set: (mode) => {
      if (mode === 'area' || mode === 'brush') useLawnAuthoring.setState({ mode })
    },
    choices: [
      { value: 'area', label: /* i18n */ { id: 'node.lawn.tool.area', message: 'Draw area' } },
      { value: 'brush', label: /* i18n */ { id: 'node.lawn.tool.brush', message: 'Brush lawn' } },
    ],
  },
  {
    id: 'effect',
    label: /* i18n */ { id: 'node.lawn.tool.effect', message: 'Brush effect' },
    subscribe,
    visible: brushVisible,
    value: () => useLawnAuthoring.getState().effect,
    set: (value) => {
      const effect = LAWN_BRUSH_EFFECTS.find((effect) => effect === value)
      if (effect) useLawnAuthoring.setState({ effect })
    },
    choices: LAWN_BRUSH_EFFECTS.map((value) => ({ value, label: effects[value] })),
  },
  numericOption(
    'radiusM',
    /* i18n */ { id: 'node.lawn.tool.radius', message: 'Brush radius' },
    LAWN_LIMITS.minStrokeRadius,
    LAWN_LIMITS.maxStrokeRadius,
    0.05,
    'm',
  ),
  numericOption(
    'strength',
    /* i18n */ { id: 'node.lawn.tool.strength', message: 'Brush strength' },
    0,
    1,
    0.05,
  ),
  {
    id: 'flowerSpecies',
    label: /* i18n */ { id: 'node.lawn.tool.flowerSpecies', message: 'Flower species' },
    subscribe,
    visible: flowerVisible,
    value: () => useLawnAuthoring.getState().flowerSpecies ?? 'existing',
    set: (flowerSpecies) => {
      if (
        flowerSpecies === 'existing' ||
        flowerSpecies === 'daisy' ||
        flowerSpecies === 'clover' ||
        flowerSpecies === 'yarrow'
      )
        useLawnAuthoring.setState({ flowerSpecies })
    },
    choices: [
      {
        value: 'existing',
        label: /* i18n */ { id: 'node.lawn.tool.existingMix', message: 'Keep lawn mix' },
        description: /* i18n */ {
          id: 'node.lawn.tool.existingMixHelp',
          message:
            'Uses this lawn’s species and density. Configure flowers in the inspector first.',
        },
      },
      {
        value: 'daisy',
        label: /* i18n */ { id: 'node.lawn.flower.daisy', message: 'Daisy' },
        description: /* i18n */ {
          id: 'node.lawn.tool.replaceMix',
          message: 'Replaces the lawn’s flower mix with this species when the stroke is committed.',
        },
      },
      {
        value: 'clover',
        label: /* i18n */ { id: 'node.lawn.flower.clover', message: 'Clover' },
        description: /* i18n */ {
          id: 'node.lawn.tool.replaceMix',
          message: 'Replaces the lawn’s flower mix with this species when the stroke is committed.',
        },
      },
      {
        value: 'yarrow',
        label: /* i18n */ { id: 'node.lawn.flower.yarrow', message: 'Yarrow' },
        description: /* i18n */ {
          id: 'node.lawn.tool.replaceMix',
          message: 'Replaces the lawn’s flower mix with this species when the stroke is committed.',
        },
      },
    ],
  },
  numericOption(
    'flowerDensity',
    /* i18n */ {
      id: 'node.lawn.parameters.flowerDensity',
      message: 'Flower heads per square meter',
    },
    0.1,
    LAWN_LIMITS.maxFlowerDensity,
    0.1,
  ),
]

export const lawnEditContribution: NodeEditContribution<typeof LawnNode> = {
  snapProfile: 'structural',
  snapDraftDirectional: false,
  // The outline is the draw-area family on Site ground; while the tool paints, the shared
  // stroke input runs its recipe instead (`toolReady` follows the tool's mode option).
  placement: {
    family: 'draw-area',
    options: { holes: false, elevation: 'ground' },
    placedFields: (node) => ({
      outline: (node as unknown as { polygon: [number, number][] }).polygon,
    }),
    // Preparation only; `validate` refuses a lawn the renderer cannot build, for the outline being
    // drawn, a handle edit and a move alike.
    create: (node) => {
      const named = { name: 'Lawn', ...node }
      const parsed = LawnNode.safeParse(named)
      return { node: parsed.success ? parsed.data : (named as LawnNode) }
    },
    validate: (node, nodes) => lawnRefusal(node, nodes),
  },
  toolOptions,
  toolReady: () => useLawnAuthoring.getState().mode === 'area',
  floorplanDependencies: (node, nodes) =>
    siteFloorplanDependencies(node, nodes, LAWN_DEPENDENCY_TYPES),
  handles: (node) => polygonPointHandles(node, 'outline', node.outline, 0),
  parametrics: lawnParametrics,
  extensions: {
    [DRAWING_OUTLINE_EXTENSION_KEY]: {
      outlines: [{ source: 'polygon' }],
      recipe: lawnStroke,
      brush: {
        radius: () => useLawnAuthoring.getState().radiusM,
        color: () => lawnBrushColor[useLawnAuthoring.getState().effect],
      },
    } satisfies DrawingOutlineExtension,
  },
  toolHints: [
    {
      key: 'Drag',
      label: 'Paint one stroke',
      visible: brushVisible,
    },
    { key: 'Esc', label: 'Cancel the stroke, then leave', visible: brushVisible },
  ],
}
