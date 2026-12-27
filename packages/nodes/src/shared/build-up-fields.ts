import {
  type CeilingFraming,
  DRYWALL_THICKNESSES,
  FRAMING_SPACINGS,
  type InsulationKind,
  type InteriorFinishKind,
  defaultI18n as i18n,
  LUMBER_DEPTH,
  type MessageDescriptor,
  type NominalLumber,
  PANEL_THICKNESSES,
  type PanelKind,
  type ParametricTargetContext,
  type ParamField,
  type ParamText,
  type ParamValues,
  ROOFING_THICKNESS,
  type RoofingKind,
  UNDERLAYMENT_THICKNESS,
  type UnderlaymentKind,
} from '@pascal-app/core'
import {
  editedBuildUp,
  FINISH_THICKNESS,
  LAYER_KIND_LABELS,
  NONE,
  NONE_LABEL,
  SPACING_LABEL,
} from './build-up-controls'
import { formatLayerThickness, parseLayerThickness } from './layer-thickness'

// A layered surface's layers as inspector fields: what each layer is, its size and its thickness.
// A kind lists the layers its schema holds; how each sort of layer is edited is the same on all.
// Keys are `layers.<layer>.<property>`.

type Unit = 'metric' | 'imperial'
type Display = Pick<ParametricTargetContext, 'display'>
const INCH = 0.0254
const PREFIX = 'layers.'

type StoredLayer = {
  kind?: string
  system?: string
  size?: NominalLumber
  spacing?: number
  thickness?: number
  name?: string
}
type StoredLayers = Record<string, StoredLayer | undefined>

type LayerBase = {
  key: string
  label: MessageDescriptor
  /** The layer can be left out. */
  optional: boolean
  /** The label of the field naming the product used, where the schema keeps one. */
  nameLabel?: MessageDescriptor
}
type LayerSpec = LayerBase &
  (
    | { sort: 'finish' | 'panel' | 'insulation' }
    /** A covering bought by kind, at that kind's thickness. */
    | {
        sort: 'covering'
        kinds: readonly { kind: string; label: MessageDescriptor; thickness: number }[]
      }
    | {
        sort: 'framing'
        /** Each system, what its member is called, and what a new layer of it starts as. */
        systems: readonly {
          system: string
          label: MessageDescriptor
          member: MessageDescriptor
          initial: { size: NominalLumber; spacing: number }
        }[]
      }
  )

const INSULATION_LABEL: MessageDescriptor = /* i18n */ {
  id: 'node.shared.buildUpControls.insulation',
  message: 'Insulation',
}

const covering = <K extends string>(
  thickness: Readonly<Record<K, number>>,
  labels: Readonly<Record<K, MessageDescriptor>>,
) =>
  (Object.keys(labels) as K[]).map((kind) => ({
    kind,
    label: labels[kind],
    thickness: thickness[kind],
  }))

const CEILING_LAYERS: readonly LayerSpec[] = [
  {
    key: 'finish',
    sort: 'finish',
    optional: true,
    label: /* i18n */ { id: 'node.ceiling.buildUpSection.finish', message: 'Finish' },
  },
  {
    key: 'framing',
    sort: 'framing',
    optional: true,
    label: /* i18n */ { id: 'node.ceiling.buildUpSection.framing', message: 'Framing' },
    systems: [
      {
        system: 'joists',
        label: /* i18n */ {
          id: 'node.ceiling.buildUpSection.ceilingJoists',
          message: 'Ceiling joists',
        },
        member: /* i18n */ { id: 'node.ceiling.buildUpSection.joists', message: 'Joists' },
        initial: { size: '2x6', spacing: 16 * INCH },
      },
      {
        system: 'truss-chords' satisfies CeilingFraming['system'],
        label: /* i18n */ {
          id: 'node.ceiling.buildUpSection.trussBottomChords',
          message: 'Truss bottom chords',
        },
        member: /* i18n */ {
          id: 'node.ceiling.buildUpSection.bottomChord',
          message: 'Bottom chord',
        },
        initial: { size: '2x4', spacing: 24 * INCH },
      },
    ],
  },
  {
    key: 'decking',
    sort: 'panel',
    optional: true,
    label: /* i18n */ { id: 'node.ceiling.buildUpSection.decking', message: 'Decking' },
  },
  { key: 'insulation', sort: 'insulation', optional: true, label: INSULATION_LABEL },
]

