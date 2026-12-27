import type {
  AnyNodeId,
  CabinetModuleNode,
  CabinetNode,
  MessageDescriptor,
  ParametricTargetContext,
  ParamField,
  ParamGroup,
  ParamText,
  ParamValues,
  SceneApi,
} from '@pascal-app/core'
import { lengthText } from '../shared/inspector-copy'
import { stageCabinetEdit, writeCabinetStack } from './module-edit'
import type { CabinetEditableNode } from './run-edit'
import {
  type CabinetCompartment,
  type CabinetCompartmentType,
  type CabinetCooktopCompartmentType,
  COOKTOP_DEFAULT_GAS_LAYOUT,
  COOKTOP_DEFAULT_INDUCTION_LAYOUT,
  compartmentCooktopBurnersOn,
  compartmentCooktopElementCount,
  compartmentCooktopLayout,
  compartmentCooktopShowGrate,
  compartmentDoorType,
  compartmentDrawerCount,
  compartmentPullOutPantryRackStyle,
  compartmentShelfCount,
  compartmentSinkLayout,
  FRIDGE_COLUMN_HEIGHT,
  isCooktopCompartmentType,
  isFridgeCompartmentType,
  isHoodCompartmentType,
  newCabinetCompartment,
  normalizeCabinetStack,
  patchCompartment,
  removeCabinetCompartmentStack,
  resizeCabinetCompartmentStack,
  stackForCabinet,
} from './stack'
import { resolveCompartmentTransition } from './stack-transitions'
import { commitStagedEdit } from './stage-edit'

type Field = ParamField<ParamValues>
/** What a compartment holds, as the inspector offers it: every fridge, hob and hood is one choice. */
type Family = CabinetCompartmentType | 'fridge' | 'cooktop' | 'hood'
export type CompartmentRow = { index: number; field: string }

const PREFIX = 'compartment/'

const FAMILIES: Readonly<Partial<Record<Family, MessageDescriptor>>> = {
  shelf: /* i18n */ { id: 'node.cabinet.compartmentCard.shelf', message: 'Shelf' },
  drawer: /* i18n */ { id: 'node.cabinet.compartmentCard.drawer', message: 'Drawer' },
  door: /* i18n */ { id: 'node.cabinet.compartmentCard.door', message: 'Door' },
  oven: /* i18n */ { id: 'node.cabinet.compartmentCard.oven', message: 'Oven' },
  microwave: /* i18n */ { id: 'node.cabinet.compartmentCard.micro', message: 'Micro' },
  dishwasher: /* i18n */ { id: 'node.cabinet.compartmentCard.washer', message: 'Washer' },
  cooktop: /* i18n */ { id: 'node.cabinet.compartmentCard.hob', message: 'Hob' },
  sink: /* i18n */ { id: 'node.cabinet.compartmentCard.sink', message: 'Sink' },
  'pull-out-pantry': /* i18n */ { id: 'node.cabinet.compartmentCard.pullout', message: 'Pullout' },
  fridge: /* i18n */ { id: 'node.cabinet.compartmentCard.fridge', message: 'Fridge' },
  hood: /* i18n */ { id: 'node.cabinet.compartmentCard.chimney', message: 'Chimney' },
}
const HANGING: readonly Family[] = ['shelf', 'drawer', 'door', 'hood']

const familyOf = (type: CabinetCompartmentType): Family =>
  isFridgeCompartmentType(type)
    ? 'fridge'
    : isCooktopCompartmentType(type)
      ? 'cooktop'
      : isHoodCompartmentType(type)
        ? 'hood'
        : type

/** The compartment a family starts as. */
const starts = (family: Family): CabinetCompartmentType =>
  family === 'fridge'
    ? 'fridge-single'
    : family === 'cooktop'
      ? 'cooktop-gas'
      : family === 'hood'
        ? 'hood-pyramid'
        : family

// A stack that is not stored yet is made up at each read, ids and all: its one part goes by place.
const partKey = (node: CabinetEditableNode, part: CabinetCompartment, index: number) =>
  node.stack?.length ? part.id : `#${index}`

