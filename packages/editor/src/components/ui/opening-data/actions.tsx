'use client'

import {
  type AnyNode,
  type AnyNodeId,
  getRegistryVersion,
  type PascalI18n,
  usePascalI18n,
  useRegistryVersion,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { PanelsTopLeft, Table2 } from 'lucide-react'
import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import { DATA_VIEW, openEditorView } from '../../../lib/editor-views'
import { selectionEnabled } from '../../../lib/interaction/scope'
import { levelEligibleIds, wallWindowIds } from '../../../lib/opening-review/query'
import { hasSill, isHost, isOpening, offersOpeningData } from '../../../lib/opening-review/roles'
import { useCommandRegistry } from '../../../store/use-command-registry'
import useEditor from '../../../store/use-editor'
import useInteractionScope from '../../../store/use-interaction-scope'
import useSessionGroups from '../../../store/use-session-groups'
import { ActionMenuButton } from '../../editor/action-menu-button'
import { useCommandPalette } from '../command-palette'

export { DATA_VIEW }

function editingLevel(editor: ReturnType<typeof useEditor.getState>) {
  return (
    editor.workspaceMode === 'edit' &&
    editor.phase === 'building' &&
    !editor.isCaptureMode &&
    !editor.isFirstPersonMode &&
    !editor.isPreviewMode &&
    (editor.mode === 'select' || editor.mode === 'edit')
  )
}

function canSelect() {
  return (
    editingLevel(useEditor.getState()) &&
    !useViewer.getState().focusedUnitId &&
    selectionEnabled(useInteractionScope.getState().scope)
  )
}

interface SceneNodes {
  readonly [id: string]: AnyNode
}

export function useOpeningScope() {
  const nodes: SceneNodes = useScene((s) => s.nodes)
  const levelId = useViewer((s) => s.selection.levelId)
  const groups = useSessionGroups((s) => s.groups)
  const editing = useEditor(editingLevel)
  const idle = useInteractionScope((s) => selectionEnabled(s.scope))
  const focused = useViewer((s) => s.focusedUnitId)
  const active = editing && idle && !focused && !!levelId
  const installed = useScene((s) => s.installedPlugins)
  const version = useRegistryVersion()
  const eligible = useMemo(
    () => levelEligibleIds(nodes, levelId, editing ? 'building' : 'site', groups, installed),
    [nodes, levelId, editing, groups, installed, version],
  )
  return {
    nodes,
    levelId,
    active,
    eligible,
    current: () =>
      active &&
      canSelect() &&
      useScene.getState().nodes === nodes &&
      useScene.getState().installedPlugins === installed &&
      version === getRegistryVersion() &&
      useViewer.getState().selection.levelId === levelId &&
      useSessionGroups.getState().groups === groups,
  }
}

export function selectObjects(selectedIds: AnyNodeId[]) {
  if (!selectedIds.length || !canSelect()) return
  useEditor.getState().clearRoom()
  useViewer.getState().setSelection({ selectedIds, zoneId: null })
}

function wallLabel(i18n: PascalI18n, count: number) {
  return i18n._({
    id: 'editor.openings.wallWindows',
    message: 'Select windows on this wall ({count})',
    values: { count },
  })
}

export const useDataSearchRequest = create<{ focus: boolean }>(() => ({ focus: false }))

function canShowData() {
  return canSelect() && offersOpeningData(useScene.getState().installedPlugins)
}

function showData() {
  openEditorView(DATA_VIEW, { beside: true })
}

function dataLabel(i18n: PascalI18n) {
  return i18n._({ id: 'editor.openings.find', message: 'Find objects in Data' })
}

function wallSelection() {
  const {
    selection: { selectedIds, levelId },
  } = useViewer.getState()
  if (!canSelect() || selectedIds.length !== 1 || !selectedIds[0]) return null
  const { nodes, installedPlugins } = useScene.getState()
  const eligible = levelEligibleIds(
    nodes,
    levelId,
    'building',
    useSessionGroups.getState().groups,
    installedPlugins,
  )
  return wallWindowIds(nodes, eligible, selectedIds[0])
}

export function OpeningCommands() {
  const i18n = usePascalI18n()
  const register = useCommandRegistry((s) => s.register)
  const open = useCommandPalette((s) => s.open)
  const selection = useViewer((s) => s.selection)
  const nodes = useScene((s) => (open ? s.nodes : null))
  const groups = useSessionGroups((s) => s.groups)
  const version = useRegistryVersion()
  const installed = useScene((s) => s.installedPlugins)
  useEffect(() => {
    if (!open || !offersOpeningData(installed)) return
    const ids = wallSelection()
    return register([
      {
        id: 'editor.openings.find',
        label: dataLabel(i18n),
        group: 'Scene',
        icon: <Table2 size={16} />,
        keywords: ['search', 'schedule', 'mark', 'door', 'window', 'data'],
        when: canShowData,
        execute: () => {
          if (canShowData()) {
            useCommandPalette.getState().setOpen(false)
            useDataSearchRequest.setState({ focus: true })
            showData()
          }
        },
      },
      ...(ids?.length
        ? [
            {
              id: 'editor.openings.wall',
              label: wallLabel(i18n, ids.length),
              group: 'Scene',
              icon: <PanelsTopLeft size={16} />,
              keywords: ['wall', 'windows', 'select'],
              execute: () => {
                if (
                  getRegistryVersion() !== version ||
                  useScene.getState().installedPlugins !== installed ||
                  useViewer.getState().selection !== selection ||
                  useScene.getState().nodes !== nodes ||
                  useSessionGroups.getState().groups !== groups
                )
                  return
                selectObjects(ids)
                useCommandPalette.getState().setOpen(false)
              },
            },
          ]
        : []),
    ])
  }, [open, register, i18n, selection, nodes, groups, version, installed])
  return null
}

export function OpeningActions() {
  const version = useRegistryVersion()
  const installed = useScene((s) => s.installedPlugins)
  const available = useMemo(() => offersOpeningData(installed), [installed, version])
  const selected = useViewer((s) => s.selection.selectedIds)
  const active = useEditor(editingLevel)
  const idle = useInteractionScope((s) => selectionEnabled(s.scope))
  const focused = useViewer((s) => s.focusedUnitId)
  const action = useScene((s) => {
    const source =
      selected.length === 1 && selected[0] ? s.nodes[selected[0] as AnyNodeId] : undefined
    if (isHost(source) || hasSill(source)) return 'siblings'
    return selected.length && selected.every((id) => isOpening(s.nodes[id as AnyNodeId]))
      ? 'data'
      : null
  })
  if (!available || !active || !idle || focused) return null
  if (action === 'siblings') return <WallActions source={selected[0]!} />
  if (action === 'data') return <DataAction />
  return null
}

function DataAction() {
  const i18n = usePascalI18n()
  return (
    <ActionMenuButton
      label={dataLabel(i18n)}
      onClick={(e) => {
        e.stopPropagation()
        if (canShowData()) showData()
      }}
    >
      <Table2 size={16} />
    </ActionMenuButton>
  )
}

function WallActions({ source }: { source: string }) {
  const i18n = usePascalI18n()
  const { nodes, eligible, active, current } = useOpeningScope()
  const ids = useMemo(() => wallWindowIds(nodes, eligible, source), [nodes, eligible, source])
  if (!active) return null
  return (
    <>
      <ActionMenuButton
        label={wallLabel(i18n, ids?.length ?? 0)}
        disabled={!ids?.length}
        disabledReason={
          ids === null
            ? i18n._({ id: 'editor.openings.noHost', message: 'Choose a window on a single wall.' })
            : i18n._({
                id: 'editor.openings.noWindows',
                message: 'No selectable windows on this wall.',
              })
        }
        onClick={(event) => {
          event.stopPropagation()
          const selected = useViewer.getState().selection.selectedIds
          if (ids && current() && selected.length === 1 && selected[0] === source)
            selectObjects(ids)
        }}
      >
        <PanelsTopLeft size={16} />
      </ActionMenuButton>
      <DataAction />
    </>
  )
}