const RAFTERS: MessageDescriptor = /* i18n */ {
  id: 'node.roofSegment.buildUpSection.rafters',
  message: 'Rafters',
}
const ROOFING_LABELS: Record<RoofingKind, MessageDescriptor> = {
  'asphalt-3-tab': /* i18n */ {
    id: 'node.roofSegment.buildUpSection.asphalt3Tab',
    message: 'Asphalt 3-tab',
  },
  'architectural-shingle': /* i18n */ {
    id: 'node.roofSegment.buildUpSection.architecturalShingle',
    message: 'Architectural shingle',
  },
  'standing-seam-metal': /* i18n */ {
    id: 'node.roofSegment.buildUpSection.standingSeamMetal',
    message: 'Standing-seam metal',
  },
  'concrete-tile': /* i18n */ {
    id: 'node.roofSegment.buildUpSection.concreteTile',
    message: 'Concrete tile',
  },
  'clay-tile': /* i18n */ {
    id: 'node.roofSegment.buildUpSection.clayTile',
    message: 'Clay tile',
  },
  'wood-shake': /* i18n */ {
    id: 'node.roofSegment.buildUpSection.woodShake',
    message: 'Wood shake',
  },
  slate: /* i18n */ { id: 'node.roofSegment.buildUpSection.slate', message: 'Slate' },
}
const UNDERLAYMENT_LABELS: Record<UnderlaymentKind, MessageDescriptor> = {
  'felt-15': /* i18n */ { id: 'node.roofSegment.buildUpSection.n15Felt', message: '#15 felt' },
  'felt-30': /* i18n */ { id: 'node.roofSegment.buildUpSection.n30Felt', message: '#30 felt' },
  synthetic: /* i18n */ { id: 'node.roofSegment.buildUpSection.synthetic', message: 'Synthetic' },
  'ice-and-water': /* i18n */ {
    id: 'node.roofSegment.buildUpSection.iceAndWaterShield',
    message: 'Ice and water shield',
  },
}

const ROOF_LAYERS: readonly LayerSpec[] = [
  {
    key: 'roofing',
    sort: 'covering',
    optional: false,
    label: /* i18n */ { id: 'node.roofSegment.buildUpSection.roofing', message: 'Roofing' },
    nameLabel: /* i18n */ {
      id: 'node.roofSegment.buildUpSection.roofingName',
      message: 'Roofing name',
    },
    kinds: covering(ROOFING_THICKNESS, ROOFING_LABELS),
  },
  {
    key: 'underlayment',
    sort: 'covering',
    optional: true,
    label: /* i18n */ {
      id: 'node.roofSegment.buildUpSection.underlayment',
      message: 'Underlayment',
    },
    nameLabel: /* i18n */ {
      id: 'node.roofSegment.buildUpSection.underlaymentName',
      message: 'Underlayment name',
    },
    kinds: covering(UNDERLAYMENT_THICKNESS, UNDERLAYMENT_LABELS),
  },
  {
    key: 'sheathing',
    sort: 'panel',
    optional: false,
    label: /* i18n */ { id: 'node.roofSegment.buildUpSection.sheathing', message: 'Sheathing' },
    nameLabel: /* i18n */ {
      id: 'node.roofSegment.buildUpSection.sheathingName',
      message: 'Sheathing name',
    },
  },
  {
    key: 'structure',
    sort: 'framing',
    optional: false,
    label: /* i18n */ { id: 'node.roofSegment.buildUpSection.framing', message: 'Framing' },
    systems: [
      {
        system: 'rafters',
        label: RAFTERS,
        member: RAFTERS,
        initial: { size: '2x8', spacing: 16 * INCH },
      },
      {
        system: 'trusses',
        label: /* i18n */ { id: 'node.roofSegment.buildUpSection.trusses', message: 'Trusses' },
        member: /* i18n */ {
          id: 'node.roofSegment.buildUpSection.topChord',
          message: 'Top chord',
        },
        initial: { size: '2x4', spacing: 24 * INCH },
      },
    ],
  },
  {
    key: 'insulation',
    sort: 'insulation',
    optional: true,
    label: INSULATION_LABEL,
    nameLabel: /* i18n */ {
      id: 'node.roofSegment.buildUpSection.insulationName',
      message: 'Insulation name',
    },
  },
  {
    key: 'finish',
    sort: 'finish',
    optional: true,
    label: /* i18n */ {
      id: 'node.roofSegment.buildUpSection.interiorFinish',
      message: 'Interior finish',
    },
    nameLabel: /* i18n */ {
      id: 'node.roofSegment.buildUpSection.finishName',
      message: 'Finish name',
    },
  },
]