/** The compartment and field a row key names, while the node still has it. */
export function compartmentKey(node: CabinetEditableNode, key: string): CompartmentRow | null {
  if (!key.startsWith(PREFIX)) return null
  const at = key.lastIndexOf('/')
  const part = key.slice(PREFIX.length, at)
  const index = stackForCabinet(node).findIndex((entry, i) => partKey(node, entry, i) === part)
  return index < 0 ? null : { index, field: key.slice(at + 1) }
}

const TOP = 'Top compartment'
const BOTTOM = 'Bottom compartment'
const ONLY = 'Compartment'

const groupLabel = (index: number, total: number) =>
  total === 1 ? ONLY : index === total - 1 ? TOP : index === 0 ? BOTTOM : `Compartment ${index + 1}`

/** Every title a compartment's rows can have, for the message catalogs. */
export const COMPARTMENT_TITLES: ParamGroup<ParamValues>[] = [
  TOP,
  BOTTOM,
  ONLY,
  ...Array.from({ length: 7 }, (_, index) => `Compartment ${index + 2}`),
].map((label) => ({ label, fields: [] }))

function fieldsOf(
  node: CabinetEditableNode,
  part: CabinetCompartment,
  at: string,
  total: number,
): Field[] {
  const segmented = (
    field: string,
    label: ParamText,
    optionLabels: Readonly<Record<string, ParamText>>,
  ): Field => ({
    key: at + field,
    label,
    kind: 'enum',
    display: 'segmented',
    options: Object.keys(optionLabels),
    optionLabels,
  })
  const count = (field: string, label: ParamText, min: number, max: number): Field => ({
    key: at + field,
    label,
    kind: 'number',
    min,
    max,
    step: 1,
    precision: 0,
  })
  const STYLE = /* i18n */ { id: 'node.cabinet.compartmentCard.style', message: 'Style' }
  const DOUBLE = /* i18n */ { id: 'node.cabinet.compartmentCard.double', message: 'Double' }
  const SINGLE = /* i18n */ { id: 'node.cabinet.compartmentCard.single', message: 'Single' }
  const GLASS = /* i18n */ { id: 'node.cabinet.compartmentCard.glass', message: 'Glass' }
  const family = familyOf(part.type)
  const height: Field[] =
    total > 1 && family !== 'hood' && family !== 'cooktop' && family !== 'sink'
      ? [
          {
            key: `${at}height`,
            label: /* i18n */ { id: 'node.cabinet.compartmentCard.height', message: 'Height' },
            kind: 'number',
            unit: 'm',
            min: 0.1,
            max: node.carcassHeight,
            step: 0.01,
          },
        ]
      : []
  switch (family) {
    case 'shelf':
      return [
        ...height,
        count(
          'shelfCount',
          /* i18n */ { id: 'node.cabinet.compartmentCard.shelves', message: 'Shelves' },
          0,
          8,
        ),
      ]
    case 'drawer':
      return [
        ...height,
        count(
          'drawerCount',
          /* i18n */ { id: 'node.cabinet.compartmentCard.drawers', message: 'Drawers' },
          1,
          6,
        ),
      ]
    case 'door':
      return [
        segmented('doorType', STYLE, {
          'single-left': /* i18n */ {
            id: 'node.cabinet.essentialControls.leftHinge',
            message: 'Left hinge',
          },
          'single-right': /* i18n */ {
            id: 'node.cabinet.essentialControls.rightHinge',
            message: 'Right hinge',
          },
          double: DOUBLE,
          glass: GLASS,
        }),
        ...height,
        count(
          'shelfCount',
          /* i18n */ {
            id: 'node.cabinet.compartmentCard.shelvesInside',
            message: 'Shelves inside',
          },
          0,
          8,
        ),
      ]
    case 'fridge':
      return [
        segmented('type', STYLE, {
          'fridge-single': SINGLE,
          'fridge-double': DOUBLE,
          'fridge-top-freezer': /* i18n */ {
            id: 'node.cabinet.compartmentCard.topFreezer',
            message: 'Top Freezer',
          },
          'fridge-bottom-freezer': /* i18n */ {
            id: 'node.cabinet.compartmentCard.bottomFreezer',
            message: 'Bottom Freezer',
          },
        }),
        ...height,
      ]
    case 'cooktop':
      return [
        segmented(
          'type',
          /* i18n */ { id: 'node.cabinet.compartmentCard.surface', message: 'Surface' },
          {
            'cooktop-gas': /* i18n */ { id: 'node.cabinet.compartmentCard.gas', message: 'Gas' },
            'cooktop-induction': /* i18n */ {
              id: 'node.cabinet.compartmentCard.induction',
              message: 'Induction',
            },
          },
        ),
        segmented(
          'cooktopLayout',
          /* i18n */ { id: 'node.cabinet.compartmentCard.layout', message: 'Layout' },
          part.type === 'cooktop-gas'
            ? { 'gas-2burner': '2', 'gas-4burner': '4', 'gas-5burner-wok': '5', 'gas-6burner': '6' }
            : { 'induction-2zone': '2', 'induction-4zone': '4' },
        ),
        {
          key: `${at}burnersOn`,
          label: /* i18n */ { id: 'node.cabinet.compartmentCard.burnersOn', message: 'Burners on' },
          kind: 'boolean',
        },
        ...(part.type === 'cooktop-gas'
          ? [
              {
                key: `${at}cooktopShowGrate`,
                label: /* i18n */ {
                  id: 'node.cabinet.compartmentCard.topGrate',
                  message: 'Top grate',
                },
                kind: 'boolean',
              } as Field,
            ]
          : []),
      ]
    case 'sink':
      return [
        segmented(
          'sinkLayout',
          /* i18n */ { id: 'node.cabinet.compartmentCard.bowls', message: 'Bowls' },
          { single: SINGLE, double: DOUBLE, 'double-offset': '60/40' },
        ),
      ]
    case 'pull-out-pantry':
      return [
        ...height,
        count(
          'shelfCount',
          /* i18n */ { id: 'node.cabinet.compartmentCard.baskets', message: 'Baskets' },
          2,
          8,
        ),
        segmented(
          'pantryRackStyle',
          /* i18n */ { id: 'node.cabinet.compartmentCard.rack', message: 'Rack' },
          {
            wire: /* i18n */ { id: 'node.cabinet.compartmentCard.wire', message: 'Wire' },
            tray: /* i18n */ { id: 'node.cabinet.compartmentCard.tray', message: 'Tray' },
            glass: GLASS,
          },
        ),
      ]
  }
  return height
}

