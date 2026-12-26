import {
  type AnyNode,
  type AnyNodeId,
  type ElevatorNode,
  type LevelNode,
  type MessageDescriptor,
  normalizeElevatorDimensions,
  type ParamAction,
  type ParametricTarget,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamText,
  type ParamValues,
  requestElevatorLevel,
  resolveElevatorBuildingLevels,
  resolveElevatorDimensions,
  resolveElevatorServiceLevels,
  useInteractive,
} from '@pascal-app/core'
import { resolveElevatorSupportY, turnActions } from '@pascal-app/editor'
import {
  lengthText,
  levelText,
  noticesField,
  openingField,
  openingSwitch,
  openingsTurnedOff,
} from '../shared/inspector-copy'
import { useElevatorCutaway } from './inspection'
import {
  ELEVATOR_PRESETS,
  ELEVATOR_SECTION_FIELDS,
  elevatorPresetPatch,
  elevatorSectionReset,
} from './presets'

type Access = 'normal' | 'service' | 'disabled'
type PresetId = keyof typeof ELEVATOR_PRESETS
type Nodes = Record<string, AnyNode>
type Context = ParametricTargetContext
const ACCESS = 'access.'

/** The sizes that hold each other in check: an edit of one writes them all. */
const METRICS = new Set<string>([
  'width',
  'depth',
  'cabHeight',
  'shaftWidth',
  'shaftDepth',
  'shaftWallThickness',
  'doorWidth',
  'doorHeight',
])

const accessOf = (node: ElevatorNode, levelId: string): Access =>
  node.disabledLevelIds?.includes(levelId)
    ? 'disabled'
    : node.serviceOnlyLevelIds?.includes(levelId)
      ? 'service'
      : 'normal'

/** The floors the cab stops at now, with the ones it opens on for anyone or for staff. */
function stopsOf(node: ElevatorNode, nodes: Nodes) {
  const served = resolveElevatorServiceLevels(node, nodes)
  return { served, open: served.filter((level) => accessOf(node, level.id) !== 'disabled') }
}

/** The ends of the run as chosen, or as the lift reads when it names none. */
function endsOf(node: ElevatorNode, nodes: Nodes) {
  const levels = resolveElevatorBuildingLevels(node, nodes)
  const { served } = stopsOf(node, nodes)
  const chosen = (id: string | null | undefined) => levels.find((level) => level.id === id)?.id
  return {
    levels,
    from: chosen(node.fromLevelId) ?? served[0]?.id ?? '',
    to: chosen(node.toLevelId) ?? served.at(-1)?.id ?? '',
  }
}

/** The default stop an edit leaves: the one it has while that is open, else the first open one. */
function defaultStop(next: ElevatorNode, nodes: Nodes): string | null {
  const { open } = stopsOf(next, nodes)
  const kept = [next.defaultLevelId, next.fromLevelId].find((id) =>
    open.some((level) => level.id === id),
  )
  return kept ?? open[0]?.id ?? null
}

const length = (
  key: string,
  label: ParamText,
  min: number,
  more: { max?: number; step?: number } = {},
): ParamField<ParamValues> => ({
  key,
  kind: 'number',
  label,
  unit: 'm',
  min,
  step: 0.05,
  precision: 2,
  ...more,
})

const duration = (
  key: string,
  label: ParamText,
  max: number,
  step: number,
): ParamField<ParamValues> => ({ key, kind: 'number', label, unit: 'ms', min: 300, max, step })

const levelChoice = (
  key: string,
  label: ParamText,
  levels: readonly LevelNode[],
  context: Context,
): ParamField<ParamValues> => ({
  key,
  kind: 'enum',
  label,
  options: levels.map((level) => level.id),
  optionLabels: Object.fromEntries(levels.map((level) => [level.id, levelText(level, context)])),
})

const ACCESS_LABELS: Record<Access, MessageDescriptor> = {
  normal: /* i18n */ { id: 'node.elevator.access.normal', message: 'Normal' },
  service: /* i18n */ { id: 'node.elevator.access.serviceOnly', message: 'Service only' },
  disabled: /* i18n */ { id: 'node.elevator.panel.disabled', message: 'Disabled' },
}

