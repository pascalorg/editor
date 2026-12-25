import {
  type AnyNode,
  type AnyNodeId,
  type CabinetModuleNode,
  type CabinetNode,
  formatFixed,
  type MessageDescriptor,
  type ParamAction,
  type ParametricTarget,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamListItem,
  type ParamText,
  type ParamValues,
  type SceneApi,
} from '@pascal-app/core'
import { lengthText, namedText, noticesField } from '../shared/inspector-copy'
import { oncePerScene } from '../shared/per-scene'
import {
  COMPARTMENT_TITLES,
  compartmentGroups,
  compartmentKey,
  compartmentsField,
  compartmentValue,
  writeCompartment,
} from './compartment-fields'
import { finishKitchenRun } from './finish-operation'
import { animateCabinetOperationState, dropCabinetAnimation } from './interaction'
import { KITCHEN_ITEM_LABELS, KITCHEN_ITEMS } from './kitchen-catalog'
import {
  type PlannedModule,
  planKitchenAddition,
  planModuleWidth,
  stageCabinetEdit,
  writeCabinetModule,
  writeKitchenAddition,
  writeKitchenReplacement,
} from './module-edit'
import { cabinetModulePanelContext } from './panel-context'
import {
  cabinetModuleSupportsPresets,
  cabinetModuleSupportsTopFinish,
  cabinetModuleUsesFixedApplianceWidth,
} from './panel-visibility'
import { cabinetPlacementNotice } from './placement-notice'
import type { CabinetPresetId } from './presets'
import { CABINET_DIMENSION_PROFILES, cabinetDimensionProfileId } from './profiles'
import { CABINET_REVEAL_GAPS, cabinetRevealGapId } from './reveals'
import { type CabinetEditableNode, planCabinetRunEdit } from './run-edit'
import { cabinetWallFillerPlan } from './run-finishing'
import { sortRunModules } from './run-layout'
import {
  addCabinetModuleSide,
  addWallChildAbove,
  type CabinetRunArrayDirection,
  cabinetCeilingGap,
  cabinetModuleCeilingOverflow,
  cabinetModulesForRun,
  cabinetRunArrayPlan,
  cabinetRunWidthEqualizationPlan,
  duplicateCabinetModuleAlongRun,
  equalizeCabinetRunWidths,
  resolveCabinetType,
  switchCabinetToBase,
  switchCabinetToTall,
  wallChildAdditionOverlaps,
  wallChildOf,
} from './run-ops'
import {
  isFridgeCompartmentType,
  isHoodCompartmentType,
  minCabinetCarcassHeightForStack,
  stackForCabinet,
} from './stack'
import { commitStagedEdit, type StagedEdit, stageSceneEdit } from './stage-edit'
import { validateCabinetRun } from './validation'
import { CABINET_WALL_HEIGHT_PRESETS, cabinetWallHeightPresetId } from './wall-height-presets'
import { CABINET_STANDARD_WIDTHS, cabinetStandardWidthId } from './widths'

type Context = ParametricTargetContext
type Field = ParamField<ParamValues>
type Nodes = Record<AnyNodeId, AnyNode>

// ─── Copy ────────────────────────────────────────────────────────────

const TEXT = {
  none: /* i18n */ { id: 'node.cabinet.panel.none', message: 'None' },
  position: /* i18n */ { id: 'node.cabinet.panel.position', message: 'Position' },
  noRoom: /* i18n */ {
    id: 'node.cabinet.panel.noRoom',
    message: 'No space in this run. No base cabinet can shrink enough to fit this item.',
  },
}

const segmented = (
  key: string,
  label: ParamText,
  optionLabels: Readonly<Record<string, ParamText>>,
): Field => ({
  key,
  label,
  kind: 'enum',
  display: 'segmented',
  options: Object.keys(optionLabels),
  optionLabels,
})
const toggle = (key: string, label: ParamText): Field => ({ key, label, kind: 'boolean' })
const length = (
  key: string,
  label: ParamText,
  min: number,
  max: number,
  step: number,
  precision = 2,
): Field => ({ key, label, kind: 'number', unit: 'm', min, max, step, precision })

const labelsOf = <T extends { id: string }>(
  options: readonly T[],
  label: (option: T) => ParamText,
): Record<string, ParamText> =>
  Object.fromEntries(options.map((option) => [option.id, label(option)]))

const HEIGHT_PRESETS: Field = {
  ...segmented(
    'heightPreset',
    /* i18n */ { id: 'node.cabinet.panel.heightPreset', message: 'Height preset' },
    labelsOf(CABINET_WALL_HEIGHT_PRESETS, ({ label }) => namedText(label)),
  ),
}

