import type { ParametricDescriptor, ParamGroup } from '@pascal-app/core'
import { downspoutOutletTarget } from './outlets'
import type { DownspoutNode } from './schema'

const groups: ParamGroup<DownspoutNode>[] = [
  {
    label: 'Dimensions',
    fields: [
      // 'to-ground' follows the eave and the ground below; a typed or dragged length is manual.
      {
        key: 'lengthMode',
        label: 'Length mode',
        kind: 'enum',
        options: ['to-ground', 'manual'],
        optionLabels: {
          'to-ground': /* i18n */ { id: 'node.downspout.length.toGround', message: 'To ground' },
          manual: /* i18n */ { id: 'node.downspout.length.custom', message: 'Custom' },
        },
        display: 'segmented',
      },
      { key: 'length', kind: 'number', unit: 'm', min: 0.1, max: 1000, step: 0.05 },
      { key: 'diameter', kind: 'number', unit: 'm', min: 0.02, max: 0.15, step: 0.005 },
      // Cross-section: follow the gutter profile, or force round / rect.
      {
        key: 'shape',
        kind: 'enum',
        options: ['auto', 'round', 'rect'],
        display: 'segmented',
      },
    ],
  },
  {
    label: 'Hardware',
    fields: [
      // Wall straps clamping the run, like the gutter's hangers.
      {
        key: 'strapStyle',
        kind: 'enum',
        options: ['band', 'none'],
        display: 'segmented',
      },
      {
        key: 'strapSpacing',
        kind: 'number',
        unit: 'm',
        min: 0.3,
        max: 3,
        step: 0.1,
        visibleIf: (n) => (n.strapStyle ?? 'band') !== 'none',
      },
      // Bottom treatment: splash block, kickout only, or straight to grade.
      {
        key: 'terminal',
        kind: 'enum',
        options: ['splash', 'kickout', 'straight'],
        display: 'segmented',
      },
    ],
  },
  {
    label: 'Placement',
    fields: [
      // How far proud of the wall the pipe sits. Crank it up if the
      // auto-routed run buries into the wall (the wall isn't where the
      // roof overhang implies); 0 puts the pipe surface on the wall
      // face; large values pull the run back out toward the eave.
      { key: 'standoff', kind: 'number', unit: 'm', min: 0, max: 0.6, step: 0.01 },
    ],
  },
]

export const downspoutParametrics: ParametricDescriptor<DownspoutNode> = {
  derive: (_next, patch) => ('length' in patch ? { lengthMode: 'manual' } : {}),
  groups,
  // The outlet it drains, edited on the gutter through the same row the gutter shows.
  target: downspoutOutletTarget(groups),
}
