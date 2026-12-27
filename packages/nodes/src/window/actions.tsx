'use client'
import { type AnyNodeId, isNativeWindow, usePascalI18n, useScene } from '@pascal-app/core'
import { ActionMenuButton } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { ArrowLeftRight, FlipHorizontal2 } from 'lucide-react'
import { applyOpeningSwap } from '../shared/opening-swap'
import { flipWindow } from './flip'
import { windowMechanism } from './mechanism'
import { canSwapWindowHinge, swapWindowHingePatch } from './swing'

/**
 * The window's action-menu contributions, in 2D and 3D, mirroring the door's: face the wall's other side, and swap a casement's
 * hinge side without opening the panel. One undo step; a closed window opens so the new side
 * shows.
 */
export default function WindowActions() {
  const i18n = usePascalI18n()
  const selected = useViewer((s) => s.selection.selectedIds)
  const windowNode = useScene((s) => {
    const node = selected.length === 1 ? s.nodes[selected[0] as AnyNodeId] : undefined
    return isNativeWindow(node) ? node : undefined
  })
  const readOnly = useScene((s) => s.readOnly)
  if (!windowNode || readOnly || windowNode.openingKind === 'opening') return null
  return (
    <>
      <ActionMenuButton
        label={i18n._({ id: 'node.window.panel.flipSide', message: 'Flip side' })}
        onClick={(event) => {
          event.stopPropagation()
          flipWindow(windowNode.id as AnyNodeId)
        }}
      >
        <FlipHorizontal2 className="h-4 w-4" />
      </ActionMenuButton>
      {canSwapWindowHinge(windowNode) ? (
        <ActionMenuButton
          label={i18n._({ id: 'node.window.actions.swapHingeSide', message: 'Swap hinge side' })}
          onClick={(event) => {
            event.stopPropagation()
            applyOpeningSwap(windowNode, swapWindowHingePatch(windowNode), windowMechanism)
          }}
        >
          <ArrowLeftRight className="h-4 w-4" />
        </ActionMenuButton>
      ) : null}
    </>
  )
}
