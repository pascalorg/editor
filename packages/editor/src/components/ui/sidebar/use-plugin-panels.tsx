'use client'

import { Icon } from '@iconify/react'
import { type IconRef, useScene, usePascalI18n } from '@pascal-app/core'
import { Plus } from 'lucide-react'
import {
  type ComponentType,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useSyncExternalStore,
} from 'react'
import useEditor from '../../../store/use-editor'
import { isViewVisible } from '../../../store/view-layout'
import { PluginsView } from '../../editor/views/plugins-view'
import { PLUGINS_VIEW_ID } from '../../editor/views/use-editor-views'
import {
  editorHostPanelRegistry,
  type EditorHostPanel,
  managedPluginIds,
  pluginDirectoryContext,
  showsPluginManager,
} from '../../../lib/plugin-panels'
import { IconRefImage } from '../icon-ref'
import { ErrorBoundary } from '../primitives/error-boundary'
import type { ExtraPanel } from './icon-rail'

// The rail's "+" puts the plugin directory on the stage, as a view in the
// focused pane, and stays lit while it is there instead of leaving an
// unrelated panel open beside it. `component` serves the v1 sidebar.
export const PLUGINS_MANAGER_PANEL_ID = 'plugins'

const pluginsManagerPanel: Omit<ExtraPanel, 'label'> = {
  id: PLUGINS_MANAGER_PANEL_ID,
  icon: <img alt="" className="size-8 object-contain" src="/icons/plugins.webp" />,
  component: PluginsView,
  noPanel: true,
  onSelect: () => useEditor.getState().showView(PLUGINS_VIEW_ID),
  onDeselect: () => useEditor.getState().closeView(PLUGINS_VIEW_ID),
}

/** Resolve a plugin's {@link IconRef} into a rail-sized React node. Mirrors the
 * inspector's `renderIcon`, sized for the 24px icon-rail button. */
function renderIconRef(ref: IconRef): ReactNode {
  if (ref.kind === 'url') {
    return <IconRefImage className="h-5 w-5" src={ref.src} />
  }
  if (ref.kind === 'iconify') {
    return <Icon height={20} icon={ref.name} width={20} />
  }
  if (ref.kind === 'svg') {
    return (
      <svg height={20} viewBox={ref.viewBox} width={20}>
        <path d={ref.path} fill="currentColor" />
      </svg>
    )
  }
  const LazyIcon = lazy(ref.module)
  return (
    <Suspense fallback={null}>
      <LazyIcon />
    </Suspense>
  )
}

function PluginPanelCrashed({ label }: { label: string }) {
  const i18n = usePascalI18n()
  return (
    <div className="flex flex-col gap-2 p-4 text-sm">
      <p className="font-medium text-sidebar-foreground">{i18n._({ id: 'editor.sidebar.usePluginPanels.labelPluginCrashed', message: '"{label}" plugin crashed', values: { label } })}</p>
      <p className="text-sidebar-foreground/50 text-xs">
        {i18n._({ id: 'editor.sidebar.usePluginPanels.thisPanelHitAnErrorAnd', message: 'This panel hit an error and was unloaded for this session. The rest of the editor is unaffected — reload to try again.' })}
      </p>
    </div>
  )
}

// `React.lazy` must be called once per loader so the resolved component keeps a
// stable identity across renders (otherwise switching panels remounts the tree
// every time the sidebar re-renders). Cache the wrapped component by its loader.
const wrappedPanelCache = new WeakMap<EditorHostPanel['component'], ComponentType>()

function resolvePanelComponent(panel: EditorHostPanel): ComponentType {
  const cached = wrappedPanelCache.get(panel.component)
  if (cached) return cached
  const Lazy = lazy(panel.component)
  const Wrapped: ComponentType = () => {
  const i18n = usePascalI18n()
  return ((
    <ErrorBoundary fallback={<PluginPanelCrashed label={panel.label} />}>
      <Suspense fallback={<div className="p-4 text-sidebar-foreground/50 text-sm">{i18n._({ id: 'editor.sidebar.usePluginPanels.loading', message: 'Loading…' })}</div>}>
        <Lazy />
      </Suspense>
    </ErrorBoundary>
  ))
}
  Wrapped.displayName = `PluginPanel(${panel.id})`
  wrappedPanelCache.set(panel.component, Wrapped)
  return Wrapped
}

/**
 * Merge host-registered panels (from the observable {@link editorHostPanelRegistry})
 * with the host's `extraPanels`, returning the combined list the icon rail and
 * panel-content area render. Host panels keep their leading order and win on id
 * collisions. Subscribes to the registry so a panel that registers after the
 * first render makes the rail re-render.
 *
 * Panels are filtered by the current workspace: a panel surfaces only in the
 * workspaces it declares (`EditorHostPanel.workspaces`, default `['edit']`), so an
 * authoring panel like Nature doesn't ride into the studio rail.
 */
export function useHostPanels(hostPanels?: ExtraPanel[]): ExtraPanel[] {
  const i18n = usePascalI18n()
  const registered = useSyncExternalStore(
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
  const pluginsViewShown = useEditor((s) => isViewVisible(s, PLUGINS_VIEW_ID))
  const hostIds = new Set(hostPanels?.map((p) => p.id))
  const pluginsSection = i18n._({ id: 'editor.sidebar.sideMenu.plugins', message: 'Plugins' })

  useEffect(() => {
    const scene = useScene.getState()
    if (scene.hasExplicitPluginInstallState) return
    const defaults = editorHostPanelRegistry.getDefaultInstalledPluginIds()
    if (defaults.every((pluginId) => scene.installedPlugins.includes(pluginId))) return
    scene.setInstalledPlugins([...scene.installedPlugins, ...defaults], { explicit: false })
  }, [registered])

  const fromRegistry = registered
    .filter(
      (p) =>
        !hostIds.has(p.id) &&
        (p.workspaces ?? ['edit']).includes(workspaceMode) &&
        (!p.pluginId || installedPlugins.includes(p.pluginId)),
    )
    .map(
      (p): ExtraPanel => ({
        id: p.id,
        label: p.label,
        icon: renderIconRef(p.icon),
        component: resolvePanelComponent(p),
        pluginId: p.pluginId,
        section: p.section ?? (p.pluginId ? pluginsSection : undefined),
      }),
    )
  // The manager tab is the one panel the editor contributes itself, so it is
  // also the one that can be alone in the rail — see `showsPluginManager`.
  const manager =
    !hostIds.has(pluginsManagerPanel.id) &&
    showsPluginManager({
      managedPluginCount: managedPluginIds([...registered, ...(directory.entries ?? [])]).length,
      readOnly,
      workspaceMode,
    })
      ? [
          {
            ...pluginsManagerPanel,
            label: i18n._({ id: 'editor.sidebar.usePluginPanels.plugins', message: 'Plugins' }),
            stageActive: pluginsViewShown,
            section: pluginsSection,
          },
        ]
      : []
  return [...(hostPanels ?? []), ...fromRegistry, ...manager]
}
