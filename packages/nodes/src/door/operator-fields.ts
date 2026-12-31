import { doorMounting, type ParamField, type ParamValues } from '@pascal-app/core'
import { length } from '../shared/opening-fields'
import type { DoorNode } from './schema'

type Field = ParamField<ParamValues>

/** How an automatic sliding door is driven, mounted and guided. */
export function operatorFields(node: DoorNode): Field[] {
  return [
    {
      key: 'operator',
      kind: 'enum',
      display: 'segmented',
      label: /* i18n */ { id: 'node.door.panel.operator', message: 'Operator' },
      options: ['none', 'exposed', 'flush', 'hidden'],
      optionLabels: {
        none: /* i18n */ { id: 'node.door.panel.operatorNone', message: 'None' },
        exposed: /* i18n */ { id: 'node.door.panel.operatorExposed', message: 'Exposed' },
        flush: /* i18n */ { id: 'node.door.panel.operatorFlush', message: 'Flush' },
        hidden: /* i18n */ { id: 'node.door.panel.operatorHidden', message: 'Hidden' },
      },
    },
    ...(node.operator === 'exposed'
      ? [
          {
            ...length(0.01),
            key: 'operatorHeight',
            min: 0.05,
            max: 0.5,
            label: /* i18n */ { id: 'node.door.panel.operatorHeight', message: 'Operator height' },
          } satisfies Field,
        ]
      : []),
    {
      key: 'mounting',
      kind: 'enum',
      display: 'segmented',
      label: /* i18n */ { id: 'node.door.panel.mounting', message: 'Mounting' },
      options: ['reveal', 'face'],
      optionLabels: {
        reveal: /* i18n */ { id: 'node.door.panel.mountingReveal', message: 'In the reveal' },
        face: /* i18n */ { id: 'node.door.panel.mountingFace', message: 'On the face' },
      },
    },
    ...(doorMounting(node) === 'face'
      ? ([
          {
            ...length(0.01),
            key: 'mountingOverlap',
            min: 0,
            max: 0.3,
            label: /* i18n */ { id: 'node.door.panel.mountingOverlap', message: 'Overlap' },
          },
          {
            ...length(0.01),
            key: 'mountingOffset',
            min: 0,
            max: 0.2,
            label: /* i18n */ { id: 'node.door.panel.mountingOffset', message: 'Offset from wall' },
          },
        ] satisfies Field[])
      : []),
    {
      key: 'floorGuide',
      kind: 'enum',
      display: 'segmented',
      label: /* i18n */ { id: 'node.door.panel.floorGuide', message: 'Floor guide' },
      options: ['pins', 'track', 'none'],
      optionLabels: {
        pins: /* i18n */ { id: 'node.door.panel.floorGuidePins', message: 'Pins' },
        track: /* i18n */ { id: 'node.door.panel.floorGuideTrack', message: 'Track' },
        none: /* i18n */ { id: 'node.door.panel.floorGuideNone', message: 'None' },
      },
    },
  ]
}