/** The layers each kind holds, from the finished side in. */
export const LAYERS = { ceiling: CEILING_LAYERS, roof: ROOF_LAYERS } as const

const KINDS = {
  finish: ['drywall', 'plaster', 'wood-plank'] satisfies InteriorFinishKind[],
  panel: ['osb', 'plywood'] satisfies PanelKind[],
  insulation: ['batt', 'blown', 'rigid'] satisfies InsulationKind[],
}

const sizeKey = (value: number) => value.toFixed(6)
const unitOf = (display: ParametricTargetContext['display']): Unit => display?.unit ?? 'metric'

function select(
  key: string,
  label: ParamText,
  options: readonly string[],
  optionLabels: Record<string, ParamText>,
): ParamField<ParamValues> {
  return { key: PREFIX + key, kind: 'enum', label, options, optionLabels }
}

/** Standard sizes; one stored off the list stays selectable, so a scene reads back as it is. */
function sizes(
  key: string,
  label: ParamText,
  value: number,
  standard: readonly number[],
  format: (value: number) => ParamText,
): ParamField<ParamValues> {
  const all = standard.some((size) => sizeKey(size) === sizeKey(value))
    ? standard
    : [value, ...standard]
  return select(
    key,
    label,
    all.map(sizeKey),
    Object.fromEntries(all.map((size) => [sizeKey(size), format(size)])),
  )
}

/** The size a choice stands for, exactly as the standard list states it. */
const sizeOf = (key: string, standard: readonly number[]) =>
  standard.find((size) => sizeKey(size) === key) ?? Number(key)

const spacing = (unit: Unit) => (value: number) => ({
  ...SPACING_LABEL,
  values: {
    spacing:
      unit === 'imperial' ? formatLayerThickness(value, unit) : `${Math.round(value * 1000)} mm`,
  },
})

/** What a layer can be made of, with the names of each. */
function materials(spec: LayerSpec): { value: string; label: ParamText }[] {
  const none = spec.optional ? [{ value: NONE, label: NONE_LABEL }] : []
  if (spec.sort === 'framing')
    return [...none, ...spec.systems.map(({ system, label }) => ({ value: system, label }))]
  if (spec.sort === 'covering')
    return [...none, ...spec.kinds.map(({ kind, label }) => ({ value: kind, label }))]
  return [
    ...none,
    ...KINDS[spec.sort].map((kind) => ({ value: kind, label: LAYER_KIND_LABELS[kind] })),
  ]
}

