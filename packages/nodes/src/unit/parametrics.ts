import {
  type AnyNodeId,
  buildUnitReport,
  defaultI18n,
  formatAreaLabel,
  type LevelNode,
  type ParametricDescriptor,
  type ParametricTarget,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamListItem,
  type ParamText,
  type ParamValues,
  UNIT_KINDS,
  type UnitKind,
  type UnitNode,
  unitWarnings,
} from '@pascal-app/core'
import { displayRoomName, localizedLevelName } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { levelText, namedText, noticesField } from '../shared/inspector-copy'

type Context = ParametricTargetContext

const KIND_LABELS: Record<UnitKind, ParamText> = {
  apartment: /* i18n */ { id: 'node.unit.kind.apartment', message: 'Apartment' },
  'hotel-room': /* i18n */ { id: 'node.unit.kind.hotelRoom', message: 'Hotel room' },
  commercial: /* i18n */ { id: 'node.unit.kind.commercial', message: 'Commercial' },
  common: /* i18n */ { id: 'node.unit.kind.common', message: 'Common' },
}

const WARNINGS: Record<ReturnType<typeof unitWarnings>[number]['code'], ParamText> = {
  'non-adjacent-levels': /* i18n */ {
    id: 'node.unit.panel.nonAdjacentLevels',
    message: 'Members sit on levels that are not adjacent.',
  },
  empty: /* i18n */ {
    id: 'node.unit.panel.noZonesAssigned',
    message: 'No zones assigned yet.',
  },
}

const MEMBERS = /* i18n */ { id: 'node.unit.unitPanel.members', message: 'Members' }

/** The unit's report on the scene as it is, made once for all the rows that read it. */
let made: { unit: UnitNode; nodes: object; report: ReturnType<typeof buildUnitReport> } | undefined
function reportOf(unit: UnitNode, { sceneApi }: Context) {
  const nodes = sceneApi.nodes()
  if (made?.unit !== unit || made.nodes !== nodes)
    made = { unit, nodes, report: buildUnitReport(unit, nodes) }
  return made.report
}

const levelOf = (id: string | null, { sceneApi }: Context) => {
  const level = id ? sceneApi.get(id as AnyNodeId) : undefined
  return level?.type === 'level' ? (level as LevelNode) : undefined
}

function memberItems(unit: UnitNode, context: Context): ParamListItem[] {
  const { sceneApi, display } = context
  const i18n = display?.i18n ?? defaultI18n
  return reportOf(unit, context).members.map((member) => {
    const zone = sceneApi.get(member.zoneId as AnyNodeId)
    const level = levelOf(member.levelId, context)
    const area = formatAreaLabel(member.areaM2, display?.unit ?? 'metric', 1)
    return {
      key: member.zoneId,
      // An unnamed member reads as what it is: a room, or another zone.
      label: member.name
        ? namedText(displayRoomName(member.name, i18n))
        : zone?.type === 'zone' && zone.spaceRole === 'room'
          ? /* i18n */ { id: 'node.unit.panel.memberRoom', message: 'Room' }
          : /* i18n */ { id: 'node.unit.panel.memberZone', message: 'Zone' },
      detail: level
        ? /* i18n */ {
            id: 'node.unit.panel.memberDetail',
            message: '{level} · {area}',
            values: { level: levelText(level, context), area },
          }
        : area,
      onRemove: () => {
        const live = sceneApi.get<UnitNode>(unit.id)
        if (live)
          sceneApi.update(unit.id, { members: live.members.filter((id) => id !== member.zoneId) })
      },
    }
  })
}

const readout = (key: string, label: ParamText): ParamField<ParamValues> => ({
  key,
  label,
  kind: 'text',
  readOnly: true,
})

const unitGroups = (unit: UnitNode, context: Context): ParamGroup<ParamValues>[] => [
  {
    label: 'Unit',
    fields: [
      {
        key: 'name',
        kind: 'text',
        label: /* i18n */ { id: 'node.unit.unitPanel.name', message: 'Name' },
      },
      {
        key: 'kind',
        kind: 'enum',
        label: /* i18n */ { id: 'node.unit.unitPanel.kind', message: 'Kind' },
        options: UNIT_KINDS,
        optionLabels: KIND_LABELS,
      },
      {
        key: 'color',
        kind: 'color',
        label: /* i18n */ { id: 'node.unit.unitPanel.color', message: 'Color' },
      },
    ],
  },
  {
    label: 'Members',
    fields: [
      {
        key: 'members',
        kind: 'list',
        items: memberItems(unit, context),
        empty: /* i18n */ {
          id: 'node.unit.unitPanel.noRoomsYetPickThisUnit',
          message:
            "No rooms yet. Pick this unit from a room's panel, or draw zones while it is focused.",
        },
      },
      ...noticesField(
        'warnings',
        unitWarnings(unit, context.sceneApi.nodes()).map(({ code }) => ({
          key: code,
          label: WARNINGS[code],
        })),
      ),
    ],
  },
  {
    label: 'Report',
    fields: [
      readout('memberCount', MEMBERS),
      readout('levels', /* i18n */ { id: 'node.unit.unitPanel.levels', message: 'Levels' }),
      readout(
        'grossArea',
        /* i18n */ { id: 'node.unit.unitPanel.grossArea', message: 'Gross area' },
      ),
    ],
  },
]

/** The levels the members are on, lowest first. */
function levelSpan(unit: UnitNode, context: Context): string {
  const { display } = context
  const ordinals = new Map<string, number>()
  for (const { levelId, levelOrdinal } of reportOf(unit, context).members)
    if (levelId && levelOrdinal !== null) ordinals.set(levelId, levelOrdinal)
  const names = [...ordinals]
    .sort(([, a], [, b]) => a - b)
    .flatMap(([id]) => {
      const level = levelOf(id, context)
      return level
        ? localizedLevelName(level, display?.i18n ?? defaultI18n, display?.locale ?? 'en')
        : []
    })
  return names.join(', ') || '—'
}

const unitTarget: ParametricTarget<UnitNode> = {
  groups: unitGroups,
  value: (unit, key, context) => {
    switch (key) {
      case 'memberCount':
        return String(reportOf(unit, context).memberCount)
      case 'levels':
        return levelSpan(unit, context)
      case 'grossArea':
        return formatAreaLabel(
          reportOf(unit, context).grossAreaM2,
          context.display?.unit ?? 'metric',
          2,
        )
      default:
        return unit[key as keyof UnitNode]
    }
  },
  preview: (_, patch) => patch as Partial<UnitNode>,
  commit: (unit, patch, { sceneApi }) =>
    sceneApi.update(
      unit.id,
      (typeof patch.name === 'string' ? { name: patch.name.trim() } : patch) as Partial<UnitNode>,
    ),
  actions: ({ id }, { display }) =>
    display?.focusedId === id
      ? []
      : [
          {
            label: /* i18n */ { id: 'node.unit.unitPanel.focus', message: 'Focus' },
            onClick: () => useViewer.getState().setFocusedUnit(id),
          },
        ],
}

export const unitParametrics: ParametricDescriptor<UnitNode> = {
  groups: [],
  extractionGroups: ['Unit', 'Members', 'Report'].map((label) => ({ label, fields: [] })),
  titledByNode: true,
  target: unitTarget,
}