function frontFields(node: CabinetEditableNode): Field[] {
  return [
    segmented(
      'frontStyle',
      /* i18n */ { id: 'node.cabinet.panel.style', message: 'Style' },
      {
        slab: /* i18n */ { id: 'node.cabinet.panel.slab', message: 'Slab' },
        shaker: /* i18n */ { id: 'node.cabinet.panel.shaker', message: 'Shaker' },
        'raised-arch': /* i18n */ { id: 'node.cabinet.panel.raisedArch', message: 'Raised Arch' },
      },
    ),
    segmented(
      'frontOverlay',
      /* i18n */ { id: 'node.cabinet.panel.mounting', message: 'Mounting' },
      {
        full: /* i18n */ { id: 'node.cabinet.panel.overlay', message: 'Overlay' },
        inset: /* i18n */ { id: 'node.cabinet.panel.inset', message: 'Inset' },
      },
    ),
    segmented(
      'revealGap',
      /* i18n */ { id: 'node.cabinet.panel.revealGap', message: 'Reveal gap' },
      labelsOf(CABINET_REVEAL_GAPS, ({ label }) => namedText(label)),
    ),
    segmented(
      'handleStyle',
      /* i18n */ { id: 'node.cabinet.panel.handles', message: 'Handles' },
      {
        bar: /* i18n */ { id: 'node.cabinet.panel.bar', message: 'Bar' },
        knob: /* i18n */ { id: 'node.cabinet.panel.knob', message: 'Knob' },
        cutout: /* i18n */ { id: 'node.cabinet.panel.cutout', message: 'Cutout' },
        hole: /* i18n */ { id: 'node.cabinet.panel.hole', message: 'Hole' },
        none: TEXT.none,
      },
    ),
    ...(node.handleStyle === 'bar' || node.handleStyle === 'knob'
      ? [
          segmented(
            'handlePosition',
            /* i18n */ { id: 'node.cabinet.panel.handlePosition', message: 'Handle position' },
            {
              auto: /* i18n */ { id: 'node.cabinet.panel.auto', message: 'Auto' },
              top: /* i18n */ { id: 'node.cabinet.panel.top', message: 'Top' },
              center: /* i18n */ { id: 'node.cabinet.panel.center', message: 'Center' },
            },
          ),
        ]
      : []),
  ]
}

// ─── Notices ─────────────────────────────────────────────────────────

/** A run with the corner legs and stacked runs that belong to it. */
function runsOf(run: CabinetNode, nodes: Nodes): CabinetNode[] {
  const found = new Map<string, CabinetNode>()
  const visit = (node: AnyNode | undefined) => {
    if (node?.type === 'cabinet') {
      if (found.has(node.id)) return
      found.set(node.id, node)
    } else if (node?.type !== 'cabinet-module') return
    for (const id of node.children) visit(nodes[id as AnyNodeId])
  }
  visit(run)
  return [...found.values()]
}

function noticeGroup(
  node: CabinetEditableNode,
  run: CabinetNode | undefined,
  nodes: Nodes,
  context: Context,
): ParamGroup<ParamValues>[] {
  const notices: ParamListItem[] = []
  const said = context.view?.notice as ParamText | undefined
  if (said) notices.push({ key: 'refused', label: said })
  const clearance = cabinetPlacementNotice(node, { nodes })
  if (clearance) notices.push({ key: 'clearance', label: clearance.line })
  if (run)
    for (const member of runsOf(run, nodes)) {
      const report = validateCabinetRun(member, cabinetModulesForRun(member, nodes), { nodes })
      for (const issue of [...report.errors, ...report.warnings])
        notices.push({
          key: `${issue.code}-${issue.nodeIds.join('-')}`,
          label: namedText(issue.message),
        })
    }
  const overflow = node.type === 'cabinet-module' ? cabinetModuleCeilingOverflow(node, nodes) : 0
  if (overflow > 1e-4)
    notices.push({
      key: 'ceiling',
      label: /* i18n */ {
        id: 'node.cabinet.panel.aboveCeiling',
        message: 'Finished height extends {overflow} mm above the ceiling.',
        values: { overflow: formatFixed(overflow * 1000, 0, context.display?.locale ?? 'en') },
      },
    })
  const fields = noticesField('notices', notices)
  return fields.length ? [{ label: 'Planning checks', fields }] : []
}

// ─── A module, or a run without modules ──────────────────────────────

const runAround = (node: CabinetEditableNode, nodes: Nodes) =>
  node.type === 'cabinet-module' ? cabinetModulePanelContext(node, nodes)?.parentRun : undefined
const isHood = (node: CabinetEditableNode) => {
  const stack = stackForCabinet(node)
  return stack.length > 0 && stack.every(({ type }) => isHoodCompartmentType(type))
}
const hangsOnModule = (node: CabinetEditableNode, nodes: Nodes) =>
  node.type === 'cabinet-module' &&
  !!node.parentId &&
  nodes[node.parentId as AnyNodeId]?.type === 'cabinet-module'

function sizeFields(node: CabinetEditableNode, run: CabinetNode | undefined, nodes: Nodes) {
  const WIDTH = /* i18n */ { id: 'node.cabinet.panel.width', message: 'Width' }
  const HEIGHT = /* i18n */ { id: 'node.cabinet.panel.height', message: 'Height' }
  if (node.type === 'cabinet-module' && node.moduleKind === 'wall-filler')
    return [
      {
        ...length('width', WIDTH, 0.05, 3, 0.001, 3),
        hint: /* i18n */ {
          id: 'node.cabinet.panel.solidMatchingFrontBetweenTheCabinet',
          message:
            'Solid matching front between the cabinet and wall. Countertop and toe-kick continue across this filler.',
        },
      } as Field,
      length('carcassHeight', HEIGHT, 0.4, 2.4, 0.01),
    ]
  const hood = isHood(node)
  const module = node.type === 'cabinet-module' ? node : null
  const hangs = module && (hangsOnModule(module, nodes) || run?.runTier === 'wall')
  return [
    ...(module && !hood && !cabinetModuleUsesFixedApplianceWidth(module)
      ? [
          segmented(
            'standardWidth',
            /* i18n */ { id: 'node.cabinet.panel.standardWidth', message: 'Standard width' },
            labelsOf(CABINET_STANDARD_WIDTHS, ({ label }) => namedText(label)),
          ),
        ]
      : []),
    ...(hangs && !hood ? [HEIGHT_PRESETS] : []),
    length('width', WIDTH, 0.3, 3, 0.05),
    ...(hood
      ? []
      : [
          length(
            'depth',
            /* i18n */ { id: 'node.cabinet.panel.depth', message: 'Depth' },
            0.3,
            1.2,
            0.01,
          ),
          length(
            'carcassHeight',
            HEIGHT,
            module ? Math.max(0.4, minCabinetCarcassHeightForStack(module)) : 0.4,
            module && resolveCabinetType(module, run) === 'tall' ? 2.4 : 1.4,
            0.01,
          ),
        ]),
  ]
}

