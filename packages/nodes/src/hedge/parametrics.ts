import {
  HEDGE_EDGINGS,
  HEDGE_LIMITS,
  HEDGE_PROFILES,
  HEDGE_WEATHERS,
  type HedgeNode,
  hedgePlantOf,
  type ParametricDescriptor,
  useScene,
} from '@pascal-app/core'
import { HedgeBodyColorControl } from './body-color-control'
import { HedgeLeafDensityControl } from './leaf-density-control'
import { HedgeLeafDirectionControl } from './leaf-direction-control'
import { HedgeSeasonControl } from './season-control'
import { HedgeSpeciesControl } from './species-control'

export const hedgeParametrics: ParametricDescriptor<HedgeNode> = {
  groups: [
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
        { key: 'species', kind: 'custom', component: HedgeSpeciesControl },
        {
          key: 'leafSize',
          label: 'Leaf size',
          kind: 'number',
          unit: 'm',
          min: HEDGE_LIMITS.minLeafSize,
          max: HEDGE_LIMITS.maxLeafSize,
          step: 0.01,
        },
        { key: 'leafDensity', kind: 'custom', component: HedgeLeafDensityControl },
        {
          key: 'leafTilt',
          kind: 'custom',
          component: HedgeLeafDirectionControl,
          // Plain foliage stands leaf by leaf, each its own way: there is no sprig to point.
          visibleIf: (n) => hedgePlantOf(n.species) !== 'default',
        },
        { key: 'leafColor', label: 'Leaf color', kind: 'color' },
        { key: 'bodyColor', kind: 'custom', component: HedgeBodyColorControl },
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
      fields: [{ key: 'season', kind: 'custom', component: HedgeSeasonControl }],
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
  ],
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