function elevatorGroups(node: ElevatorNode, context: Context): ParamGroup<ParamValues>[] {
  const nodes = context.sceneApi.nodes() as Nodes
  const size = resolveElevatorDimensions(node)
  const { levels } = endsOf(node, nodes)
  const { served, open } = stopsOf(node, nodes)
  const cramped = served.some((level) => (level.height ?? 2.5) < size.cabHeight + 0.3)
  return [
    {
      label: 'Presets',
      fields: [
        {
          key: 'preset',
          kind: 'preset',
          presets: (Object.keys(ELEVATOR_PRESETS) as PresetId[]).map((id) => ({
            id,
            label: ELEVATOR_PRESETS[id].label,
            patch: { preset: id },
            image: `/icons/elevator-presets/${id}.webp`,
          })),
          hint: /* i18n */ {
            id: 'node.elevator.panel.cabInteriorAndDoorOpening',
            message:
              'Clear cab interior: {width} × {depth} × {height}. Door opening: {doorWidth} × {doorHeight}.',
            values: {
              width: lengthText(size.width - 0.16, context),
              depth: lengthText(size.depth - 0.08, context),
              height: lengthText(size.cabHeight - 0.16, context),
              doorWidth: lengthText(size.doorWidth, context),
              doorHeight: lengthText(size.doorHeight, context),
            },
          },
        },
        ...noticesField('headroom', [
          ...(cramped
            ? [
                {
                  key: 'headroom',
                  label: /* i18n */ {
                    id: 'node.elevator.panel.theCabNeedsMoreHeadroomThan',
                    message:
                      'The cab needs more headroom than one or more served floors provide. Check the floor heights.',
                  },
                },
              ]
            : []),
        ]),
      ],
    },
    {
      label: 'Cab',
      fields: [
        length('width', /* i18n */ { id: 'node.elevator.panel.width', message: 'Width' }, 0.8),
        length('depth', /* i18n */ { id: 'node.elevator.panel.depth', message: 'Depth' }, 0.8),
        length(
          'cabHeight',
          /* i18n */ { id: 'node.elevator.panel.cabHeight', message: 'Cab Height' },
          1.8,
        ),
      ],
    },
    {
      label: 'Shaft',
      fields: [
        {
          key: 'shaftStyle',
          kind: 'enum',
          display: 'segmented',
          label: /* i18n */ { id: 'node.elevator.panel.shaftStyle2', message: 'Shaft style' },
          options: ['solid', 'glass'],
          optionLabels: {
            solid: /* i18n */ { id: 'node.elevator.panel.solid', message: 'Solid' },
            glass: /* i18n */ { id: 'node.elevator.panel.glass', message: 'Glass' },
          },
        },
        length(
          'shaftWidth',
          /* i18n */ { id: 'node.elevator.panel.shaftWidth', message: 'Shaft Width' },
          size.width,
        ),
        length(
          'shaftDepth',
          /* i18n */ { id: 'node.elevator.panel.shaftDepth', message: 'Shaft Depth' },
          size.depth,
        ),
        length(
          'shaftWallThickness',
          /* i18n */ { id: 'node.elevator.panel.wallThickness', message: 'Wall Thickness' },
          0.04,
          { step: 0.01 },
        ),
        {
          key: 'cutaway',
          kind: 'boolean',
          label: /* i18n */ { id: 'node.elevator.panel.cutawayShaft', message: 'Cutaway shaft' },
          hint: /* i18n */ {
            id: 'node.elevator.panel.cutawayHint',
            message: 'Hides the shaft while the elevator is selected. Never saved.',
          },
        },
      ],
    },
    {
      label: 'Doors',
      fields: [
        {
          key: 'doorStyle',
          kind: 'enum',
          label: /* i18n */ {
            id: 'node.elevator.panel.doorOpeningStyle',
            message: 'Door opening style',
          },
          options: ['center-opening', 'single-left', 'single-right'],
          optionLabels: {
            'center-opening': /* i18n */ {
              id: 'node.elevator.panel.centerOpening',
              message: 'Center opening',
            },
            'single-left': /* i18n */ {
              id: 'node.elevator.panel.singleLeft',
              message: 'Single left',
            },
            'single-right': /* i18n */ {
              id: 'node.elevator.panel.singleRight',
              message: 'Single right',
            },
          },
        },
        {
          key: 'doorPanelStyle',
          kind: 'enum',
          label: /* i18n */ {
            id: 'node.elevator.panel.doorPanelStyle',
            message: 'Door panel style',
          },
          options: ['glass-frame', 'solid-panel', 'segmented-panel'],
          optionLabels: {
            'glass-frame': /* i18n */ {
              id: 'node.elevator.panel.glassFrame',
              message: 'Glass frame',
            },
            'solid-panel': /* i18n */ {
              id: 'node.elevator.panel.solidPanel',
              message: 'Solid panel',
            },
            'segmented-panel': /* i18n */ {
              id: 'node.elevator.panel.segmentedPanel',
              message: 'Segmented panel',
            },
          },
        },
        length(
          'doorWidth',
          /* i18n */ { id: 'node.elevator.panel.doorWidth', message: 'Door Width' },
          0.45,
          { max: size.width - 0.18 },
        ),
        length(
          'doorHeight',
          /* i18n */ { id: 'node.elevator.panel.doorHeight', message: 'Door Height' },
          1.2,
          { max: size.cabHeight - 0.1 },
        ),
      ],
    },
    {
      label: 'Service',
      fields: [
        levelChoice(
          'fromLevelId',
          /* i18n */ { id: 'node.elevator.panel.fromLevel', message: 'From level' },
          levels,
          context,
        ),
        levelChoice(
          'toLevelId',
          /* i18n */ { id: 'node.elevator.panel.toLevel', message: 'To level' },
          levels,
          context,
        ),
        ...(open.length
          ? [
              levelChoice(
                'defaultLevelId',
                /* i18n */ { id: 'node.elevator.panel.defaultFloor2', message: 'Default floor' },
                open,
                context,
              ),
            ]
          : noticesField('closed', [
              {
                key: 'closed',
                label: /* i18n */ {
                  id: 'node.elevator.panel.everyStopDisabled',
                  message: 'Every stop is disabled, so there is no default floor.',
                },
              },
            ])),
      ],
    },
    {
      label: 'Opening',
      fields: [
        openingField(
          /* i18n */ {
            id: 'node.elevator.panel.openingThrough',
            message: 'Openings in the floors and ceilings',
          },
        ),
      ],
    },
    {
      label: 'Access',
      fields: served.map((level) => ({
        key: ACCESS + level.id,
        kind: 'enum',
        display: 'segmented',
        label: levelText(level, context),
        options: ['normal', 'service', 'disabled'],
        optionLabels: ACCESS_LABELS,
      })),
    },
    {
      label: 'Motion',
      defaultExpanded: false,
      fields: [
        {
          key: 'speed',
          kind: 'number',
          label: /* i18n */ { id: 'node.elevator.panel.speed', message: 'Speed' },
          unit: 'm/s',
          min: 0.5,
          max: 8,
          step: 0.1,
        },
        duration(
          'doorDurationMs',
          /* i18n */ { id: 'node.elevator.panel.doorTime', message: 'Door Time' },
          2200,
          50,
        ),
        duration(
          'dwellMs',
          /* i18n */ { id: 'node.elevator.panel.dwell', message: 'Dwell' },
          5000,
          100,
        ),
      ],
    },
    {
      label: 'Position',
      defaultExpanded: false,
      fields: [
        { key: 'position', kind: 'vec3' },
        {
          key: 'rotation',
          kind: 'number',
          label: /* i18n */ { id: 'node.elevator.panel.rotation', message: 'Rotation' },
          unit: 'rad',
          min: -Math.PI,
          max: Math.PI,
          step: Math.PI / 180,
        },
      ],
    },
  ]
}