/** How an item sits in the run: its width, and the neighbours that give way. */
function itemDetail(
  planned: readonly PlannedModule[],
  itemId: string,
  width: number,
  nodes: Nodes,
  context: Context,
): MessageDescriptor {
  const resized = planned.filter(
    ({ id, width: next }) =>
      id !== itemId &&
      Math.abs(((nodes[id as AnyNodeId] as CabinetModuleNode | undefined)?.width ?? next) - next) >
        1e-4,
  ).length
  return resized
    ? /* i18n */ {
        id: 'node.cabinet.panel.itemResizes',
        message:
          '{width} · {count, plural, one {resizes {number} neighbour} other {resizes {number} neighbours}}',
        values: { width: lengthText(width, context), count: resized, number: String(resized) },
      }
    : (namedText(lengthText(width, context)) as MessageDescriptor)
}

const cannotFit = (width: number, context: Context): ParamText => /* i18n */ ({
  id: 'node.cabinet.kitchenModuleActions.cannotFit',
  message:
    'This {width} item cannot fit within the current run and its wall or corner limits. Move an end cabinet or free space, then try again.',
  values: { width: lengthText(width, context) },
})

const RUN_ITEMS = KITCHEN_ITEMS.filter(({ id }) => id !== 'wall-cabinet')

/** The kitchen item a module is as shipped; null once it was changed. */
function standingItem(node: CabinetModuleNode, run: CabinetNode | undefined) {
  const types = (stack: CabinetModuleNode['stack']) => stack?.map(({ type }) => type).join() ?? ''
  return (
    RUN_ITEMS.find((item) => {
      const patch = item.createPatch(run)
      return (
        Math.abs((patch.width ?? 0) - node.width) < 1e-4 &&
        (patch.cabinetType ?? 'base') === resolveCabinetType(node, run) &&
        types(patch.stack) === types(node.stack)
      )
    })?.id ?? null
  )
}

function kitchenGroups(
  node: CabinetModuleNode,
  run: CabinetNode,
  nodes: Nodes,
  context: Context,
): ParamGroup<ParamValues>[] {
  const { sceneApi } = context
  const reflowed = new Map<number, readonly PlannedModule[] | null>()
  const taking = (width: number) => {
    if (!reflowed.has(width)) reflowed.set(width, planModuleWidth(sceneApi, node, width))
    return reflowed.get(width)!
  }
  const replaces = wallChildOf(node, nodes)
  const groups: ParamGroup<ParamValues>[] = [
    {
      label: 'Replace with',
      defaultExpanded: false,
      fields: [
        {
          key: 'item',
          label: /* i18n */ { id: 'node.cabinet.panel.replaceWith', message: 'Replace with…' },
          kind: 'preset',
          ...(replaces && {
            hint: /* i18n */ {
              id: 'node.cabinet.panel.tallReplacesUpper',
              message: 'A tall item takes the place of the cabinet above.',
            },
          }),
          presets: RUN_ITEMS.map(({ id, createPatch }) => {
            const width = createPatch(run).width ?? node.width
            const planned = taking(width)
            return {
              id,
              label: KITCHEN_ITEM_LABELS[id],
              patch: { item: id },
              image: `/icons/kitchen/${id}.webp`,
              ...(planned
                ? { detail: itemDetail(planned, node.id, width, nodes, context) }
                : { unavailable: cannotFit(width, context) }),
            }
          }),
        },
      ],
    },
  ]
  if (node.parentId !== run.id || run.runTier === 'wall') return groups
  for (const side of ['left', 'right'] as const) {
    const add = RUN_ITEMS.flatMap(({ id }) => {
      if (!planKitchenAddition(nodes, node, id, side)) return []
      return [
        {
          label: KITCHEN_ITEM_LABELS[id],
          onClick: () => {
            let added: AnyNodeId | null = null
            const live = sceneApi.get<CabinetModuleNode>(node.id)
            const edit =
              live &&
              stageCabinetEdit(sceneApi, (scene) => {
                added = writeKitchenAddition(scene, live, id, side)
                return !!added
              })
            if (!edit || !added) return
            commitStagedEdit(sceneApi, edit)
            context.select(added)
          },
        },
      ]
    })
    groups.push({
      label: side === 'left' ? 'Add on the left' : 'Add on the right',
      defaultExpanded: false,
      fields: [
        {
          key: `add-${side}`,
          kind: 'list',
          items: [],
          add,
          ...(!add.length && {
            empty: /* i18n */ {
              id: 'node.cabinet.panel.noItemFits',
              message: 'No kitchen item fits here. Free some space in this run first.',
            },
          }),
        },
      ],
    })
  }
  return groups
}

