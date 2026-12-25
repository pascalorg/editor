import type { ToolOption } from '@pascal-app/core'
import { choice, number, updateToolDefaults } from '../shared/tool-options'

/** Width at which a gate or a passage is first offered, as its schema has it. */
const DEFAULT_WIDTH = 1.1

const width = (kind: 'fence-gate' | 'fence-opening') =>
  number(
    kind,
    'width',
    /* i18n */ { id: 'node.fenceFeature.inspector.openingWidth', message: 'Opening width' },
    DEFAULT_WIDTH,
    { min: 0.35, max: 12, step: 0.05, unit: 'm' },
  )

export const fenceOpeningToolOptions: ToolOption[] = [width('fence-opening')]

export const fenceGateToolOptions: ToolOption[] = [
  {
    ...choice(
      'fence-gate',
      'style',
      /* i18n */ { id: 'node.fenceFeature.inspector.gateStyle', message: 'Gate style' },
      [
        [
          'match',
          /* i18n */ {
            id: 'node.fenceFeature.inspector.matchFenceStyle',
            message: 'Match fence style',
          },
        ],
        ['picket', /* i18n */ { id: 'node.fenceFeature.inspector.picket', message: 'Picket' }],
        [
          'slat',
          /* i18n */ { id: 'node.fenceFeature.inspector.verticalSlats', message: 'Vertical slats' },
        ],
        [
          'horizontal',
          /* i18n */ {
            id: 'node.fenceFeature.inspector.horizontalBoards',
            message: 'Horizontal boards',
          },
        ],
        [
          'privacy',
          /* i18n */ { id: 'node.fenceFeature.inspector.solidPrivacy', message: 'Solid privacy' },
        ],
        ['rail', /* i18n */ { id: 'node.fenceFeature.inspector.openRails', message: 'Open rails' }],
      ],
      'match',
    ),
    set: (style) => updateToolDefaults('fence-gate', { style, matchFenceStyle: style === 'match' }),
  },
  width('fence-gate'),
  choice(
    'fence-gate',
    'leafType',
    /* i18n */ { id: 'node.fenceFeature.inspector.leaves', message: 'Leaves' },
    [
      [
        'single',
        /* i18n */ { id: 'node.fenceFeature.inspector.option.singleGate', message: 'Single gate' },
      ],
      [
        'double',
        /* i18n */ { id: 'node.fenceFeature.inspector.option.doubleGate', message: 'Double gate' },
      ],
    ],
    'single',
  ),
]
