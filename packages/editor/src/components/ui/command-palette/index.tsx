'use client'

import type { AnyNodeId, LevelNode, MessageDescriptor } from '@pascal-app/core'
import { usePascalI18n, useScene } from '@pascal-app/core'
import { markPerfAction, useViewer } from '@pascal-app/viewer'
import { Command, defaultFilter, useCommandState } from 'cmdk'
import { ChevronRight, Search } from 'lucide-react'
import type { ReactNode, RefObject } from 'react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { create } from 'zustand'
import { useShallow } from 'zustand/shallow'
import { Dialog, DialogContent, DialogTitle } from './../../../components/ui/primitives/dialog'
import { getLevelDisplayName } from '@pascal-app/core'
import { markLevelSwitch } from '../../../lib/input-marks'
import { type CommandAction, useCommandRegistry } from '../../../store/use-command-registry'
import { usePaletteViewRegistry } from '../../../store/use-palette-view-registry'

// ---------------------------------------------------------------------------
// Open + navigation state store
// ---------------------------------------------------------------------------
interface CommandPaletteStore {
  open: boolean
  setOpen: (open: boolean) => void
  /** Current rendering mode. 'command' = normal palette; anything else = registered mode view. */
  mode: string
  setMode: (mode: string) => void
  pages: string[]
  inputValue: string
  setInputValue: (value: string) => void
  navigateTo: (page: string) => void
  goBack: () => void
}

export const useCommandPalette = create<CommandPaletteStore>((set, get) => ({
  open: false,
  setOpen: (open) => {
    set({ open })
    if (!open) set({ pages: [], inputValue: '', mode: 'command' })
  },
  mode: 'command',
  setMode: (mode) => set({ mode }),
  pages: [],
  inputValue: '',
  setInputValue: (value) => set({ inputValue: value }),
  navigateTo: (page) => set((s) => ({ pages: [...s.pages, page], inputValue: '' })),
  goBack: () => {
    set((s) => ({ pages: s.pages.slice(0, -1), inputValue: '' }))
  },
}))

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function resolve(value: string | (() => string)): string {
  return typeof value === 'function' ? value() : value
}

type ActionGroup = [group: string, actions: CommandAction[]]

/**
 * The registered actions by group, in the order they were registered. A search puts the group
 * holding the best match first: cmdk ranks the items inside a group but leaves the groups where
 * they are, so a strong match could sit below a screen of weak ones.
 */
export function rankedGroups(actions: CommandAction[], search: string): ActionGroup[] {
  const groups = new Map<string, CommandAction[]>()
  for (const action of actions) {
    groups.set(action.group, [...(groups.get(action.group) ?? []), action])
  }
  const ordered: ActionGroup[] = [...groups]
  if (!search) return ordered
  const bestMatch = ([, list]: ActionGroup) =>
    Math.max(...list.map((action) => defaultFilter(resolve(action.label), search, action.keywords)))
  return ordered
    .map((entry) => ({ entry, score: bestMatch(entry) }))
    .sort((a, b) => b.score - a.score)
    .map(({ entry }) => entry)
}

function Shortcut({ keys }: { keys: string[] }) {
  return (
    <span className="ml-auto flex shrink-0 items-center gap-0.5">
      {keys.map((k) => (
        <kbd
          className="flex min-w-4.5 items-center justify-center rounded-[4px] bg-raised px-[5px] py-[3px] font-medium font-mono text-[10px] text-dim-foreground leading-none"
          key={k}
        >
          {k}
        </kbd>
      ))}
    </span>
  )
}

function Item({
  icon,
  label,
  onSelect,
  shortcut,
  disabled = false,
  keywords = [],
  badge,
  navigate = false,
}: {
  icon: React.ReactNode
  label: string | (() => string)
  onSelect: () => void
  shortcut?: string[]
  disabled?: boolean
  keywords?: string[]
  badge?: string | (() => string)
  navigate?: boolean
}) {
  const resolvedLabel = resolve(label)
  const resolvedBadge = badge ? resolve(badge) : undefined

  return (
    <Command.Item
      className="flex h-7 cursor-pointer items-center gap-2 rounded-[7px] px-2 text-[13px] text-foreground transition-colors data-[disabled=true]:cursor-not-allowed data-[selected=true]:bg-accent data-[disabled=true]:opacity-40"
      disabled={disabled}
      keywords={keywords}
      onSelect={onSelect}
      value={resolvedLabel}
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground">
        {icon}
      </span>
      <span className="flex-1 truncate">{resolvedLabel}</span>
      {resolvedBadge && (
        <span className="rounded-full bg-raised px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
          {resolvedBadge}
        </span>
      )}
      {shortcut && <Shortcut keys={shortcut} />}
      {(resolvedBadge || navigate) && (
        <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
      )}
    </Command.Item>
  )
}