function moduleGroups(node: CabinetEditableNode, nodes: Nodes, context: Context) {
  const run = runAround(node, nodes)
  const module = node.type === 'cabinet-module' ? node : null
  const notices = noticeGroup(
    node,
    module ? run : node.type === 'cabinet' ? node : undefined,
    nodes,
    context,
  )
  const size = { label: 'Dimensions', fields: sizeFields(node, run, nodes) }
  if (module?.moduleKind === 'wall-filler') return [...notices, size]
  const hood = isHood(node)
  const groups: ParamGroup<ParamValues>[] = [
    ...notices,
    size,
    ...compartmentGroups(node, hangsOnModule(node, nodes)),
    {
      label: 'Compartments',
      fields: [compartmentsField(node, context)],
    },
  ]
  if (!hood) {
    const fridge = module && stackForCabinet(node).some(({ type }) => isFridgeCompartmentType(type))
    groups.push({
      label: 'Fronts',
      fields: [
        ...(fridge
          ? [
              {
                ...segmented(
                  'applianceFront',
                  /* i18n */ {
                    id: 'node.cabinet.panel.applianceFront',
                    message: 'Appliance front',
                  },
                  {
                    appliance: /* i18n */ {
                      id: 'node.cabinet.panel.appliance',
                      message: 'Appliance',
                    },
                    panel: /* i18n */ {
                      id: 'node.cabinet.panel.cabinetPanel',
                      message: 'Cabinet panel',
                    },
                  },
                ),
              } as Field,
            ]
          : []),
        ...frontFields(node),
      ],
    })
  }
  if (module && run && !hood)
    groups.push({
      label: 'Cabinet type',
      fields: [
        segmented(
          'cabinetType',
          /* i18n */ { id: 'node.cabinet.panel.cabinetType', message: 'Cabinet Type' },
          {
            base: /* i18n */ { id: 'node.cabinet.panel.baseCabinet', message: 'Base Cabinet' },
            tall: /* i18n */ { id: 'node.cabinet.panel.tallCabinet', message: 'Tall Cabinet' },
          },
        ),
      ],
    })
  if (
    module &&
    !hood &&
    cabinetModuleSupportsTopFinish({
      module,
      parentIsModule: hangsOnModule(node, nodes),
      parentRun: run,
    })
  )
    groups.push({
      label: 'Top and ceiling',
      fields: [
        segmented(
          'topFinish',
          /* i18n */ { id: 'node.cabinet.panel.finish', message: 'Finish' },
          {
            none: TEXT.none,
            'top-cabinet': /* i18n */ {
              id: 'node.cabinet.panel.topCabinet',
              message: 'Top Cabinet',
            },
            trim: /* i18n */ { id: 'node.cabinet.panel.trimSoffit', message: 'Trim / Soffit' },
          },
        ),
        ...(module.topFinish !== 'none'
          ? [
              length(
                'topFinishHeight',
                /* i18n */ { id: 'node.cabinet.panel.topHeight', message: 'Top height' },
                0,
                1.2,
                0.01,
              ),
              length(
                'topFinishDepth',
                /* i18n */ { id: 'node.cabinet.panel.topDepth', message: 'Top depth' },
                0.15,
                1.2,
                0.01,
              ),
            ]
          : []),
      ],
    })
  if (module && run && cabinetModuleSupportsPresets(module))
    groups.push(...kitchenGroups(module, run, nodes, context))
  if (!hood)
    groups.push({
      label: 'Opening preview',
      defaultExpanded: false,
      fields: [
        {
          key: 'openPercent',
          label: /* i18n */ { id: 'node.cabinet.panel.open', message: 'Open' },
          kind: 'number',
          unit: '%',
          min: 0,
          max: 100,
          step: 1,
        },
      ],
    })
  return groups
}

// ─── A run ───────────────────────────────────────────────────────────

type ArrayView = {
  source: AnyNodeId | null
  copies: number
  spacing: number
  direction: CabinetRunArrayDirection
}
const ARRAY = 'array.'

/** What "Duplicate along run" is turned to. The inspector's own, never saved. */
function arrayView(modules: readonly CabinetModuleNode[], view: Context['view']): ArrayView {
  const chosen = view?.array as Partial<ArrayView> | undefined
  const standard = modules.filter(({ moduleKind }) => moduleKind === 'standard')
  const source = standard.find(({ id }) => id === chosen?.source) ?? standard[0]
  return { copies: 2, spacing: 0, direction: 'right', ...chosen, source: source?.id ?? null }
}

const arrayOptions = (array: ArrayView) => ({
  copyCount: array.copies,
  direction: array.direction,
  sourceModuleId: array.source,
  spacing: array.spacing,
})

const moduleName = (module: CabinetModuleNode, index: number): ParamText =>
  module.name
    ? namedText(module.name)
    : /* i18n */ {
        id: 'node.cabinet.runPanel.moduleNumber',
        message: 'Module {number}',
        values: { number: index + 1 },
      }

function moduleSummary(module: CabinetModuleNode): ParamText {
  if ((module.cabinetType ?? 'base') === 'tall')
    return /* i18n */ { id: 'node.cabinet.runPanel.summaryTall', message: 'Tall cabinet' }
  const stack = stackForCabinet(module)
  if (stack.length === 1)
    return /* i18n */ {
      id: 'node.cabinet.runPanel.summaryCompartment',
      message:
        '{type, select, shelf {Shelf} drawer {Drawer} door {Door} oven {Oven} microwave {Microwave} dishwasher {Dishwasher} sink {Sink} cooktop_gas {Gas cooktop} cooktop_induction {Induction cooktop} pull_out_pantry {Pull-out pantry} fridge_single {Fridge} fridge_double {Double fridge} fridge_top_freezer {Top-freezer fridge} fridge_bottom_freezer {Bottom-freezer fridge} hood_pyramid {Pyramid hood} hood_curved_glass {Curved glass hood} other {{raw}}}',
      values: { type: stack[0]!.type.replaceAll('-', '_'), raw: stack[0]!.type },
    }
  return /* i18n */ {
    id: 'node.cabinet.runPanel.summaryCompartments',
    message: '{count, plural, one {{number} compartment} other {{number} compartments}}',
    values: { count: stack.length, number: String(stack.length) },
  }
}

