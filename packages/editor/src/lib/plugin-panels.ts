import type { IconRef, LazyComponent } from '@pascal-app/core'
import type { ComponentType } from 'react'

export type EditorHostPanelWorkspace = string & {}

export type EditorHostPanel = {
  id: string
  label: string
  icon: IconRef
  component: LazyComponent
  kinds?: readonly string[]
  workspaces?: readonly EditorHostPanelWorkspace[]
  pluginId?: string
  /**
   * The v2 side menu's heading for this panel, e.g. "Project". A plugin's
   * panel (`pluginId`) is listed under Plugins unless it names its own.
   */
  section?: string
  description?: string
  creator?: {
    name: string
    url?: string
  }
  pluginUrl?: string
  defaultInstalled?: boolean
  /** Short label shown next to the plugin name in the manager, e.g. "Pro". */
  badge?: string
  /** Directory grouping, e.g. "Outdoor & site". Uncategorised plugins list under "Other". */
  category?: string
  /** One line for the directory card; `description` is the full text on its detail. */
  summary?: string
  /** What the plugin reaches beyond the editor — the host's policy, shown before install. */
  access?: readonly PluginAccess[]
}

/** One thing a plugin can reach once installed: a host service, an outside account, shared data. */
export type PluginAccess = {
  /** Picks the glyph: AI calls, media models, data pulls, an outside account, sharing. */
  kind: 'ai' | 'media' | 'data' | 'account' | 'sharing'
  label: string
  detail: string
  /** Calls spend the project's credits; the card sums these into one "Uses credits" chip. */
  usesCredits?: boolean
  /** Card chip for an access that spends no credits, e.g. "Mint account". Defaults to `label`. */
  chip?: string
}

/**
 * Host-owned facts about the open project that the plugin directory shows: its
 * name, the credits plugin calls spend, and the house rules under the
 * categories ("Installing is free", …).
 */
export type PluginDirectoryContext = {
  projectName?: string
  credits?: { remaining: number } | { unlimited: true } | null
  notes?: readonly string[]
  /** Directory-only modules such as shared dependencies. They do not add a sidebar tab. */
  entries?: readonly (Omit<EditorHostPanel, 'component'> & { pluginId: string })[]
  /** Optional host controls mounted only for the selected plugin. */
  Details?: ComponentType<{ pluginId: string }>
  /** Pure preflight. An install may add requirements. A removal may only remove its target. */
  planChange?: (
    id: string,
    install: boolean,
    current: readonly string[],
  ) => { next: string[] } | { error: string }
}

/**
 * A host-owned reason why a plugin cannot be installed right now (a plan the
 * account doesn't have, for instance). The manager swaps its Install button
 * for `actionLabel`; uninstalling is never locked.
 */
export type PluginInstallLock = {
  reason: string
  actionLabel: string
  onAction: () => void
}

function isDevMode(): boolean {
  try {
    const meta = import.meta as { env?: { DEV?: boolean } }
    if (typeof meta?.env?.DEV === 'boolean') return meta.env.DEV
  } catch {
    // import.meta unavailable in some CJS contexts — fall through.
  }
  if (typeof process !== 'undefined' && process.env?.NODE_ENV) {
    return process.env.NODE_ENV !== 'production'
  }
  return false
}

class EditorHostPanelRegistryImpl {
  private readonly panels = new Map<string, EditorHostPanel>()
  private readonly listeners = new Set<() => void>()
  private cached: EditorHostPanel[] = []

  subscribe = (onChange: () => void): (() => void) => {
    this.listeners.add(onChange)
    return () => {
      this.listeners.delete(onChange)
    }
  }

  getSnapshot = (): EditorHostPanel[] => this.cached

  panelForKind = (kind: string): string | undefined =>
    this.cached.find((panel) => panel.kinds?.includes(kind))?.id

  getDefaultInstalledPluginIds = (): string[] =>
    Array.from(
      new Set(
        this.cached
          .filter((panel) => panel.pluginId && panel.defaultInstalled)
          .map((panel) => panel.pluginId as string),
      ),
    )

  reset(): void {
    this.panels.clear()
    this.emit()
  }

  registerPanel(panel: EditorHostPanel): void {
    if (typeof panel.id !== 'string' || panel.id.length === 0) {
      throw new Error('[editor:host-panels] panel id must be a non-empty string')
    }
    if (this.panels.has(panel.id)) {
      if (isDevMode()) {
        console.warn(`[editor:host-panels] re-registering panel "${panel.id}" (HMR)`)
      } else {
        throw new Error(`[editor:host-panels] duplicate panel id: "${panel.id}" already registered`)
      }
    }
    this.panels.set(panel.id, panel)
    this.emit()
  }

  private emit(): void {
    this.cached = Array.from(this.panels.values())
    for (const listener of this.listeners) listener()
  }
}

export const editorHostPanelRegistry = new EditorHostPanelRegistryImpl()

class PluginInstallLocksImpl {
  private locks: Readonly<Record<string, PluginInstallLock>> = {}
  private readonly listeners = new Set<() => void>()