function elevatorValue(node: ElevatorNode, key: string, { sceneApi }: Context): unknown {
  const nodes = sceneApi.nodes() as Nodes
  if (key.startsWith(ACCESS)) return accessOf(node, key.slice(ACCESS.length))
  if (METRICS.has(key))
    return resolveElevatorDimensions(node)[key as 'width'] ?? (node as ParamValues)[key]
  switch (key) {
    case 'preset':
      return (
        (Object.keys(ELEVATOR_PRESETS) as PresetId[]).find((id) => {
          const { label: _label, ...fields } = ELEVATOR_PRESETS[id]
          return Object.entries(fields).every(
            ([field, value]) => (node as ParamValues)[field] === value,
          )
        }) ?? null
      )
    case 'cutaway':
      return useElevatorCutaway.getState().nodeId === node.id
    case 'fromLevelId':
      return endsOf(node, nodes).from
    case 'toLevelId':
      return endsOf(node, nodes).to
    case 'defaultLevelId':
      return defaultStop(node, nodes)
    case 'slabOpeningMode':
      return openingSwitch(node.id, nodes, node.slabOpeningMode ?? 'destination')
  }
  return (node as ParamValues)[key]
}

/** The stored fields one edit writes, lists and default together; null for the cutaway. */
export function elevatorInspectorPatch(
  node: ElevatorNode,
  patch: ParamValues,
  nodes: Nodes,
): Partial<ElevatorNode> | null {
  const [key] = Object.keys(patch)
  if (!key || key === 'cutaway') return null
  const value = patch[key]
  if (key === 'preset') return elevatorPresetPatch(node, value as PresetId)
  if (METRICS.has(key)) {
    const data = { [key]: Number(value) } as Partial<ElevatorNode>
    return { ...data, ...normalizeElevatorDimensions({ ...node, ...data }) }
  }
  const settled = (data: Partial<ElevatorNode>): Partial<ElevatorNode> => ({
    ...data,
    defaultLevelId: defaultStop({ ...node, ...data } as ElevatorNode, nodes),
  })
  if (key.startsWith(ACCESS)) {
    const levelId = key.slice(ACCESS.length)
    const list = (ids: readonly string[] | undefined, access: Access) => [
      ...(ids ?? []).filter((id) => id !== levelId),
      ...(value === access ? [levelId] : []),
    ]
    return settled({
      disabledLevelIds: list(node.disabledLevelIds, 'disabled'),
      serviceOnlyLevelIds: list(node.serviceOnlyLevelIds, 'service'),
    })
  }
  const support = (position: readonly number[], fromLevelId = node.fromLevelId) =>
    resolveElevatorSupportY({
      buildingId: node.parentId,
      preferredLevelId: fromLevelId ?? node.defaultLevelId,
      x: position[0]!,
      z: position[2]!,
    })
  switch (key) {
    case 'fromLevelId':
    case 'toLevelId': {
      const { from, to } = endsOf(node, nodes)
      const endpoint = value == null ? null : String(value)
      const ends = { fromLevelId: from || null, toLevelId: to || null, [key]: endpoint }
      return settled({
        ...ends,
        // The range an old file names one by one gives way to its ends.
        servedLevelIds: undefined,
        ...(key === 'fromLevelId' && {
          position: [node.position[0], support(node.position, endpoint), node.position[2]],
        }),
      } as Partial<ElevatorNode>)
    }
    case 'position': {
      const [x, y, z] = value as ElevatorNode['position']
      // Moved across the plan it stands on what is under it there; its own height is its Y row.
      return {
        position: y === node.position[1] ? [x, support([x, y, z]), z] : [x, y, z],
      }
    }
  }
  return patch as Partial<ElevatorNode>
}

