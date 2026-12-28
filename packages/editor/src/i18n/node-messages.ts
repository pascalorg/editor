import type { MessageDescriptor, ParamText, PascalI18n } from '@pascal-app/core'
import { prettifyEnumValue, prettifyKey } from '../components/ui/panels/parametric-field-utils'

/**
 * Display copy that node definitions carry (presentation labels, tool hints)
 * stays English in the definition, because MCP, agents and exports read it.
 * The editor translates it at display time through IDs derived from the kind
 * and the English text. `scripts/i18n-node-messages.ts` generates the matching
 * descriptors for every built-in kind so they are extracted and translated; a
 * plugin kind can ship the same IDs with `registerMessages`, and otherwise
 * shows its own English.
 */

/** Lower-camel slug of up to six words, used in generated message IDs. */
export function messageSlug(text: string): string {
  const words = text
    .replace(/\{(\w+)[^}]*\}/g, ' $1 ')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .match(/[A-Za-z0-9]+/g)
  if (!words?.length) return 'symbol'
  const slug = words
    .slice(0, 6)
    .map((word, index) => {
      const lower = word.toLowerCase()
      return index === 0 ? lower : lower.charAt(0).toUpperCase() + lower.slice(1)
    })
    .join('')
  return /^[0-9]/.test(slug) ? `n${slug}` : slug
}

/** Definition copy is literal text; braces must not read as ICU arguments. */
function literal(text: string): string {
  return text.replace(/[{}]/g, (brace) => `'${brace}'`)
}

/** `roof-segment` → `roofSegment`. */
export function nodeKindKey(kind: string): string {
  return kind.replace(/[-_](\w)/g, (_, letter: string) => letter.toUpperCase())
}

export function nodeLabelDescriptor(kind: string, english: string): MessageDescriptor {
  return { id: `node.${nodeKindKey(kind)}.label`, message: literal(english) }
}

/** One building class a kind names through `presentation.classes`. */
export function nodeClassDescriptor(kind: string, key: string, english: string): MessageDescriptor {
  return { id: `node.${nodeKindKey(kind)}.class.${nodeKindKey(key)}`, message: literal(english) }
}

export function nodeDescriptionDescriptor(kind: string, english: string): MessageDescriptor {
  return { id: `node.${nodeKindKey(kind)}.description`, message: literal(english) }
}

/**
 * Short FNV-1a hash of the whole message. Hint IDs end with it, so two hints
 * whose first six words agree (a plugin's and a built-in's) never share an ID
 * and so never share a translation.
 */