  subscribe = (onChange: () => void): (() => void) => {
    this.listeners.add(onChange)
    return () => {
      this.listeners.delete(onChange)
    }
  }

  getSnapshot = (): Readonly<Record<string, PluginInstallLock>> => this.locks

  set(locks: Record<string, PluginInstallLock>): void {
    this.locks = { ...locks }
    for (const listener of this.listeners) listener()
  }
}

export const pluginInstallLocks = new PluginInstallLocksImpl()

class PluginDirectoryContextImpl {
  private context: PluginDirectoryContext = {}
  private readonly listeners = new Set<() => void>()

  subscribe = (onChange: () => void): (() => void) => {
    this.listeners.add(onChange)
    return () => {
      this.listeners.delete(onChange)
    }
  }

  getSnapshot = (): PluginDirectoryContext => this.context

  set(context: PluginDirectoryContext): void {
    this.context = context
    for (const listener of this.listeners) listener()
  }
}

export const pluginDirectoryContext = new PluginDirectoryContextImpl()

/** Replaces what the plugin directory knows about the open project. */
export function setPluginDirectoryContext(context: PluginDirectoryContext): void {
  pluginDirectoryContext.set(context)
}

/** Replaces every install lock, keyed by `pluginId`. Pass `{}` to clear. */
export function setPluginInstallLocks(locks: Record<string, PluginInstallLock>): void {
  pluginInstallLocks.set(locks)
}

export function registerEditorHostPanel(panel: EditorHostPanel): void {
  editorHostPanelRegistry.registerPanel(panel)
}

/**
 * The distinct plugins the manager can act on — every registered panel that
 * declares a `pluginId`, deduplicated, because one plugin may contribute
 * several panels and the manager lists plugins, not panels.
 *
 * Registration is what makes a plugin *manageable*, not installation: an
 * uninstalled plugin still has to appear so it can be installed.
 */
export function managedPluginIds(panels: readonly Pick<EditorHostPanel, 'pluginId'>[]): string[] {
  return Array.from(
    new Set(panels.filter((panel) => panel.pluginId).map((panel) => panel.pluginId as string)),
  )
}

/**
 * Does the plugin *manager* tab belong in the rail?
 *
 * It is a management surface — it installs and uninstalls plugins into the
 * scene — so it earns a slot when there is something to manage, or when the
 * scene is writable and the "create a plugin" path is still worth offering to
 * whoever owns it.
 *
 * That leaves exactly one case out, and it is a real screen rather than a
 * hypothetical: the open lobby (`/play/<id>`) mounts the editor under a
 * read-only lease and registers NO host panels, so the manager was the only
 * tab in the rail. The rail therefore opened by default onto a "Plugins"
 * heading with nothing under it, covering roughly 40% of a visitor's window
 * over the world they had come to play in (owner report 2026-08-31). With no
 * tabs at all the v2 layout drops the whole left column, which is the lobby as
 * intended: the canvas, and nothing else.
 *
 * A read-only *editor* keeps the tab as long as plugins are registered — a
 * viewer can still read what a project uses; only the install button is
 * disabled. So this hides an empty panel, never a populated one.
 */
export function showsPluginManager({
  managedPluginCount,
  readOnly,
  workspaceMode,
}: {
  managedPluginCount: number
  readOnly: boolean
  workspaceMode: string
}): boolean {
  if (workspaceMode !== 'edit') return false
  return managedPluginCount > 0 || !readOnly
}

/** Recheck locks at click time, including requirements and a reinstall via Undo. */
export function directoryChange(id: string, install: boolean, current: readonly string[]) {
  const locks = pluginInstallLocks.getSnapshot()
  const plan = pluginDirectoryContext.getSnapshot().planChange?.(id, install, current)
  if (plan && 'error' in plan) return plan
  const next = plan?.next ?? (install ? [...current, id] : current.filter((item) => item !== id))
  // An install may never displace another plugin, even if the list grows.
  const invalid =
    next.includes(id) !== install ||
    new Set(next).size !== next.length ||
    current.some((item) => item !== id && !next.includes(item)) ||
    (!install && next.some((item) => !current.includes(item)))
  if (invalid)
    return { error: 'This change would affect other plugins. Check the requested change.' }
  for (const added of next) {
    if (!current.includes(added) && locks[added]) return { error: locks[added].reason }
  }
  return { next }
}

/** Undo must still be allowed to remove each new requirement or restore the original install. */
export function canUndoDirectoryChange({
  id,
  installed,
  before,
  after,
}: {
  id: string
  installed: boolean
  before: string[]
  after: string[]
}) {
  let current = after
  const changes = installed
    ? [id, ...after.filter((item) => item !== id && !before.includes(item))]
    : [id]
  // The host can return dependencies in any order. Retry refused removals
  // after their dependents, without mutating the scene during the check.
  while (changes.length) {
    const index = changes.findIndex((item) => {
      const plan = directoryChange(item, !installed, current)
      if ('error' in plan) return false
      current = plan.next
      return true
    })
    if (index < 0) return false
    changes.splice(index, 1)
  }
  return current.length === before.length && before.every((item) => current.includes(item))
}