function runGroups(
  node: CabinetNode,
  modules: CabinetModuleNode[],
  nodes: Nodes,
  context: Context,
): ParamGroup<ParamValues>[] {
  const { sceneApi } = context
  const addSide = (side: 'left' | 'right') => () => {
    const live = sceneApi.get<CabinetNode>(node.id)
    if (!live) return
    let added: AnyNodeId | null = null
    const edit = stageCabinetEdit(sceneApi, (scene) => {
      added = addCabinetModuleSide({ anchorModule: null, run: live, sceneApi: scene, side })
      return !!added
    })
    if (!edit || !added) return
    commitStagedEdit(sceneApi, edit)
    context.select(added)
  }
  const standard = modules.filter(({ moduleKind }) => moduleKind === 'standard')
  const array = arrayView(modules, context.view)
  const plan = cabinetRunArrayPlan(node, nodes, arrayOptions(array))
  const fillers = cabinetWallFillerPlan(node, modules, nodes)
  const ledge = node.barLedge
  return [
    ...noticeGroup(node, node, nodes, context),
    {
      label: 'Modules',
      fields: [
        {
          key: 'modules',
          kind: 'list',
          items: modules.map((module, index) => ({
            key: module.id,
            label: moduleName(module, index),
            detail: moduleSummary(module),
            onSelect: () => context.select(module.id),
            ...(modules.length > 1 && { onRemove: () => sceneApi.delete(module.id) }),
          })),
          add: [
            {
              label: /* i18n */ { id: 'node.cabinet.runPanel.addLeft', message: 'Add left' },
              onClick: addSide('left'),
            },
            {
              label: /* i18n */ { id: 'node.cabinet.runPanel.addRight', message: 'Add right' },
              onClick: addSide('right'),
            },
          ],
        },
      ],
    },
    {
      label: 'Finish and align',
      fields: [
        {
          ...toggle(
            'withFinishedEnds',
            /* i18n */ {
              id: 'node.cabinet.runPanel.finishedExposedEnds',
              message: 'Finished exposed ends',
            },
          ),
          hint: fillers.length
            ? /* i18n */ {
                id: 'node.cabinet.panel.fillerPlan',
                message: 'Wall fillers: {sides}',
                values: {
                  sides: fillers
                    .map(
                      ({ side, width }) =>
                        `${side === 'left' ? '←' : '→'} ${lengthText(width, context)}`,
                    )
                    .join(' · '),
                },
              }
            : /* i18n */ {
                id: 'node.cabinet.runPanel.fits50150MmGapsAt',
                message: 'Fits 50–150 mm gaps at run ends beside perpendicular walls.',
              },
        } as Field,
      ],
    },
    {
      label: 'Duplicate along run',
      fields: [
        {
          key: `${ARRAY}source`,
          label: /* i18n */ { id: 'node.cabinet.runPanel.sourceModule', message: 'Source module' },
          kind: 'enum',
          display: 'segmented',
          options: standard.map(({ id }) => id),
          optionLabels: Object.fromEntries(
            standard.map((module) => [module.id, moduleName(module, modules.indexOf(module))]),
          ),
        },
        {
          key: `${ARRAY}copies`,
          label: /* i18n */ { id: 'node.cabinet.runPanel.copies', message: 'Copies' },
          kind: 'number',
          min: 1,
          max: 20,
          step: 1,
          precision: 0,
        },
        length(
          `${ARRAY}spacing`,
          /* i18n */ { id: 'node.cabinet.runPanel.spacing', message: 'Spacing' },
          0,
          2,
          0.01,
        ),
        {
          ...segmented(
            `${ARRAY}direction`,
            /* i18n */ { id: 'node.cabinet.runPanel.direction', message: 'Direction' },
            {
              left: /* i18n */ { id: 'node.cabinet.runPanel.left', message: 'Left' },
              right: /* i18n */ { id: 'node.cabinet.runPanel.right', message: 'Right' },
            },
          ),
          ...(!plan.ok &&
            plan.reason === 'no-space' && {
              hint: /* i18n */ {
                id: 'node.cabinet.runPanel.arrayNoRoom',
                message: 'There is not enough room in this run for the requested array',
              },
            }),
        } as Field,
      ],
    },
    {
      label: 'Shared plinth and countertop',
      fields: [
        ...(node.runTier === 'base'
          ? [
              segmented(
                'profile',
                /* i18n */ {
                  id: 'node.cabinet.runPanel.standardDimensions',
                  message: 'Standard dimensions',
                },
                {
                  'metric-base': /* i18n */ {
                    id: 'node.cabinet.runPanel.metricProfile',
                    message: 'Metric · 600 mm',
                  },
                  'us-base': /* i18n */ {
                    id: 'node.cabinet.runPanel.usProfile',
                    message: 'US · 24 in',
                  },
                },
              ),
            ]
          : []),
        ...(node.runTier === 'wall' ? [HEIGHT_PRESETS] : []),
        length(
          'depth',
          /* i18n */ { id: 'node.cabinet.runPanel.depth', message: 'Depth' },
          0.3,
          1.2,
          0.01,
        ),
        length(
          'carcassHeight',
          /* i18n */ { id: 'node.cabinet.runPanel.carcassHeight', message: 'Carcass height' },
          Math.max(0.4, ...modules.map((module) => minCabinetCarcassHeightForStack(module))),
          node.runTier === 'tall' ? 2.4 : 1.4,
          0.01,
        ),
        toggle(
          'showPlinth',
          /* i18n */ { id: 'node.cabinet.runPanel.showPlinth', message: 'Show plinth' },
        ),
        ...(node.showPlinth
          ? [
              length(
                'plinthHeight',
                /* i18n */ { id: 'node.cabinet.runPanel.plinthHeight', message: 'Plinth height' },
                0.02,
                0.3,
                0.01,
              ),
            ]
          : []),
        toggle(
          'withCountertop',
          /* i18n */ { id: 'node.cabinet.runPanel.showCountertop', message: 'Show countertop' },
        ),
        ...(node.withCountertop
          ? [
              length(
                'countertopThickness',
                /* i18n */ {
                  id: 'node.cabinet.runPanel.countertopHeight',
                  message: 'Countertop height',
                },
                0.005,
                0.08,
                0.005,
                3,
              ),
              length(
                'countertopOverhang',
                /* i18n */ {
                  id: 'node.cabinet.runPanel.countertopDepth',
                  message: 'Countertop depth',
                },
                0,
                0.12,
                0.005,
              ),
            ]
          : []),
      ],
    },
    {
      label: 'Island and bar',
      fields: [
        ...(node.withCountertop && ledge?.edge !== 'back'
          ? [
              length(
                'countertopBackOverhang',
                /* i18n */ {
                  id: 'node.cabinet.runPanel.seatingOverhang',
                  message: 'Seating overhang',
                },
                0,
                0.45,
                0.05,
              ),
            ]
          : []),
        toggle(
          'withFinishedBack',
          /* i18n */ { id: 'node.cabinet.runPanel.finishedBack', message: 'Finished back' },
        ),
        ...(node.withCountertop
          ? [
              toggle(
                'withWaterfall',
                /* i18n */ { id: 'node.cabinet.runPanel.waterfallEnds', message: 'Waterfall ends' },
              ),
            ]
          : []),
        toggle(
          'bar',
          /* i18n */ { id: 'node.cabinet.runPanel.barCounter', message: 'Bar counter' },
        ),
        ...(ledge
          ? [
              segmented(
                'bar.edge',
                /* i18n */ { id: 'node.cabinet.panel.barEdge', message: 'Bar side' },
                {
                  back: /* i18n */ { id: 'node.cabinet.runPanel.back', message: 'Back' },
                  left: /* i18n */ { id: 'node.cabinet.runPanel.left', message: 'Left' },
                  right: /* i18n */ { id: 'node.cabinet.runPanel.right', message: 'Right' },
                },
              ),
              length(
                'bar.height',
                /* i18n */ { id: 'node.cabinet.runPanel.barHeight', message: 'Bar height' },
                0.9,
                1.3,
                0.01,
              ),
              length(
                'bar.depth',
                /* i18n */ { id: 'node.cabinet.runPanel.barDepth', message: 'Bar depth' },
                0.15,
                0.5,
                0.01,
              ),
            ]
          : []),
      ],
    },
    { label: 'Fronts', fields: frontFields(node) },
  ]
}