function messageHash(message: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < message.length; index += 1) {
    hash ^= message.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

function hintMessage(message: string): MessageDescriptor {
  return { id: `editor.toolHint.${messageSlug(message)}.${messageHash(message)}`, message }
}

export function toolHintDescriptor(english: string): MessageDescriptor {
  return hintMessage(literal(english))
}

/**
 * A chip label for one chip value. Labels that spell out a numeric value
 * ("Cuts: 3, even") share one message with the number as `{value}`.
 */
export function toolHintChipDescriptor(
  value: string,
  label: string,
): { descriptor: MessageDescriptor; values?: { value: string } } {
  if (/^\d+$/.test(value) && new RegExp(`\\b${value}\\b`).test(label)) {
    const message = literal(label).replace(new RegExp(`\\b${value}\\b`), '{value}')
    return { descriptor: hintMessage(message), values: { value } }
  }
  return { descriptor: toolHintDescriptor(label) }
}

export function toolHintChipLabel(value: string, label: string, i18n: PascalI18n): string {
  const { descriptor, values } = toolHintChipDescriptor(value, label)
  return i18n._({ ...descriptor, values })
}

/**
 * Gesture and key names the HUD and shortcut tokens print, beyond those the
 * built-in definitions name themselves.
 */
export const HINT_KEY_NAMES = [
  'Backspace',
  'Click',
  'Command',
  'Control',
  'Delete',
  'Double click',
  'Drag',
  'Enter',
  'Hover',
  'Left click',
  'Middle click',
  'Right click',
  'Scroll',
  'Scroll wheel',
  'Space',
  'Tab',
] as const

/** Key or gesture names with words in them ("Left click", "Scroll"); bare keys stay as written. */
export function toolHintKeyDescriptor(key: string): MessageDescriptor | undefined {
  if (!/\p{L}{2}/u.test(key) || /^(?:Alt|Ctrl|Cmd|Esc|Shift)$/.test(key)) {
    return undefined
  }
  const message = literal(key)
  return { id: `editor.toolHint.key.${messageSlug(key)}.${messageHash(message)}`, message }
}

/**
 * Auto-inspector copy (`def.parametrics`): group and action labels, and the
 * field names and enum options it prettifies from keys. Shared across kinds,
 * so "Dimensions" or "Height" is translated once.
 */
function inspectorMessage(
  scope: 'action' | 'field' | 'group' | 'option' | 'text',
  english: string,
) {
  const message = literal(english)
  return {
    id: `editor.inspector.${scope}.${messageSlug(english)}.${messageHash(message)}`,
    message,
  }
}

// Target groups are computed from scene data, so the definition extractor cannot enumerate them.
const targetGroupMessages = new Map<string, MessageDescriptor>([
  ['Identity', /* i18n */ { id: 'editor.inspector.group.identity', message: 'Identity' }],
  ['Parameters', /* i18n */ { id: 'editor.inspector.group.parameters', message: 'Parameters' }],
  ['Repetition', /* i18n */ { id: 'editor.inspector.group.repetition', message: 'Repetition' }],
  ['Elevation', /* i18n */ { id: 'node.slab.panel.elevation', message: 'Elevation' }],
  ['Height', /* i18n */ { id: 'node.ceiling.panel.height', message: 'Height' }],
  ['Holes', /* i18n */ { id: 'node.slab.panel.holes', message: 'Holes' }],
  ['Info', /* i18n */ { id: 'node.slab.panel.info', message: 'Info' }],
  ['Layers', /* i18n */ { id: 'node.ceiling.buildUpSection.layers', message: 'Layers' }],
  ['Roof system', /* i18n */ { id: 'node.roof.glazingPanel.roofSystem', message: 'Roof system' }],
  [
    'Grid across the roof',
    /* i18n */ { id: 'node.roof.glazingPanel.gridAcrossTheRoof', message: 'Grid across the roof' },
  ],
  [
    'Grid along the length',
    /* i18n */ {
      id: 'node.roof.glazingPanel.gridAlongTheLength',
      message: 'Grid along the length',
    },
  ],
  [
    'Grid along the slope',
    /* i18n */ { id: 'node.roof.glazingPanel.gridAlongTheSlope', message: 'Grid along the slope' },
  ],
  [
    'Grid within each arch bay',
    /* i18n */ {
      id: 'node.roof.glazingPanel.gridWithinEachArchBay',
      message: 'Grid within each arch bay',
    },
  ],
  ['Framing', /* i18n */ { id: 'node.roof.glazingPanel.framing', message: 'Framing' }],
  ['Glass', /* i18n */ { id: 'node.roof.glazingPanel.glass', message: 'Glass' }],
  ['Infill', /* i18n */ { id: 'node.roof.glazingPanel.infill', message: 'Infill' }],
  [
    'Individual panels',
    /* i18n */ {
      id: 'node.roof.glazingPanelEditor.individualPanels',
      message: 'Individual panels',
    },
  ],
  ['Roof Type', /* i18n */ { id: 'node.roofSegment.panel.roofType', message: 'Roof Type' }],
  ['Trim', /* i18n */ { id: 'node.roofSegment.panel.trim', message: 'Trim' }],
  ['Drainage', /* i18n */ { id: 'node.roofSegment.panel.drainage', message: 'Drainage' }],
  [
    'Conical Shape',
    /* i18n */ { id: 'node.roofSegment.panel.conicalShape', message: 'Conical Shape' },
  ],
  ['Wall Height', /* i18n */ { id: 'node.roofSegment.panel.wallHeight', message: 'Wall Height' }],
  ['Barrel arch', /* i18n */ { id: 'node.roof.barrelPanel.barrelArch', message: 'Barrel arch' }],
  ['Pitch', /* i18n */ { id: 'node.roofSegment.panel.pitch', message: 'Pitch' }],
  ['Report', /* i18n */ { id: 'node.unit.unitPanel.report', message: 'Report' }],
  ['Rotation', /* i18n */ { id: 'node.item.panel.rotation', message: 'Rotation' }],
  ['Scale', /* i18n */ { id: 'node.item.panel.scale', message: 'Scale' }],
  ['Unit', /* i18n */ { id: 'node.unit.unitPanel.unit', message: 'Unit' }],
])

export function inspectorGroupDescriptor(label: string): MessageDescriptor {
  return targetGroupMessages.get(label) ?? inspectorMessage('group', label)
}

// Actions a definition computes from the scene, in the inspector and the action menus.
const targetActionMessages = new Map<string, MessageDescriptor>([
  ['Detach part', /* i18n */ { id: 'editor.inspector.action.detachPart', message: 'Detach part' }],
  ['Add hole', /* i18n */ { id: 'editor.inspector.action.addHole', message: 'Add hole' }],
  [
    'Cut opening: rectangle',
    /* i18n */ {
      id: 'editor.inspector.action.cutOpeningRectangle',
      message: 'Cut opening: rectangle',
    },
  ],
  [
    'Cut opening: polygon',
    /* i18n */ { id: 'editor.inspector.action.cutOpeningPolygon', message: 'Cut opening: polygon' },
  ],
  [
    'Cut hatch: rectangle',
    /* i18n */ { id: 'editor.inspector.action.cutHatchRectangle', message: 'Cut hatch: rectangle' },
  ],
  [
    'Cut hatch: polygon',
    /* i18n */ { id: 'editor.inspector.action.cutHatchPolygon', message: 'Cut hatch: polygon' },
  ],
])

export function inspectorActionDescriptor(label: string): MessageDescriptor {
  return targetActionMessages.get(label) ?? inspectorMessage('action', label)
}

export function inspectorFieldDescriptor(key: string): MessageDescriptor {
  return inspectorMessage('field', prettifyKey(key))
}

/** A field's own name, where the definition gives one instead of its key. */
export function inspectorLabelDescriptor(label: string): MessageDescriptor {
  return inspectorMessage('field', label)
}

/** Prose a definition shows in the inspector (hints, list rows), as written. */
export function inspectorTextDescriptor(text: string): MessageDescriptor {
  return inspectorMessage('text', text)
}

/** Definition copy as shown: a message as it is, English through the id `describe` derives. */
export function inspectorText(
  text: ParamText,
  i18n: PascalI18n,
  describe: (english: string) => MessageDescriptor = inspectorTextDescriptor,
): string {
  if (typeof text === 'string') return i18n._(describe(text))
  const values = Object.fromEntries(
    Object.entries(text.values ?? {}).map(([name, value]) => [
      name,
      value && typeof value === 'object' && 'id' in value
        ? inspectorText(value as MessageDescriptor, i18n)
        : value,
    ]),
  )
  return i18n._({ ...text, values })
}

export function inspectorFieldLabel(
  field: { key: PropertyKey; label?: ParamText },
  i18n: PascalI18n,
): string {
  return field.label === undefined
    ? i18n._(inspectorFieldDescriptor(String(field.key)))
    : inspectorText(field.label, i18n, inspectorLabelDescriptor)
}

export function inspectorOptionDescriptor(value: string): MessageDescriptor {
  return inspectorMessage('option', prettifyEnumValue(value))
}

export function nodeLabel(kind: string, english: string, i18n: PascalI18n): string {
  return i18n._(nodeLabelDescriptor(kind, english))
}

export function toolHintLabel(english: string, i18n: PascalI18n): string {
  return i18n._(toolHintDescriptor(english))
}

export function toolHintKey(key: string, i18n: PascalI18n): string {
  const descriptor = toolHintKeyDescriptor(key)
  return descriptor ? i18n._(descriptor) : key
}

/** Hint text from a descriptor (editor copy) or English definition copy. */
export function hintText(value: MessageDescriptor | string, i18n: PascalI18n): string {
  return typeof value === 'string' ? toolHintLabel(value, i18n) : i18n._(value)
}
