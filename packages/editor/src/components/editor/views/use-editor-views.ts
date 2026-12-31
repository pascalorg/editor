'use client'

import { usePascalI18n, useRegistryVersion, useScene } from '@pascal-app/core'
import { useSyncExternalStore } from 'react'
import { create } from 'zustand'
import {
  availableViews,
  type EditorViewDescriptor,
  editorHostViewRegistry,
} from '../../../lib/editor-views'
import { offersOpeningData } from '../../../lib/opening-review/roles'
import {
  editorHostPanelRegistry,
  managedPluginIds,
  pluginDirectoryContext,
  showsPluginManager,
} from '../../../lib/plugin-panels'
import useEditor from '../../../store/use-editor'
import { activeViewLayout, type ViewLayout } from '../../../store/view-layout'

import { DATA_VIEW } from '../../ui/opening-data/actions'

const dataComponent = () => import('../../ui/opening-data')

export const PLUGINS_VIEW_ID = 'plugins'

const pluginsView: EditorViewDescriptor = {
  id: PLUGINS_VIEW_ID,
  label: 'Plugins',
  icon: { kind: 'url', src: '/icons/plugins.webp' },
  component: () => import('./plugins-view').then((module) => ({ default: module.PluginsView })),
  workspaces: ['edit'],
}

/** Every view this project can show in the current workspace, the plugin directory included when it has a place. */
export function useEditorViews(): EditorViewDescriptor[] {
  const registered = useSyncExternalStore(
    editorHostViewRegistry.subscribe,
    editorHostViewRegistry.getSnapshot,
    editorHostViewRegistry.getSnapshot,
  )
  const panels = useSyncExternalStore(
    editorHostPanelRegistry.subscribe,
    editorHostPanelRegistry.getSnapshot,
    editorHostPanelRegistry.getSnapshot,
  )
  const directory = useSyncExternalStore(
    pluginDirectoryContext.subscribe,
    pluginDirectoryContext.getSnapshot,
    pluginDirectoryContext.getSnapshot,
  )
  const workspaceMode = useEditor((s) => s.workspaceMode)
  const installedPlugins = useScene((s) => s.installedPlugins)
  const readOnly = useScene((s) => s.readOnly)
  const withManager = showsPluginManager({
    managedPluginCount: managedPluginIds([...panels, ...(directory.entries ?? [])]).length,
    readOnly,
    workspaceMode,
  })
  const i18n = usePascalI18n()
  useRegistryVersion()
  const dataView: EditorViewDescriptor = {
    id: DATA_VIEW,
    label: i18n._({ id: 'editor.openings.data', message: 'Data' }),
    icon: {
      kind: 'svg',
      viewBox: '0 0 24 24',
      path: 'M2 3h20v18H2V3Zm2 2v3h16V5H4Zm0 5v3h4v-3H4Zm6 0v3h10v-3H10Zm-6 5v4h4v-4H4Zm6 0v4h10v-4H10Z',
    },
    component: dataComponent,
  }
  return availableViews({
    registered: [
      ...(offersOpeningData(installedPlugins) ? [dataView] : []),
      ...registered,
      ...(withManager ? [pluginsView] : []),
    ],
    workspaceMode,
    installedPlugins,
  })
}

/**
 * How long after a project loads its plugins have to register their views. A plugin registers
 * its views as it loads, some only once the project says it is installed, so a view missing in
 * that window is most likely still on its way.
 */
export const VIEW_SETTLE_MS = 600

/** The hydration whose plugins have had `VIEW_SETTLE_MS` to register their views. */
export const useViewSettle = create<{ settled: object | null }>(() => ({ settled: null }))

let settleTimer: ReturnType<typeof setTimeout> | undefined
useScene.subscribe((state, previous) => {
  if (state.hydrationId === previous.hydrationId) return
  clearTimeout(settleTimer)
  const hydration = state.hydrationId
  if (hydration)
    settleTimer = setTimeout(() => useViewSettle.setState({ settled: hydration }), VIEW_SETTLE_MS)
})

/**
 * Whether the views a layout names can be judged: the project has loaded and its plugins have had
 * `VIEW_SETTLE_MS` to register theirs. Until then a view the layout names but no plugin offers yet
 * is loading, not unavailable.
 */
export function useViewsSettled(): boolean {
  const hydration = useScene((s) => s.hydrationId)
  const settled = useViewSettle((s) => s.settled)
  return hydration !== null && settled === hydration
}

export function useActiveViewLayout(): ViewLayout {
  return useEditor(activeViewLayout)
}