function elevatorActions(node: ElevatorNode, context: Context): ParamAction<ElevatorNode>[] {
  const { sceneApi } = context
  const nodes = sceneApi.nodes() as Nodes
  const { served } = stopsOf(node, nodes)
  const id = node.id as AnyNodeId
  const running = useInteractive.getState().elevators[id]
  const here = running?.currentLevelId ?? defaultStop(node, nodes)
  const call = (level: LevelNode): ParamAction<ElevatorNode> => {
    const values = { level: levelText(level, context) }
    const stop = (running?.requestedStops ?? []).indexOf(level.id as AnyNodeId) + 1
    const access = accessOf(node, level.id)
    return {
      label:
        access === 'disabled'
          ? /* i18n */ {
              id: 'node.elevator.call.disabled',
              message: '{level} · disabled',
              values,
            }
          : stop
            ? /* i18n */ {
                id: 'node.elevator.call.stop',
                message: '{level} · stop {stop}',
                values: { ...values, stop },
              }
            : here === level.id
              ? /* i18n */ { id: 'node.elevator.call.here', message: '{level} · here', values }
              : access === 'service'
                ? /* i18n */ {
                    id: 'node.elevator.call.service',
                    message: 'Call to {level} · service',
                    values,
                  }
                : /* i18n */ { id: 'node.elevator.call', message: 'Call to {level}', values },
      enabledIf: (current) => accessOf(current, level.id) !== 'disabled',
      onClick: (current) => {
        if (accessOf(current, level.id) !== 'disabled')
          requestElevatorLevel(id, level.id as AnyNodeId)
      },
    }
  }
  return [
    ...served.map(call),
    ...Object.keys(ELEVATOR_SECTION_FIELDS).map(
      (section): ParamAction<ElevatorNode> => ({
        label: RESET_LABELS[section] ?? section,
        onClick: (current) => sceneApi.update(id, elevatorSectionReset(current, section)),
      }),
    ),
    ...turnActions<ElevatorNode>((current, turned) => sceneApi.update(id, turned(current))),
  ]
}

const RESET_LABELS: Record<string, MessageDescriptor> = {
  Cab: /* i18n */ { id: 'node.elevator.reset.cab', message: 'Reset cab' },
  Shaft: /* i18n */ { id: 'node.elevator.reset.shaft', message: 'Reset shaft' },
  Doors: /* i18n */ { id: 'node.elevator.reset.doors', message: 'Reset doors' },
  Motion: /* i18n */ { id: 'node.elevator.reset.motion', message: 'Reset motion' },
}

export const elevatorTarget: ParametricTarget<ElevatorNode> = {
  groups: elevatorGroups,
  value: elevatorValue,
  preview: (node, patch, { sceneApi }) =>
    elevatorInspectorPatch(node, patch, sceneApi.nodes() as Nodes),
  commit: (node, patch, { sceneApi, setView }) => {
    if ('cutaway' in patch) {
      useElevatorCutaway.setState({ nodeId: patch.cutaway ? (node.id as AnyNodeId) : null })
      setView?.({ cutaway: patch.cutaway })
      return
    }
    const nodes = sceneApi.nodes() as Nodes
    const data = elevatorInspectorPatch(node, patch, nodes)
    if (data)
      sceneApi.applyChanges!({
        update: [{ id: node.id as AnyNodeId, data }],
        delete: openingsTurnedOff(node.id, nodes, patch),
      })
  },
  actions: elevatorActions,
}