function OptionItem({
  label,
  isActive = false,
  onSelect,
  icon,
  disabled = false,
}: {
  label: string
  isActive?: boolean
  onSelect: () => void
  icon?: React.ReactNode
  disabled?: boolean
}) {
  return (
    <Command.Item
      className="flex h-7 cursor-pointer items-center gap-2 rounded-[7px] px-2 text-[13px] text-foreground transition-colors data-[disabled=true]:cursor-not-allowed data-[selected=true]:bg-accent data-[disabled=true]:opacity-40"
      disabled={disabled}
      onSelect={onSelect}
      value={label}
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground">
        {isActive ? <div className="h-1.5 w-1.5 rounded-full bg-primary" /> : icon}
      </span>
      <span className="flex-1 truncate">{label}</span>
    </Command.Item>
  )
}

// ---------------------------------------------------------------------------
// Sub-page label map
// ---------------------------------------------------------------------------
const PAGE_LABEL = {
  'wall-mode': /* i18n */ { id: 'editor.commandPalette.wallMode', message: 'Wall mode' },
  'rename-level': /* i18n */ { id: 'editor.commandPalette.renameLevel', message: 'Rename level' },
  'goto-level': /* i18n */ { id: 'editor.commandPalette.goToLevel', message: 'Go to level' },
} satisfies Record<string, MessageDescriptor>

// ---------------------------------------------------------------------------
// Empty state fallback (force-mounted, visible only when no results)
// ---------------------------------------------------------------------------
export interface CommandPaletteEmptyAction {
  icon: ReactNode
  label: (query: string) => string
  onSelect: (query: string) => void
}

/**
 * A search selects the first item; this scrolls the list back to the top to show it. cmdk scrolls
 * before the list re-renders the selection, so once a search has moved the groups it scrolls to
 * wherever the item selected before went. Rendered after the list, whose ref is set by then.
 */
function TopOnFirstItem({ list }: { list: RefObject<HTMLDivElement | null> }) {
  const value = useCommandState((s) => s.value)
  useLayoutEffect(() => {
    const first = list.current?.querySelector('[cmdk-item]:not([aria-disabled="true"])')
    if (value && first?.getAttribute('aria-selected') === 'true') list.current?.scrollTo({ top: 0 })
  }, [list, value])
  return null
}

