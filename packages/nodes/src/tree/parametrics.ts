import {
  type ParametricDescriptor,
  resolveTreeParameters,
  TREE_BARKS,
  TREE_FORMS,
  TREE_HABITS,
  TREE_LEAF_SCALE,
  TREE_LIMITS,
  TREE_SEASONS,
  TREE_TRUNK_THICKNESS,
  TREE_WEATHERS,
  type TreeNode,
  useScene,
} from '@pascal-app/core'
import { seasonFoliage, treeFoliage } from './season'
import { TreeSpreadControl } from './spread-control'

// The auto-inspector translates definition labels and options at display time.
export const treeParametrics: ParametricDescriptor<TreeNode> = {
  // Picking a season also sets the foliage to that season's colour, so the colour picker
  // always shows what the leaves are drawn in and tunes them from there. Switching between
  // broadleaf and evergreen does the same, unless the owner picked a colour of their own.
  derive: (next, patch, previous) => {
    if ('foliage' in patch) return {}
    const { form, season } = resolveTreeParameters(next)
    const before = previous && resolveTreeParameters(previous)
    if ('season' in patch && before?.season !== season)
      return { foliage: seasonFoliage(form, season) }
    if (
      'form' in patch &&
      before &&
      TREE_HABITS[before.form].evergreen !== TREE_HABITS[form].evergreen &&
      treeFoliage(before).toLowerCase() === seasonFoliage(before.form, before.season)
    )
      return { foliage: seasonFoliage(form, season) }
    return {}
  },
  groups: [
    {
      label: 'Tree',
      fields: [
        { key: 'form', kind: 'enum', options: TREE_FORMS },
        {
          key: 'heightM',
          label: 'Height',
          kind: 'number',
          min: TREE_LIMITS.minHeight,
          max: TREE_LIMITS.maxHeight,
          step: 0.1,
          unit: 'm',
        },
        { key: 'spreadM', kind: 'custom', component: TreeSpreadControl },
        { key: 'foliage', kind: 'color' },
        { key: 'density', label: 'Leaf density', kind: 'number', min: 0, max: 1, step: 0.05 },
        { key: 'branchDensity', kind: 'number', min: 0, max: 1, step: 0.05 },
        {
          key: 'leafScale',
          kind: 'number',
          min: TREE_LEAF_SCALE.min,
          max: TREE_LEAF_SCALE.max,
          step: 0.05,
        },
        {
          key: 'trunkThickness',
          kind: 'number',
          min: TREE_TRUNK_THICKNESS.min,
          max: TREE_TRUNK_THICKNESS.max,
          step: 0.05,
        },
        { key: 'bark', label: 'Trunk', kind: 'enum', options: TREE_BARKS },
      ],
    },
    {
      label: 'Season',
      fields: [{ key: 'season', kind: 'enum', options: TREE_SEASONS }],
    },
    {
      label: 'Weather',
      fields: [{ key: 'weather', kind: 'enum', options: TREE_WEATHERS, display: 'segmented' }],
    },
  ],
  actions: [
    {
      label: 'Randomise',
      onClick: (node) => {
        const draw = Math.floor(Math.random() * 2147483648)
        const seed = draw === node.seed ? (draw + 1) % 2147483648 : draw
        useScene.getState().updateNode(node.id, { seed })
      },
    },
  ],
}
