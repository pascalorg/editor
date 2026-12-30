'use client'

import { useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { motion } from 'motion/react'
import type { ReactNode } from 'react'
import { FLOATING_SURFACE, FollowPascalToggle, TooltipProvider } from '@pascal-app/viewer/ui'
import { useIsMobile } from '@pascal-app/viewer/ui'
import { useReducedMotion } from './../../../hooks/use-reduced-motion'
import { shouldShowEditingControls } from './../../../lib/interaction/overlay-policy'
import { cn } from './../../../lib/utils'
import useEditor from './../../../store/use-editor'
import { usePointAsk } from './../../../store/use-point-ask'
import { CameraActions } from './camera-actions'
import { ControlModes } from './control-modes'
import { DOCK_BUTTON } from './dock-styles'
import { type ActionMenuPlacement, ActionMenuPlacementProvider } from '@pascal-app/viewer/ui'
import { SecondaryToggles } from './view-toggles'

// Mobile bottom offset matches the viewer's overlap behind the sheet's
// rounded corners (SHEET_OVERLAP_PX in editor-layout-mobile) so the menu sits
// just above that strip instead of inside it.
const MOBILE_BOTTOM_OFFSET = 24

export function ActionMenu({
  className,
  inline = false,
  placement = 'bottom',
  pointAskIcon,
}: {
  className?: string
  // Rendered in the flow of a layout slot instead of floating over the viewer.
  inline?: boolean
  placement?: ActionMenuPlacement
  pointAskIcon?: ReactNode
}) {
  const isMobile = useIsMobile()
  const readOnly = useScene((s) => s.readOnly)
  const hasSelectionOnMobile = useViewer((s) => isMobile && s.selection.selectedIds.length > 0)
  const hasReferenceOnMobile = useEditor((s) => isMobile && Boolean(s.selectedReferenceId))
  const CONTEXTUAL_TABS = new Set(['ai', 'items', 'studio'])
  const isContextualPanelOnMobile = useEditor(
    (s) => isMobile && CONTEXTUAL_TABS.has(s.activeSidebarPanel),
  )
  const reducedMotion = useReducedMotion()
  const turnRuns = usePointAsk((state) => state.busy)

  // On mobile, defer the bottom rail to the selection bar when something
  // is selected — the contextual actions take priority over mode controls.
  // Also hide on Chat / Items / Studio tabs; those are contextual workflows
  // (composing / picking furniture / generating renders) where the build
  // menu is irrelevant.
  if (
    !shouldShowEditingControls(readOnly) ||
    hasSelectionOnMobile ||
    hasReferenceOnMobile ||
    isContextualPanelOnMobile
  ) {
    return null
  }

  const transition = reducedMotion
    ? { duration: 0 }
    : { type: 'spring' as const, bounce: 0.2, duration: 0.4 }

  // Mobile keeps the bottom rail: the sheet owns the rest of the screen.
  const effectivePlacement = isMobile ? 'bottom' : placement

  return (
    <ActionMenuPlacementProvider value={effectivePlacement}>
      <TooltipProvider>
        <motion.div
          data-surface="tool-dock"
          className={cn(
            'z-50',
            isMobile
              ? 'absolute left-1/2 origin-bottom -translate-x-1/2 scale-90'
              : inline
                ? 'relative'
                : effectivePlacement === 'top'
                  ? 'fixed top-3 left-1/2 -translate-x-1/2'
                  : 'fixed bottom-6 left-1/2 -translate-x-1/2',
            isMobile ? 'rounded-2xl' : 'rounded-full',
            FLOATING_SURFACE,
            'transition-colors duration-200 ease-out',
            className,
          )}
          layout
          style={isMobile ? { bottom: MOBILE_BOTTOM_OFFSET } : undefined}
          transition={transition}
        >
          {isMobile ? (
            <div className="flex flex-col items-stretch gap-0.5 px-2 py-1.5">
              {/* Row 1: control modes only */}
              <div className="flex items-center justify-center gap-1">
                <ControlModes pointAskIcon={pointAskIcon} />
              </div>
              {/* Row 2: secondary toggles (orbit + top view hidden) */}
              <div className="flex items-center justify-center gap-1 border-border border-t pt-1">
                <SecondaryToggles />
                <FollowPascalToggle
                  className={cn('rounded-full', DOCK_BUTTON)}
                  onlyToResume
                  turnRuns={turnRuns}
                />
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-center gap-0.5 p-[3px]">
              <ControlModes pointAskIcon={pointAskIcon} />
              <div className="mx-1 h-4 w-px bg-border" />
              <SecondaryToggles />
              <div className="mx-1 h-4 w-px bg-border" />
              <CameraActions />
            </div>
          )}
        </motion.div>
      </TooltipProvider>
    </ActionMenuPlacementProvider>
  )
}