// ─── Values and writes ───────────────────────────────────────────────

const modulesOf = (node: CabinetEditableNode, nodes: Nodes) =>
  node.type === 'cabinet' ? sortRunModules(cabinetModulesForRun(node, nodes)) : []

function cabinetGroups(node: CabinetEditableNode, context: Context) {
  const nodes = context.sceneApi.nodes()
  const compute = () => {
    const modules = modulesOf(node, nodes)
    return node.type === 'cabinet' && modules.length
      ? runGroups(node, modules, nodes, context)
      : moduleGroups(node, nodes, context)
  }
  // The inspector asks on every store tick; the scene answers once.
  return nodes[node.id] === node
    ? oncePerScene(
        nodes,
        `cabinet:${node.id}:${JSON.stringify([context.view, context.display])}`,
        compute,
      )
    : compute()
}

function cabinetValue(node: CabinetEditableNode, key: string, context: Context): unknown {
  const nodes = context.sceneApi.nodes()
  if (key.startsWith(ARRAY))
    return arrayView(modulesOf(node, nodes), context.view)[
      key.slice(ARRAY.length) as keyof ArrayView
    ]
  const compartment = compartmentKey(node, key)
  if (compartment) return compartmentValue(node, compartment)
  switch (key) {
    case 'standardWidth':
      return cabinetStandardWidthId(node.width)
    case 'heightPreset':
      return cabinetWallHeightPresetId(node)
    case 'revealGap':
      return cabinetRevealGapId(node.frontGap)
    case 'profile':
      return node.type === 'cabinet' ? cabinetDimensionProfileId(node) : undefined
    case 'applianceFront':
      return node.panelReady ? 'panel' : 'appliance'
    case 'cabinetType':
      return node.type === 'cabinet-module'
        ? resolveCabinetType(node, runAround(node, nodes))
        : undefined
    case 'openPercent':
      return Math.round((node.operationState ?? 0) * 100)
    case 'item':
      return node.type === 'cabinet-module' ? standingItem(node, runAround(node, nodes)) : null
    case 'bar':
      return node.type === 'cabinet' && !!node.barLedge
    case 'bar.edge':
    case 'bar.height':
    case 'bar.depth':
      return node.type === 'cabinet'
        ? node.barLedge?.[key.slice(4) as 'edge' | 'height' | 'depth']
        : undefined
  }
  return (node as ParamValues)[key]
}

/** Rows that offer shipped sizes, while the node has another. */
const isCustom = (node: CabinetEditableNode, key: string, context: Context) =>
  ['standardWidth', 'heightPreset', 'revealGap', 'profile'].includes(key) &&
  cabinetValue(node, key, context) === 'custom'

const optionOf = <T extends { id: string }>(options: readonly T[], id: unknown) =>
  options.find((option) => option.id === id)

