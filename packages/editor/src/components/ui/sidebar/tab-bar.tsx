'use client'

import { usePascalI18n } from '@pascal-app/core'
import { ChevronDown, PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import { type ReactNode, useId, useState } from 'react'
import { triggerSFX } from './../../../lib/sfx-bus'
import { cn } from './../../../lib/utils'

export type SidebarTab = {
  id: string
  label: string
  mobileDefaultSnap?: number
  mobileIcon?: ReactNode
  /** Desktop icon shown in the side menu (v2 layout). */
  icon?: ReactNode
  /**
   * Menu entry that drives the stage instead of opening a tool panel:
   * activating it closes the panel (preserving its open state) and keeps the
   * entry highlighted regardless.
   */
  noPanel?: boolean
  /** Runs when the entry is picked — with `noPanel`, to put its surface on the stage. */
  onSelect?: () => void
  /**
   * For a `noPanel` entry whose surface can leave the stage on its own (a view
   * closed from the view bar): false once it has, and the menu goes back to
   * the panel that was open before it.
   */
  stageActive?: boolean
  /** Runs when the menu moves from this entry to another: a stage entry takes its surface down. */
  onDeselect?: () => void
  /** Heading the v2 side menu groups this entry under, e.g. "Tools". */
  section?: string
  /**
   * The v2 entry that stands for this one, e.g. Plugins for each plugin: this
   * entry is left out of the side menu and the phone's tab bar, and that one is
   * lit while its panel is open.
   */
  menuParent?: string
  /**
   * For an entry others name as their `menuParent`: what the nested entry that
   * opens this one's own panel is called, e.g. "Browse plugins".
   */
  menuOwnLabel?: string
  /** Small controls at the right edge of the entry's row in the v2 side menu, e.g. New chat. */
  menuActions?: ReactNode
  /**
   * The host's own list under the entry, hung off the same guide line as nested
   * entries, e.g. the project's chats. The row gets a chevron that shows or hides it.
   */
  menuNested?: ReactNode
}

interface TabBarProps {
  tabs: SidebarTab[]
  activeTab: string
  onTabChange: (id: string) => void
}

export function TabBar({ tabs, activeTab, onTabChange }: TabBarProps) {
  return (
    <div className="flex h-10 shrink-0 items-center gap-0.5 border-border/50 border-b px-2">
      {tabs.map((tab) => {
        const isActive = activeTab === tab.id
        return (
          <button
            className={cn(
              'relative h-7 rounded-[7px] px-3 font-medium text-[13px] transition-colors',
              isActive
                ? 'bg-sidebar-accent text-foreground'
                : 'text-muted-foreground hover:bg-sidebar-accent/50 hover:text-foreground',
            )}
            key={tab.id}
            onClick={() => {
              triggerSFX('sfx:menu-click')
              onTabChange(tab.id)
            }}
            onMouseEnter={() => triggerSFX('sfx:menu-hover')}
            type="button"
          >
            {tab.label}
          </button>
        )
      })}
    </div>
  )
}

interface SideMenuProps {
  tabs: SidebarTab[]
  /** Highlighted entry. While its panel is closed it stays lit only as a stage entry. */
  activeTab: string
  /** True when no tool panel is open. */
  collapsed: boolean
  /** Picking an entry: open its panel, or close the panel already open (see layout). */
  onTabClick: (id: string) => void
  /** Listed after the entries, e.g. the host's recent chats. */
  footer?: ReactNode
  menuHidden: boolean
  onToggle: () => void
}

/**
 * The v2 layout's side menu: every tool by name, grouped under its section's
 * heading in the order the sections first appear. Entries without a section
 * lead, untitled.
 */
export function SideMenu({
  tabs,
  activeTab,
  collapsed,
  onTabClick,
  footer,
  menuHidden,
  onToggle,
}: SideMenuProps) {
  const i18n = usePascalI18n()
  const contentId = useId()
  const toggleLabel = menuHidden
    ? i18n._({ id: 'editor.sidebar.sideMenu.showLabel', message: 'Show menu' })
    : i18n._({ id: 'editor.sidebar.sideMenu.hide', message: 'Hide menu' })
  const groups: { section?: string; tabs: SidebarTab[] }[] = []
  for (const tab of tabs) {
    if (tab.menuParent) continue
    const group = groups.find((g) => g.section === tab.section)
    if (group) group.tabs.push(tab)
    else groups.push({ section: tab.section, tabs: [tab] })
  }
  groups.sort((a, b) => Number(a.section !== undefined) - Number(b.section !== undefined))

  return (
    <nav
      className={cn(
        'flex h-full shrink-0 flex-col',
        menuHidden ? 'w-12' : 'w-[188px]',
      )}
      data-surface="icon-rail"
    >
      <div className="shrink-0 p-2">
        <button
          aria-controls={contentId}
          aria-expanded={!menuHidden}
          aria-label={toggleLabel}
          className={cn(
            'flex size-7 items-center justify-center rounded-[7px] text-muted-foreground transition-colors hover:bg-sidebar-accent/60 hover:text-foreground',
            FOCUS_RING,
          )}
          onClick={onToggle}
          title={toggleLabel}
          type="button"
        >
          {menuHidden ? (
            <PanelLeftOpen aria-hidden className="size-4" />
          ) : (
            <PanelLeftClose aria-hidden className="size-4" />
          )}
        </button>
      </div>
      <div
        className={cn(
          'min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2',
          menuHidden ? 'hidden' : 'flex',
        )}
        id={contentId}
      >
        {groups.map((group) => (
          <div className="flex min-h-0 flex-col gap-0.5" key={group.section ?? ''}>
            {group.section ? (
              <p className="px-2 pt-1 pb-1 text-muted-foreground text-xs">{group.section}</p>
            ) : null}
            {group.tabs.map((tab) => (
              <SideMenuEntry
                activeTab={activeTab}
                collapsed={collapsed}
                key={tab.id}
                nestedTabs={tabs.filter((other) => other.menuParent === tab.id)}
                onTabClick={onTabClick}
                tab={tab}
              />
            ))}
          </div>
        ))}
        {footer}
      </div>
    </nav>
  )
}

// One ring for every control in the rail, for the keyboard only: 2px inside the edge.
const FOCUS_RING =
  'outline-hidden focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-foreground/50'
const ROW =
  `group flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-[14px] px-2 text-left font-medium text-[13px] transition-colors duration-200 ${FOCUS_RING} [&_img]:transition-[opacity,filter] [&_img]:duration-200`
const ROW_LIT = 'text-foreground [&_img]:opacity-100 [&_img]:grayscale-0'
const ROW_IDLE =
  'text-muted-foreground hover:text-foreground [&_img]:opacity-60 [&_img]:grayscale hover:[&_img]:opacity-100 hover:[&_img]:grayscale-0'
const NESTED_ROW =
  `relative ml-[30px] flex h-8 shrink-0 items-center gap-1.5 rounded-xl pr-2 pl-3 text-left text-[13px] transition-colors duration-200 ${FOCUS_RING}`
// The open entry is marked on the guide line itself, in brighter type: no second filled pill
// under its parent's row.
const NESTED_LIT =
  "font-medium text-foreground before:absolute before:top-2 before:-left-[10px] before:h-4 before:w-px before:rounded-full before:bg-foreground before:content-['']"
const NESTED_IDLE = 'text-muted-foreground hover:bg-sidebar-accent/50 hover:text-foreground'
const ROW_BUTTON =
  `flex h-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors duration-200 hover:bg-sidebar-accent hover:text-foreground ${FOCUS_RING}`

/** The line nested entries hang off, under their parent's icon. */
function NestedGuide() {
  return <span aria-hidden className="absolute top-0 bottom-1 left-5 w-px bg-foreground/8" />
}

/**
 * One entry of the side menu. An entry other panels name as their parent (Plugins) lists them
 * under itself, each lit while open, and its row shows or hides the list. An entry with the
 * host's own list (Chat and its chats) keeps its row for its panel and gets a chevron beside it.
 */
function SideMenuEntry({
  activeTab,
  collapsed,
  nestedTabs,
  onTabClick,
  tab,
}: {
  activeTab: string
  collapsed: boolean
  nestedTabs: SidebarTab[]
  onTabClick: (id: string) => void
  tab: SidebarTab
}) {
  const i18n = usePascalI18n()
  const [open, setOpen] = useState(true)
  const listId = useId()
  const isParent = nestedTabs.length > 0
  // A host's list given as `cond && <List />` is no list when the condition is false.
  const hasOwnList = tab.menuNested != null && tab.menuNested !== false
  const hasList = isParent || hasOwnList
  const ownOpen = activeTab === tab.id
  const shown = !collapsed || tab.noPanel === true
  // The panel behind this entry is on screen. A parent (Plugins) only shows or hides its list:
  // it is never the current entry, and the open panel's own row in the list carries the mark.
  const current = shown && ownOpen && !isParent
  // A parent whose list is hidden while its own panel or one of its entries is open carries the
  // mark that row would have shown.
  const holdsCurrent =
    shown && isParent && !open && (ownOpen || nestedTabs.some((child) => child.id === activeTab))
  // With its list open, the open entry in the list carries the mark and the row only reads
  // brighter; the row is filled when nothing under it can show where you are.
  const lit = (current && !(hasList && open)) || holdsCurrent
  const pick = (id: string) => {
    triggerSFX('sfx:menu-click')
    onTabClick(id)
  }
  const chevron = (
    <ChevronDown
      aria-hidden
      className={cn('size-3 transition-transform duration-200', open ? 'rotate-180' : '')}
    />
  )
  const icon = (
    <span className="flex size-6 shrink-0 items-center justify-center [&_img]:max-h-6 [&_img]:max-w-6">
      {tab.icon ?? tab.label.charAt(0)}
    </span>
  )

  return (
    <div
      className="group/entry flex min-h-0 flex-col"
      data-current={current || holdsCurrent}
      data-list-open={hasList && open}
    >
      <div
        className={cn(
          'flex h-9 shrink-0 items-center rounded-[14px] transition-colors duration-200',
          lit ? 'bg-sidebar-accent' : 'hover:bg-sidebar-accent/50',
          hasList && !isParent && 'pr-0.5',
        )}
      >
        {isParent ? (
          <button
            aria-controls={listId}
            aria-expanded={open}
            className={cn(ROW, holdsCurrent ? ROW_LIT : ROW_IDLE)}
            onClick={() => {
              triggerSFX('sfx:menu-click')
              setOpen(!open)
            }}
            onMouseEnter={() => triggerSFX('sfx:menu-hover')}
            type="button"
          >
            {icon}
            <span className="min-w-0 flex-1 truncate">{tab.label}</span>
            <span className="flex text-muted-foreground">{chevron}</span>
          </button>
        ) : (
          <button
            aria-label={tab.label}
            aria-pressed={current}
            className={cn(ROW, current ? ROW_LIT : ROW_IDLE)}
            onClick={() => pick(tab.id)}
            onMouseEnter={() => triggerSFX('sfx:menu-hover')}
            type="button"
          >
            {icon}
            <span className="min-w-0 flex-1 truncate">{tab.label}</span>
          </button>
        )}
        {tab.menuActions}
        {hasOwnList ? (
          <button
            aria-controls={listId}
            aria-expanded={open}
            aria-label={i18n._({
              id: 'editor.sidebar.sideMenu.toggleNested',
              message: 'Show or hide {label}',
              values: { label: tab.label },
            })}
            className={cn(ROW_BUTTON, 'w-6')}
            onClick={() => setOpen(!open)}
            type="button"
          >
            {chevron}
          </button>
        ) : null}
      </div>
      {isParent ? (
        // biome-ignore lint/a11y/useSemanticElements: a group of menu entries, not a form
        <div
          aria-label={tab.label}
          className={cn('relative flex-col', open ? 'flex' : 'hidden')}
          id={listId}
          role="group"
        >
          <NestedGuide />
          {nestedTabs.map((nested) => {
            const nestedLit = shown && activeTab === nested.id
            return (
              <button
                aria-current={nestedLit ? 'page' : undefined}
                className={cn(
                  NESTED_ROW,
                  nestedLit ? NESTED_LIT : NESTED_IDLE,
                )}
                key={nested.id}
                onClick={() => pick(nested.id)}
                onMouseEnter={() => triggerSFX('sfx:menu-hover')}
                type="button"
              >
                <span className="truncate">{nested.label}</span>
              </button>
            )
          })}
          <button
            aria-current={shown && ownOpen ? 'page' : undefined}
            className={cn(
              NESTED_ROW,
              shown && ownOpen ? NESTED_LIT : NESTED_IDLE,
            )}
            onClick={() => pick(tab.id)}
            onMouseEnter={() => triggerSFX('sfx:menu-hover')}
            type="button"
          >
            <span className="truncate">{tab.menuOwnLabel ?? tab.label}</span>
          </button>
        </div>
      ) : hasOwnList ? (
        // The host's list stays mounted while hidden: it keeps its place and what it loaded.
        <div
          className={cn('relative min-h-0 flex-col overflow-y-auto', open ? 'flex' : 'hidden')}
          id={listId}
        >
          <NestedGuide />
          {tab.menuNested}
        </div>
      ) : null}
    </div>
  )
}