/** One group per compartment, top first; what it holds comes with the rows that suit it. */
export function compartmentGroups(
  node: CabinetEditableNode,
  hangs: boolean,
): ParamGroup<ParamValues>[] {
  const stack = stackForCabinet(node)
  return stack
    .map((part, index): ParamGroup<ParamValues> => {
      const at = `${PREFIX}${partKey(node, part, index)}/`
      const families = (Object.keys(FAMILIES) as Family[]).filter((family) =>
        hangs ? HANGING.includes(family) : family !== 'hood' || isHoodCompartmentType(part.type),
      )
      return {
        label: groupLabel(index, stack.length),
        fields: [
          ...fieldsOf(node, part, at, stack.length),
          {
            key: `${at}family`,
            label: /* i18n */ { id: 'node.cabinet.compartmentCard.type', message: 'Type' },
            kind: 'preset',
            presets: families.map((family) => ({
              id: family,
              label: FAMILIES[family]!,
              patch: { [`${at}family`]: family },
            })),
          },
        ],
      }
    })
    .reverse()
}

/** The stack as an ordered list, top first: add, take out, move. */
export function compartmentsField(
  node: CabinetEditableNode,
  context: ParametricTargetContext,
): Field {
  const { sceneApi } = context
  const stack = stackForCabinet(node)
  const heights = new Map(normalizeCabinetStack(node).map((row) => [row.index, row.height]))
  const commit = (
    next: (
      live: CabinetEditableNode,
      stack: CabinetCompartment[],
    ) => {
      stack: CabinetCompartment[]
      carcassHeight?: number
    } | null,
  ) => {
    const live = sceneApi.get<CabinetModuleNode | CabinetNode>(node.id as AnyNodeId)
    const change = live && next(live, stackForCabinet(live).slice())
    if (!live || !change) return
    const { stack: changed, ...rest } = change
    const edit = stageCabinetEdit(sceneApi, (scene) =>
      writeCabinetStack(scene, live, changed, rest),
    )
    if (edit) commitStagedEdit(sceneApi, edit)
  }
  return {
    key: 'compartments',
    kind: 'list',
    items: stack
      .map((part, index) => {
        const key = partKey(node, part, index)
        return {
          key,
          label: FAMILIES[familyOf(part.type)]!,
          detail: lengthText(heights.get(index) ?? node.carcassHeight, context),
          ...(stack.length > 1 && {
            onRemove: () =>
              commit((live, parts) => {
                const at = parts.findIndex(({ id }) => id === key)
                return at < 0 ? null : removeCabinetCompartmentStack(live, at)
              }),
          }),
        }
      })
      .reverse(),
    onReorder: (key, to) =>
      commit((_, parts) => {
        const from = parts.findIndex(({ id }) => id === key)
        const [part] = from < 0 ? [] : parts.splice(from, 1)
        if (!part) return null
        // Listed from the top, stored from the bottom.
        parts.splice(parts.length - to, 0, part)
        return { stack: parts }
      }),
    add: [
      {
        label: /* i18n */ { id: 'node.cabinet.panel.addCompartment', message: 'Add compartment' },
        onClick: () =>
          commit((_, parts) => ({ stack: [...parts, newCabinetCompartment('shelf')] })),
      },
    ],
  }
}

