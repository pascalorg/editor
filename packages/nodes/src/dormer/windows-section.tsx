'use client'

import {
  type AnyNodeId,
  createDormerDefaultWindow,
  type DormerNode,
  formatFixed,
  generateId,
  useLiveNode,
  usePascalI18n,
  useScene,
  WindowNode,
} from '@pascal-app/core'
import { ActionButton, PanelSection, triggerSFX, useEditor } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Move, Pencil, Plus } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { planDormerWindowRow } from './window-layout'

const onFront = (window: WindowNode) => (window.dormerFace ?? 'front') === 'front'

/** Whether one more window fits the front, beside those there. */
function fitsAnother(dormer: DormerNode, windows: WindowNode[]): boolean {
  const front = windows.filter(onFront)
  const { position, width } =
    front[0] ?? windows[0] ?? createDormerDefaultWindow(dormer, 'window_preview')
  return (
    planDormerWindowRow(dormer.width, [
      ...front,
      { id: 'window_preview', position: [0, position[1], 0], width },
    ]) !== null
  )
}

/** Adds a window to the front, like those there; the row makes room for it. */
function addWindow(dormer: DormerNode, windows: WindowNode[]) {
  const frontWindows = windows.filter(onFront)
  const template = frontWindows[0] ?? windows[0]
  const id = generateId('window')
  const defaultWindow = createDormerDefaultWindow(dormer, id)
  const newWindow = WindowNode.parse({
    ...(template ? structuredClone(template) : defaultWindow),
    id,
    name: `Window ${windows.length + 1}`,
    parentId: dormer.id,
    dormerId: dormer.id,
    dormerFace: 'front',
    wallId: undefined,
    roofSegmentId: undefined,
    roofFace: undefined,
    position: [0, template?.position[1] ?? defaultWindow.position[1], 0],
    rotation: [0, 0, 0],
    side: 'front',
    metadata: {},
    visible: true,
  })
  const plan = planDormerWindowRow(dormer.width, [...frontWindows, newWindow])
  if (!plan) return

  const newPlacement = plan.find((entry) => entry.id === newWindow.id)
  if (!newPlacement) return
  const placedWindow = WindowNode.parse({
    ...newWindow,
    position: newPlacement.position,
    width: newPlacement.width,
  })
  const existingIds = new Set<string>(frontWindows.map((window) => window.id))
  useScene.getState().applyNodeChanges({
    create: [{ node: placedWindow, parentId: dormer.id as AnyNodeId }],
    update: plan
      .filter((entry) => existingIds.has(entry.id))
      .map((entry) => ({
        id: entry.id as AnyNodeId,
        data: { position: entry.position, width: entry.width },
      })),
  })
  triggerSFX('sfx:structure-build')
}

function moveWindow(window: WindowNode) {
  triggerSFX('sfx:item-pick')
  useEditor.getState().setMovingNode(window)
  useViewer.getState().setSelection({ selectedIds: [] })
}

/** The windows the dormer holds: open one, move it, or add another. */
export default function DormerWindowsSection({ node: dormer }: { node: DormerNode }) {
  const windows = useScene(
    useShallow((state) =>
      (dormer.children ?? [])
        .map((id) => state.nodes[id as AnyNodeId])
        .filter((child): child is WindowNode => child?.type === 'window'),
    ),
  )
  const canAdd = fitsAnother(useLiveNode(dormer), windows)
  const onEdit = (window: WindowNode) =>
    useViewer.getState().setSelection({ selectedIds: [window.id] })
  const i18n = usePascalI18n()
  const windowName = (window: WindowNode, index: number) =>
    window.name ||
    i18n._({
      id: 'node.dormer.panelWindowsSection.windowNumber',
      message: 'Window {number}',
      values: { number: index + 1 },
    })
  return (
    <PanelSection
      title={i18n._({
        id: 'node.dormer.panelWindowsSection.windowsLength',
        message: 'Windows ({length})',
        values: { length: windows.length },
      })}
    >
      {windows.length > 0 ? (
        <div className="flex flex-col gap-1">
          {windows.map((window, index) => (
            <div
              className="flex items-center gap-1 rounded-lg border border-border/50 bg-black/4 dark:bg-[#2C2C2E] p-1"
              key={window.id}
            >
              <button
                className="min-w-0 flex-1 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-black/8 dark:hover:bg-[#3e3e3e]"
                onClick={() => onEdit(window)}
                type="button"
              >
                <span className="block truncate font-medium text-foreground text-xs">
                  {windowName(window, index)}
                </span>
                <span className="block truncate text-[10px] text-muted-foreground">
                  {i18n._({
                    id: 'node.dormer.panelWindowsSection.windowSummary',
                    message:
                      '{face, select, back {Back} left {Left} right {Right} other {Front}} · {width} × {height} m',
                    values: {
                      face: window.dormerFace ?? 'front',
                      width: formatFixed(window.width, 2, i18n.getLocale()),
                      height: formatFixed(window.height, 2, i18n.getLocale()),
                    },
                  })}
                </span>
              </button>
              <button
                aria-label={i18n._({
                  id: 'node.dormer.panelWindowsSection.editNamed',
                  message: 'Edit {name}',
                  values: { name: windowName(window, index) },
                })}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-black/8 dark:hover:bg-[#3e3e3e] hover:text-foreground"
                onClick={() => onEdit(window)}
                title={i18n._({
                  id: 'node.dormer.panelWindowsSection.editWindow',
                  message: 'Edit window',
                })}
                type="button"
              >
                <Pencil className="h-3.5 w-3.5" />
              </button>
              <button
                aria-label={i18n._({
                  id: 'node.dormer.panelWindowsSection.moveNamed',
                  message: 'Move {name}',
                  values: { name: windowName(window, index) },
                })}
                className="flex h-8 shrink-0 items-center justify-center gap-1 rounded-md px-2 text-muted-foreground text-xs transition-colors hover:bg-black/8 dark:hover:bg-[#3e3e3e] hover:text-foreground"
                onClick={() => moveWindow(window)}
                title={i18n._({
                  id: 'node.dormer.panelWindowsSection.moveWindow',
                  message: 'Move window',
                })}
                type="button"
              >
                <Move className="h-3.5 w-3.5" />
                {i18n._({ id: 'node.dormer.panelWindowsSection.move', message: 'Move' })}
              </button>
            </div>
          ))}
        </div>
      ) : (
        <div className="px-2 py-3 text-center text-muted-foreground text-xs">
          {i18n._({ id: 'node.dormer.panelWindowsSection.noWindows', message: 'No windows' })}
        </div>
      )}

      <div className="px-1 pt-2 pb-1">
        <ActionButton
          className="w-full"
          disabled={!canAdd}
          icon={<Plus className="h-3.5 w-3.5" />}
          label={i18n._({ id: 'node.dormer.panelWindowsSection.addWindow', message: 'Add Window' })}
          onClick={() => addWindow(dormer, windows)}
        />
        {!canAdd && (
          <p className="px-1 pt-2 text-center text-[10px] text-muted-foreground">
            {i18n._({
              id: 'node.dormer.panelWindowsSection.increaseTheDormerWidthToAdd',
              message: 'Increase the dormer width to add another window.',
            })}
          </p>
        )}
      </div>
    </PanelSection>
  )
}