/** The stored fields a row writes. */
function storedPatch(node: CabinetEditableNode, key: string, value: unknown): ParamValues | null {
  const run = node.type === 'cabinet' ? node : null
  switch (key) {
    case 'standardWidth':
      return { width: optionOf(CABINET_STANDARD_WIDTHS, value)?.value }
    case 'heightPreset':
      return { carcassHeight: optionOf(CABINET_WALL_HEIGHT_PRESETS, value)?.value }
    case 'revealGap':
      return { frontGap: optionOf(CABINET_REVEAL_GAPS, value)?.value }
    case 'profile': {
      const profile = optionOf(CABINET_DIMENSION_PROFILES, value)
      return profile
        ? {
            carcassHeight: profile.carcassHeight,
            countertopThickness: profile.countertopThickness,
            depth: profile.depth,
            plinthHeight: profile.plinthHeight,
          }
        : null
    }
    case 'applianceFront':
      return { panelReady: value === 'panel' }
    case 'openPercent':
      return { operationState: Number(value) / 100 }
    case 'topFinish':
      return {
        topFinish: value,
        ...(value !== 'none' &&
          node.type === 'cabinet-module' &&
          node.topFinish === 'none' && { topFinishDepth: node.depth }),
      }
    case 'bar':
      return { barLedge: value ? { edge: 'back', height: 1.06, depth: 0.35 } : undefined }
    case 'bar.edge':
    case 'bar.height':
    case 'bar.depth':
      return run?.barLedge ? { barLedge: { ...run.barLedge, [key.slice(4)]: value } } : null
  }
  return { [key]: value }
}

/** What an edit of one row does to the scene; null when the run has no room for it. */
function stageRow(
  node: CabinetEditableNode,
  key: string,
  value: unknown,
  sceneApi: SceneApi,
): StagedEdit | null {
  const nodes = sceneApi.nodes()
  const compartment = compartmentKey(node, key)
  if (compartment)
    return stageCabinetEdit(sceneApi, (scene) =>
      writeCompartment(scene, node, compartment, value, runAround(node, nodes)),
    )
  if (node.type === 'cabinet-module') {
    const run = runAround(node, nodes)
    if (key === 'item')
      return stageCabinetEdit(sceneApi, (scene) =>
        writeKitchenReplacement(scene, node, value as CabinetPresetId),
      )
    if (key === 'cabinetType')
      return run
        ? stageCabinetEdit(sceneApi, (scene) =>
            (value === 'tall' ? switchCabinetToTall : switchCabinetToBase)({
              module: node,
              run,
              sceneApi: scene,
            }),
          )
        : null
  }
  const patch = storedPatch(node, key, value)
  if (!patch) return null
  if (node.type === 'cabinet' && modulesOf(node, nodes).length) {
    const updates = planCabinetRunEdit(sceneApi, node, patch as Partial<CabinetNode>)
    return (
      updates && {
        nodes,
        create: [],
        update: updates.map(([id, data]) => ({ id, data })),
        delete: [],
      }
    )
  }
  return stageCabinetEdit(sceneApi, (scene) =>
    writeCabinetModule(scene, node, patch as Partial<CabinetEditableNode>),
  )
}

/** Doors an edit opens by hand are no longer the animation's to move. */
function takeOverDoors(edit: StagedEdit | null) {
  for (const { id, data } of edit?.update ?? [])
    if ('operationState' in data) dropCabinetAnimation(id)
  return edit
}

// A slider step asks for the node's own fields and for its neighbours' apart; it is one plan.
let lastStep: { node: AnyNode; key: string; edit: StagedEdit | null } | null = null
function stepOf(node: CabinetEditableNode, patch: ParamValues, sceneApi: SceneApi) {
  const [row] = Object.keys(patch)
  if (!row || row.startsWith(ARRAY)) return null
  const key = JSON.stringify(patch)
  if (lastStep?.node !== node || lastStep.key !== key)
    lastStep = { node, key, edit: takeOverDoors(stageRow(node, row, patch[row], sceneApi)) }
  return lastStep.edit
}

// ─── Actions ─────────────────────────────────────────────────────────

type Action = ParamAction<CabinetEditableNode>

const commitWrite = (sceneApi: SceneApi, write: (scene: SceneApi) => unknown) =>
  commitStagedEdit(sceneApi, stageSceneEdit(sceneApi.nodes(), write))

function runActions(node: CabinetNode, context: Context): Action[] {
  const { sceneApi } = context
  const array = arrayView(modulesOf(node, sceneApi.nodes()), context.view)
  const finish = (action: 'align' | 'fill') => () => {
    try {
      const outcome = finishKitchenRun(
        sceneApi.nodes(),
        { runId: node.id, action },
        { activeLevelId: null },
      )
      if (outcome.changes) sceneApi.applyChanges!(outcome.changes as never)
      context.setView?.({ notice: undefined })
    } catch (error) {
      if (!(error instanceof Error)) throw error
      context.setView?.({ notice: namedText(error.message) })
    }
  }
  const asRun = (value: CabinetEditableNode) => value as CabinetNode
  return [
    {
      label: /* i18n */ {
        id: 'node.cabinet.runPanel.alignCabinetsHandles',
        message: 'Align cabinets & handles',
      },
      onClick: finish('align'),
    },
    {
      label: /* i18n */ { id: 'node.cabinet.runPanel.fitWallFillers', message: 'Fit wall fillers' },
      enabledIf: (live) => {
        const nodes = sceneApi.nodes()
        return cabinetWallFillerPlan(asRun(live), modulesOf(live, nodes), nodes).length > 0
      },
      onClick: finish('fill'),
    },
    {
      label: /* i18n */ { id: 'node.cabinet.runPanel.equalizeWidths', message: 'Equalize widths' },
      enabledIf: (live) => {
        const plan = cabinetRunWidthEqualizationPlan(asRun(live), sceneApi.nodes())
        return plan.ok && plan.changed
      },
      onClick: (live) =>
        commitWrite(sceneApi, (scene) =>
          equalizeCabinetRunWidths({ run: asRun(live), sceneApi: scene }),
        ),
    },
    {
      label: /* i18n */ { id: 'node.cabinet.runPanel.createArray', message: 'Create array' },
      enabledIf: (live) =>
        cabinetRunArrayPlan(asRun(live), sceneApi.nodes(), arrayOptions(array)).ok,
      onClick: (live) =>
        commitWrite(sceneApi, (scene) =>
          duplicateCabinetModuleAlongRun({
            run: asRun(live),
            sceneApi: scene,
            ...arrayOptions(array),
          }),
        ),
    },
  ]
}