function EmptyActionItem({ action }: { action: CommandPaletteEmptyAction }) {
  const count = useCommandState((s) => s.filtered.count)
  const search = useCommandState((s) => s.search)
  if (count > 0) return null
  // No Command.Group wrapper — groups hide themselves when not in filtered.groups (which is
  // empty when nothing matches), swallowing the force-mounted item even with forceMount on
  // the item itself.
  return (
    <Command.Item
      className="flex h-7 cursor-pointer items-center gap-2 rounded-[7px] px-2 text-[13px] text-foreground transition-colors data-[selected=true]:bg-accent"
      forceMount
      onSelect={() => action.onSelect(search)}
      value="__empty_action__"
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground">
        {action.icon}
      </span>
      <span className="flex-1 truncate">{action.label(search)}</span>
    </Command.Item>
  )
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------
export function CommandPalette({ emptyAction }: { emptyAction?: CommandPaletteEmptyAction }) {
  const { open, setOpen, mode, setMode, pages, inputValue, setInputValue, navigateTo, goBack } =
    useCommandPalette()
  const i18n = usePascalI18n()

  const [meta, setMeta] = useState('⌘')
  const [isFullscreen, setIsFullscreen] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)

  const page = pages[pages.length - 1]

  const actions = useCommandRegistry((s) => s.actions)
  const views = usePaletteViewRegistry((s) => s.views)

  const activeLevelId = useViewer((s) => s.selection.levelId)

  const wallMode = useViewer((s) => s.wallMode)
  const setWallMode = useViewer((s) => s.setWallMode)

  const allLevels = useScene(
    useShallow((s) =>
      (Object.values(s.nodes).filter((n) => n.type === 'level') as LevelNode[]).sort(
        (a, b) => a.level - b.level,
      ),
    ),
  )

  // Platform detection
  useEffect(() => {
    setMeta(/Mac|iPhone|iPad|iPod/.test(navigator.platform) ? '⌘' : 'Ctrl')
  }, [])

  // Fullscreen tracking
  useEffect(() => {
    const handler = () => setIsFullscreen(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', handler)
    return () => document.removeEventListener('fullscreenchange', handler)
  }, [])

  // Cmd/Ctrl+K global shortcut
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault()
        setOpen(true)
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [setOpen])

  const run = (fn: () => void) => {
    fn()
    setOpen(false)
  }

  const wallModeLabel: Record<'cutaway' | 'up' | 'down' | 'translucent', string> = {
    cutaway: 'Cutaway',
    up: 'Up',
    down: 'Down',
    translucent: 'Translucent',
  }

  const confirmRename = () => {
    if (!(activeLevelId && inputValue.trim())) return
    run(() => {
      useScene.getState().updateNode(activeLevelId as AnyNodeId, { name: inputValue.trim() } as any)
    })
  }

  const grouped = rankedGroups(actions, inputValue)

  const onClose = () => setOpen(false)
  const onBack = () => {
    if (mode !== 'command') {
      setMode('command')
    } else {
      goBack()
    }
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  // Mode view: replaces the entire cmdk shell
  const modeView = mode !== 'command' ? views.get(mode) : undefined

  return (
    <Dialog onOpenChange={setOpen} open={open}>
      <DialogContent
        className="max-w-lg gap-0 overflow-hidden rounded-[12px] border-0 bg-popover p-0 shadow-popover"
        showCloseButton={false}
      >
        <DialogTitle className="sr-only">Command Palette</DialogTitle>

        {modeView && <modeView.Component onBack={onBack} onClose={onClose} />}

        {!modeView && (
          <Command
            className="**:[[cmdk-group-heading]]:px-2 **:[[cmdk-group-heading]]:pt-3 **:[[cmdk-group-heading]]:pb-1 **:[[cmdk-group-heading]]:font-medium **:[[cmdk-group-heading]]:text-[11.5px] **:[[cmdk-group-heading]]:text-dim-foreground"
            onKeyDown={(e) => {
              if (e.key === 'Backspace' && !inputValue && pages.length > 0) {
                e.preventDefault()
                goBack()
              }
            }}
            shouldFilter={page !== 'rename-level'}
          >
            {/* Search bar */}
            <div className="flex h-9 items-center border-border border-b px-3">
              <Search className="mr-2 size-3.5 shrink-0 text-dim-foreground" />
              {page && (
                <button
                  className="mr-2 shrink-0 rounded-full bg-raised px-2 py-0.5 text-[11.5px] text-muted-foreground transition-colors hover:text-foreground"
                  onClick={goBack}
                  type="button"
                >
                  {Object.hasOwn(PAGE_LABEL, page)
                    ? i18n._(PAGE_LABEL[page as keyof typeof PAGE_LABEL])
                    : (views.get(page)?.label ?? page)}
                </button>
              )}
              <Command.Input
                autoFocus
                className="flex h-9 w-full bg-transparent text-[13px] outline-none placeholder:text-dim-foreground"
                onValueChange={setInputValue}
                placeholder={
                  page === 'rename-level'
                    ? 'Type a new name…'
                    : page
                      ? 'Filter options…'
                      : 'Search actions…'
                }
                value={inputValue}
              />
            </div>

            <Command.List className="max-h-100 overflow-y-auto p-1" ref={listRef}>
              {(!emptyAction || page) && (
                <Command.Empty className="py-8 text-center text-muted-foreground text-sm">
                  No commands found.
                </Command.Empty>
              )}
              {emptyAction && !page && <EmptyActionItem action={emptyAction} />}

              {/* ── Registered page view (e.g. 'ai') ─────────────────────── */}
              {page &&
                views.get(page)?.type === 'page' &&
                (() => {
                  const pageView = views.get(page)
                  return pageView ? <pageView.Component onBack={onBack} onClose={onClose} /> : null
                })()}

              {/* ── Root view: render from registry ───────────────────────── */}
              {!page &&
                grouped.map(([group, groupActions]) => (
                  <Command.Group heading={group} key={group}>
                    {groupActions.map((action) => (
                      <Item
                        badge={action.badge}
                        disabled={action.when ? !action.when() : false}
                        icon={action.icon}
                        key={action.id}
                        keywords={action.keywords}
                        label={action.label}
                        navigate={action.navigate}
                        // A registered command that does not navigate within the
                        // palette closes it, like the built-ins — otherwise the
                        // dialog overlay keeps swallowing clicks under a full-screen
                        // surface the command opened (Sheets).
                        onSelect={() => {
                          if (action.when?.() === false) return
                          if (action.navigate) action.execute()
                          else run(() => action.execute())
                        }}
                        shortcut={action.shortcut}
                      />
                    ))}
                  </Command.Group>
                ))}

              {/* ── Wall Mode sub-page ────────────────────────────────────── */}
              {page === 'wall-mode' && (
                <Command.Group heading={i18n._(PAGE_LABEL['wall-mode'])}>
                  {(['cutaway', 'up', 'down', 'translucent'] as const).map((mode) => (
                    <OptionItem
                      isActive={wallMode === mode}
                      key={mode}
                      label={wallModeLabel[mode]}
                      onSelect={() => run(() => setWallMode(mode))}
                    />
                  ))}
                </Command.Group>
              )}

              {/* ── Go to Level sub-page ──────────────────────────────────── */}
              {page === 'goto-level' && (
                <Command.Group heading={i18n._(PAGE_LABEL['goto-level'])}>
                  {allLevels.map((level) => (
                    <OptionItem
                      isActive={level.id === activeLevelId}
                      key={level.id}
                      label={getLevelDisplayName(level)}
                      onSelect={() =>
                        run(() => {
                          if (level.id !== useViewer.getState().selection.levelId) {
                            markLevelSwitch(level.id)
                          }
                          useViewer.getState().setSelection({ levelId: level.id })
                        })
                      }
                    />
                  ))}
                </Command.Group>
              )}

              {/* ── Rename Level sub-page ─────────────────────────────────── */}
              {page === 'rename-level' && (
                <Command.Group heading={i18n._(PAGE_LABEL['rename-level'])}>
                  <Command.Item
                    className="flex h-7 cursor-pointer items-center gap-2 rounded-[7px] px-2 text-[13px] text-foreground transition-colors data-[disabled=true]:cursor-not-allowed data-[selected=true]:bg-accent data-[disabled=true]:opacity-40"
                    disabled={!inputValue.trim()}
                    onSelect={confirmRename}
                    value="confirm-rename"
                  >
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground">
                      <svg
                        className="h-4 w-4"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={2}
                        viewBox="0 0 24 24"
                      >
                        <path d="M12 20h9" strokeLinecap="round" strokeLinejoin="round" />
                        <path
                          d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </span>
                    <span className="flex-1 truncate">
                      {inputValue.trim() ? (
                        <>
                          Rename to <span className="font-medium">"{inputValue.trim()}"</span>
                        </>
                      ) : (
                        <span className="text-muted-foreground">Type a new name above…</span>
                      )}
                    </span>
                  </Command.Item>
                </Command.Group>
              )}
            </Command.List>
            <TopOnFirstItem list={listRef} />

            {/* Footer hint */}
            <div className="flex items-center gap-4 border-border border-t px-3 py-2">
              <span className="flex items-center gap-1.5 text-[11.5px] text-dim-foreground">
                <Shortcut keys={['↑', '↓']} /> navigate
              </span>
              <span className="flex items-center gap-1.5 text-[11.5px] text-dim-foreground">
                <Shortcut keys={['↵']} /> select
              </span>
              {page ? (
                <span className="flex items-center gap-1.5 text-[11.5px] text-dim-foreground">
                  <Shortcut keys={['⌫']} /> back
                </span>
              ) : (
                <span className="flex items-center gap-1.5 text-[11.5px] text-dim-foreground">
                  <Shortcut keys={['Esc']} /> close
                </span>
              )}
            </div>
          </Command>
        )}
      </DialogContent>
    </Dialog>
  )
}