export function compartmentValue(
  node: CabinetEditableNode,
  { index, field }: CompartmentRow,
): unknown {
  const part = stackForCabinet(node)[index]!
  switch (field) {
    case 'family':
      return familyOf(part.type)
    case 'height':
      return normalizeCabinetStack(node)[index]?.height
    case 'shelfCount':
      return compartmentShelfCount(part)
    case 'drawerCount':
      return compartmentDrawerCount(part)
    case 'doorType':
      return compartmentDoorType(part, node.width)
    case 'sinkLayout':
      return compartmentSinkLayout(part)
    case 'pantryRackStyle':
      return compartmentPullOutPantryRackStyle(part)
    case 'cooktopLayout':
      return compartmentCooktopLayout(part, part.type as CabinetCooktopCompartmentType)
    case 'burnersOn':
      return compartmentCooktopBurnersOn(part)
    case 'cooktopShowGrate':
      return compartmentCooktopShowGrate(part)
  }
  return (part as Record<string, unknown>)[field]
}

function changed(part: CabinetCompartment, field: string, value: unknown): CabinetCompartment {
  switch (field) {
    case 'family':
      return { ...newCabinetCompartment(starts(value as Family)), id: part.id }
    case 'type':
      return patchCompartment(
        part,
        (isFridgeCompartmentType(value as CabinetCompartmentType)
          ? { type: value, height: part.height ?? FRIDGE_COLUMN_HEIGHT }
          : {
              type: value,
              cooktopLayout:
                value === 'cooktop-gas'
                  ? COOKTOP_DEFAULT_GAS_LAYOUT
                  : COOKTOP_DEFAULT_INDUCTION_LAYOUT,
              height: part.height ?? 0.08,
              cooktopBurnersOn: compartmentCooktopBurnersOn(part),
              cooktopShowGrate: compartmentCooktopShowGrate(part),
            }) as Parameters<typeof patchCompartment>[1],
      )
    case 'burnersOn': {
      const count = compartmentCooktopElementCount(part, part.type as CabinetCooktopCompartmentType)
      return patchCompartment(part, {
        cooktopBurnersOn: value === true,
        cooktopActiveBurners: value ? Array.from({ length: count }, (_, index) => index) : [],
        cooktopKnobProgress: Array.from({ length: count }, () => (value ? 1 : 0)),
      })
    }
  }
  return patchCompartment(part, { [field]: value } as Parameters<typeof patchCompartment>[1])
}

/** Writes one row of a compartment, and what its module becomes with it. */
export function writeCompartment(
  scene: SceneApi,
  node: CabinetEditableNode,
  { index, field }: CompartmentRow,
  value: unknown,
  run: CabinetNode | undefined,
): boolean {
  if (field === 'height')
    return writeCabinetStack(scene, node, resizeCabinetCompartmentStack(node, index, Number(value)))
  const part = stackForCabinet(node)[index]!
  const { stack, modulePatch } = resolveCompartmentTransition({
    node,
    parentRun: run,
    index,
    next: changed(part, field, value),
  })
  return writeCabinetStack(scene, node, stack, modulePatch)
}