function moduleActions(node: CabinetModuleNode, context: Context): Action[] {
  const { sceneApi } = context
  const nodes = sceneApi.nodes()
  const run = runAround(node, nodes)
  if (node.moduleKind === 'wall-filler' || isHood(node)) return []
  const base = run && node.parentId === run.id && resolveCabinetType(node, run) === 'base'
  const above = base ? wallChildOf(node, nodes) : null
  const add = (kind: 'cabinet' | 'hood', label: ParamText): Action => ({
    label,
    enabledIf: () => !wallChildAdditionOverlaps(node, run!, sceneApi.nodes()),
    onClick: (live) => {
      let added: AnyNodeId | null = null
      const edit = stageCabinetEdit(sceneApi, (scene) => {
        added = addWallChildAbove({
          kind,
          module: live as CabinetModuleNode,
          run: run!,
          sceneApi: scene,
        })
        return !!added
      })
      if (!edit || !added) return
      commitStagedEdit(sceneApi, edit)
      context.select(added)
    },
  })
  return [
    // "Select parent" of a cabinet that hangs on another goes to that one.
    ...(run && node.parentId !== run.id
      ? [
          {
            label: /* i18n */ {
              id: 'node.cabinet.panel.editKitchenRun',
              message: 'Edit kitchen run',
            },
            onClick: () => context.select(run.id),
          },
        ]
      : []),
    ...(above
      ? [
          {
            label: /* i18n */ {
              id: 'node.cabinet.panel.removeWallCabinet',
              message: 'Remove wall cabinet',
            },
            onClick: () => sceneApi.delete(above.id),
          },
        ]
      : base
        ? [
            add(
              'cabinet',
              /* i18n */ {
                id: 'node.cabinet.panel.addWallCabinet',
                message: 'Add wall cabinet',
              },
            ),
            add('hood', /* i18n */ { id: 'node.cabinet.panel.addChimney', message: 'Add chimney' }),
          ]
        : []),
    ...(node.topFinish !== 'none'
      ? [
          {
            label: /* i18n */ {
              id: 'node.cabinet.panel.fillToCeiling',
              message: 'Fill to ceiling',
            },
            onClick: (live: CabinetEditableNode) =>
              sceneApi.update(live.id, {
                topFinishHeight: cabinetCeilingGap(live as CabinetModuleNode, sceneApi.nodes()),
              } as Partial<AnyNode>),
          },
        ]
      : []),
    {
      label:
        (node.operationState ?? 0) >= 0.99
          ? /* i18n */ { id: 'node.cabinet.panel.closeCabinet', message: 'Close cabinet' }
          : /* i18n */ { id: 'node.cabinet.panel.openCabinet', message: 'Open cabinet' },
      onClick: (live) =>
        animateCabinetOperationState(live.id, (live.operationState ?? 0) >= 0.99 ? 0 : 1),
    },
  ]
}

/** Section titles, which only a scene can compute, for the message catalogs. */
export const CABINET_TITLES: ParamGroup<ParamValues>[] = [
  ...COMPARTMENT_TITLES,
  ...[
    'Add on the left',
    'Add on the right',
    'Cabinet type',
    'Compartments',
    'Duplicate along run',
    'Finish and align',
    'Fronts',
    'Island and bar',
    'Modules',
    'Opening preview',
    'Planning checks',
    'Replace with',
    'Shared plinth and countertop',
    'Top and ceiling',
  ].map((label) => ({ label, fields: [] })),
]

/** One inspector for a kitchen run and for each cabinet in it. */
export const cabinetTarget: ParametricTarget<CabinetEditableNode> = {
  groups: cabinetGroups,
  value: cabinetValue,
  mixed: isCustom,
  preview: (node, patch, { sceneApi }) =>
    (stepOf(node, patch, sceneApi)?.update.find(({ id }) => id === node.id)?.data as
      | Partial<CabinetEditableNode>
      | undefined) ?? null,
  previewOverrides: (node, patch, { sceneApi }) =>
    (stepOf(node, patch, sceneApi)?.update ?? [])
      .filter(({ id }) => id !== node.id)
      .map(({ id, data }) => [id, data] as const),
  commit(node, patch, context) {
    const { sceneApi } = context
    const [key] = Object.keys(patch)
    if (!key) return
    if (key.startsWith(ARRAY)) {
      const array = arrayView(modulesOf(node, sceneApi.nodes()), context.view)
      const value = key === `${ARRAY}copies` ? Math.round(Number(patch[key])) : patch[key]
      context.setView?.({ array: { ...array, [key.slice(ARRAY.length)]: value } })
      return
    }
    const edit = takeOverDoors(stageRow(node, key, patch[key], sceneApi))
    if (edit) commitStagedEdit(sceneApi, edit)
    if (!edit !== !!context.view?.notice)
      context.setView?.({ notice: edit ? undefined : TEXT.noRoom })
  },
  actions: (node, context) =>
    node.type === 'cabinet-module'
      ? moduleActions(node, context)
      : modulesOf(node, context.sceneApi.nodes()).length
        ? runActions(node, context)
        : [],
}