function layerFields(
  spec: LayerSpec,
  layer: StoredLayer | undefined,
  unit: Unit,
): ParamField<ParamValues>[] {
  const { key, label } = spec
  const thickness = (value: number) => formatLayerThickness(value, unit)
  const choices = materials(spec)
  const fields = [
    select(
      `${key}.${spec.sort === 'framing' ? 'system' : 'kind'}`,
      label,
      choices.map((choice) => choice.value),
      Object.fromEntries(choices.map((choice) => [choice.value, choice.label])),
    ),
  ]
  if (!layer) return fields
  if (spec.sort === 'finish' && layer.kind === 'drywall')
    fields.push(
      sizes(
        `${key}.thickness`,
        /* i18n */ {
          id: 'node.shared.buildUpControls.drywallThickness',
          message: 'Drywall thickness',
        },
        layer.thickness!,
        DRYWALL_THICKNESSES,
        thickness,
      ),
    )
  if (spec.sort === 'panel')
    fields.push(
      sizes(
        `${key}.thickness`,
        /* i18n */ {
          id: 'node.shared.buildUpControls.labelThickness',
          message: '{label} thickness',
          values: { label },
        },
        layer.thickness!,
        PANEL_THICKNESSES,
        thickness,
      ),
    )
  if (spec.sort === 'framing') {
    const lumber = Object.keys(LUMBER_DEPTH)
    const system = spec.systems.find((entry) => entry.system === layer.system) ?? spec.systems[0]!
    fields.push(
      select(
        `${key}.size`,
        system.member,
        lumber,
        Object.fromEntries(lumber.map((size) => [size, size])),
      ),
      sizes(
        `${key}.spacing`,
        /* i18n */ { id: 'node.shared.buildUpControls.spacing', message: 'Spacing' },
        layer.spacing!,
        FRAMING_SPACINGS,
        spacing(unit),
      ),
    )
  }
  // A free thickness, typed as `5/8`, `3 1/2"` or `90mm`.
  if (spec.sort === 'insulation')
    fields.push({
      key: `${PREFIX}${key}.thickness`,
      kind: 'text',
      label: /* i18n */ {
        id: 'node.shared.buildUpControls.insulationThickness',
        message: 'Insulation thickness',
      },
    })
  if (spec.nameLabel)
    fields.push({ key: `${PREFIX}${key}.name`, kind: 'text', label: spec.nameLabel })
  return fields
}

/** A surface's layers, each with the fields its sort takes. */
export function layerSetFields(
  specs: readonly LayerSpec[],
  layers: object,
  { display }: Display,
): ParamField<ParamValues>[] {
  const stored = layers as StoredLayers
  return specs.flatMap((spec) => layerFields(spec, stored[spec.key], unitOf(display)))
}

/** What a layer is called: its own name, else its material's. */
export function layerName(spec: LayerSpec, layer: StoredLayer): string {
  const made = layer.kind ?? layer.system
  const label = materials(spec).find((choice) => choice.value === made)?.label
  return layer.name ?? (typeof label === 'object' ? i18n._(label) : (label ?? made ?? ''))
}

/** The layers of a surface that stores none, read as the ones it is drawn with. */
export function layerSetReadouts(
  specs: readonly LayerSpec[],
  layers: object,
  { display }: Display,
): { key: string; label: MessageDescriptor; value: string }[] {
  const unit = unitOf(display)
  return specs.flatMap((spec) => {
    const layer = (layers as StoredLayers)[spec.key]
    if (!layer) return []
    if (spec.sort === 'framing') {
      const system = spec.systems.find((entry) => entry.system === layer.system)
      const value = `${layer.size} @ ${i18n._(spacing(unit)(layer.spacing!))}`
      return [{ key: spec.key, label: system?.label ?? spec.label, value }]
    }
    const name = layerName(spec, layer)
    const value =
      spec.sort === 'panel' ? `${name} ${formatLayerThickness(layer.thickness!, unit)}` : name
    return [{ key: spec.key, label: spec.label, value }]
  })
}

const readKey = (specs: readonly LayerSpec[], key: string) => {
  if (!key.startsWith(PREFIX)) return null
  const [layer, property] = key.slice(PREFIX.length).split('.') as [string, string]
  const spec = specs.find((entry) => entry.key === layer)
  return spec ? { spec, property } : null
}

