import { createContext, useContext, useEffect, useLayoutEffect, useSyncExternalStore } from 'react'
import { useSidebarStore } from '../components/ui/primitives/sidebar'
import type { SidebarTab } from '../components/ui/sidebar/tab-bar'
import useEditor from '../store/use-editor'

/** The narrowest a reopened sidebar panel may be (the layout's resize floor). */
export const SIDEBAR_MIN_WIDTH = 300

// The desktop layout's rail tabs, published while it is mounted. Hosts pick
// their own tabs, so a shortcut names the panels it would like, in order, and
// gets the first one the host has.
let sidebarTabIds: readonly string[] = []

export function setSidebarTabIds(ids: readonly string[]): void {
  sidebarTabIds = ids
}

// The panel the desktop layout shows as its own column (the host's chat),
// published while it is mounted. Picking it brings it back in place of an
// open tool panel; it never opens the tool panel itself.
let columnPanelId: string | null = null

export function setColumnPanelId(id: string | null): void {
  columnPanelId = id
}

/**
 * Pick panel `id` and expand a collapsed sidebar onto it, at a usable width.
 * The pick goes first: expanding first would reopen the panel left open for a
 * moment, and a host may arm that panel's tool as it opens (Paint).
 */
export function showSidebarPanel(id: string): void {
  useEditor.getState().setActiveSidebarPanel(id)
  const sidebar = useSidebarStore.getState()
  if (id === columnPanelId || !sidebar.isCollapsed) return
  sidebar.setIsCollapsed(false)
  if (sidebar.width < SIDEBAR_MIN_WIDTH) sidebar.setWidth(SIDEBAR_MIN_WIDTH)
}

/**
 * Show the first of `preferred` the host provides (`showSidebarPanel`).
 * Returns the panel shown, or null when the host has none of them (e.g. on
 * mobile).
 */
export function openSidebarPanel(preferred: readonly string[]): string | null {
  const id = preferred.find(
    (candidate) => sidebarTabIds.includes(candidate) || candidate === columnPanelId,
  )
  if (!id) return null
  showSidebarPanel(id)
  return id
}

/**
 * The rail tab on screen: the panel picked in this workspace when the rail has
 * it, else the first tab with a panel. `activeSidebarPanel` follows what shows,
 * so every reader agrees with the screen, while the pick (`sidebarPanels`)
 * stays: a plugin's panel joins the rail only once the scene's plugins load,
 * so a panel restored on reload is missing for a moment and comes back then.
 */
export function useShownSidebarPanel(tabs: readonly SidebarTab[]): string {
  const activePanel = useEditor((s) => s.activeSidebarPanel)
  const pickedPanel = useEditor((s) => s.sidebarPanels[s.workspaceMode] ?? s.activeSidebarPanel)
  const shownPanel = tabs.some((tab) => tab.id === pickedPanel)
    ? pickedPanel
    : ((tabs.find((tab) => !tab.noPanel) ?? tabs[0])?.id ?? pickedPanel)

  useEffect(() => {
    if (shownPanel !== activePanel) useEditor.setState({ activeSidebarPanel: shownPanel })
  }, [shownPanel, activePanel])

  return shownPanel
}

/** Collapse the sidebar's panel column, as its close button does. */
export function closeSidebarPanel(): void {
  useSidebarStore.getState().setIsCollapsed(true)
}

/**
 * The panel a component is drawn in, given by the column that draws it. A panel that draws its
 * own header owns that column's title row, not any other column's.
 */
export const SidebarPanelSlot = createContext<string | null>(null)

// The panels drawing their own header (title, counts, close), by id, while mounted: the column
// showing one leaves its title row out.
const panelHeaderOwners = new Map<string, number>()
const panelHeaderListeners = new Set<() => void>()

function subscribePanelHeader(listener: () => void): () => void {
  panelHeaderListeners.add(listener)
  return () => {
    panelHeaderListeners.delete(listener)
  }
}

function changeHeaderOwner(panelId: string, by: 1 | -1): void {
  const count = (panelHeaderOwners.get(panelId) ?? 0) + by
  if (count > 0) panelHeaderOwners.set(panelId, count)
  else panelHeaderOwners.delete(panelId)
  for (const listener of panelHeaderListeners) listener()
}

/**
 * Called by a panel that draws its own header: the column's title row gives
 * way while the panel is mounted. The panel then owns closing too
 * (`closeSidebarPanel`).
 */
export function useOwnSidebarPanelHeader(options?: { minWidth?: number }): void {
  const panelId = useContext(SidebarPanelSlot)
  const minWidth = options?.minWidth
  // A panel laid out for a wider column opens the tool column (the one that gives a slot) at that
  // width; the person can still narrow it.
  useEffect(() => {
    if (!(panelId && minWidth)) return
    const sidebar = useSidebarStore.getState()
    if (sidebar.width < minWidth) sidebar.setWidth(minWidth)
  }, [minWidth, panelId])
  // Before paint: the column never shows its title row for a frame over the panel's own.
  useLayoutEffect(() => {
    if (!panelId) return
    changeHeaderOwner(panelId, 1)
    return () => changeHeaderOwner(panelId, -1)
  }, [panelId])
}

/** Whether panel `panelId`, drawn in a column, draws its own header. */
export function useSidebarPanelOwnsHeader(panelId: string): boolean {
  return useSyncExternalStore(
    subscribePanelHeader,
    () => panelHeaderOwners.has(panelId),
    () => false,
  )
}