/** What a layer field shows; undefined for a key that is not one. */
export function layerFieldValue(
  specs: readonly LayerSpec[],
  layers: object | undefined,
  key: string,
  { display }: Display,
): string | undefined {
  const field = readKey(specs, key)
  if (!field) return undefined
  const { spec, property } = field
  const layer = (layers as StoredLayers | undefined)?.[spec.key]
  if (!layer) return NONE
  // The material's own name stands until one is typed.
  if (property === 'name') return layerName(spec, layer)
  const value = layer[property as keyof StoredLayer]
  if (value === undefined) return NONE
  if (typeof value !== 'number') return value
  return spec.sort === 'insulation' ? formatLayerThickness(value, unitOf(display)) : sizeKey(value)
}

/** A layer with `name`, trimmed; empty takes the name off, the kind's own name standing for it. */
export function namedLayer<T extends { name?: string }>(layer: T, name: string): T {
  const { name: _name, ...rest } = layer
  const trimmed = name.trim().slice(0, 60)
  return (trimmed ? { ...rest, name: trimmed } : rest) as T
}

/** `next` keeps `previous`'s name while it is the same kind of material (a new thickness, say). */
export function keptName<T extends { kind: string; name?: string }>(
  previous: T | undefined,
  next: T | undefined,
): T | undefined {
  if (!next || next.name !== undefined || previous?.name === undefined) return next
  return next.kind === previous.kind ? { ...next, name: previous.name } : next
}

/** A layer changed to another material, at the thickness that material comes in. */
function remade(
  spec: LayerSpec,
  layer: StoredLayer | undefined,
  value: string,
  framing: StoredLayer | undefined,
): StoredLayer | null {
  switch (spec.sort) {
    case 'finish':
      return { kind: value, thickness: FINISH_THICKNESS[value as InteriorFinishKind] }
    case 'panel':
      return { kind: value, thickness: layer?.thickness ?? 0.75 * INCH }
    case 'insulation':
      // New insulation fills the framing cavity, or is 2 in of rigid board.
      return {
        kind: value,
        thickness: value === 'rigid' ? 2 * INCH : LUMBER_DEPTH[framing?.size ?? '2x4'],
      }
    case 'covering': {
      const made = spec.kinds.find((entry) => entry.kind === value)
      return made ? { kind: value, thickness: made.thickness } : null
    }
    case 'framing': {
      const system = spec.systems.find((entry) => entry.system === value)
      return system ? { ...(layer ?? system.initial), system: value } : null
    }
  }
}

/** The layers with one field edited; null for an edit that is none, or that cannot be read. */
export function editedLayers<T extends { presetId?: string }>(
  specs: readonly LayerSpec[],
  layers: T | undefined,
  patch: ParamValues,
  { display }: Display,
): T | null {
  const key = Object.keys(patch).find((entry) => entry.startsWith(PREFIX))
  const field = key && readKey(specs, key)
  if (!(layers && field)) return null
  const { spec, property } = field
  const value = String(patch[key])
  const stored = layers as StoredLayers
  const layer = stored[spec.key]
  const change = (next: StoredLayer | undefined) =>
    editedBuildUp(layers, { [spec.key]: next } as Partial<T>)
  if (property === 'kind' || property === 'system') {
    if (value === NONE) return spec.optional ? change(undefined) : null
    const framing = specs.find((entry) => entry.sort === 'framing')
    const next = remade(spec, layer, value, framing && stored[framing.key])
    if (!next) return null
    return change(
      next.kind === undefined
        ? next
        : keptName(layer as { kind: string } | undefined, next as { kind: string }),
    )
  }
  if (!layer) return null
  // A name is no change of material: the preset the layers came from stays theirs.
  if (property === 'name') return { ...layers, [spec.key]: namedLayer(layer, value) }
  if (property === 'size') return change({ ...layer, size: value as NominalLumber })
  if (property === 'spacing') return change({ ...layer, spacing: sizeOf(value, FRAMING_SPACINGS) })
  if (property !== 'thickness') return null
  if (spec.sort === 'insulation') {
    const thickness = parseLayerThickness(value, unitOf(display))
    return thickness === null ? null : change({ ...layer, thickness })
  }
  const standard = spec.sort === 'finish' ? DRYWALL_THICKNESSES : PANEL_THICKNESSES
  return change({ ...layer, thickness: sizeOf(value, standard) })
}
