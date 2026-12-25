'use client'

import { Icon } from '@iconify/react'
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { registryToolCursorIcon, wallCursorIcon } from '../../lib/tool-cursor-icon'
import useEditor, { type FloorplanSelectionTool } from '../../store/use-editor'
import { useFloorplanDraftPreview } from '../../store/use-floorplan-draft-preview'
import { usePlacementTyping } from '../../store/use-placement-typing'
import { furnishTools } from '../ui/action-menu/furnish-tools'
import { tools as structureTools } from '../ui/action-menu/structure-tools'
import {
  type FloorplanCursorPoint,
  projectFloorplanCursorPoint,
  resolveFloorplanCursorIndicatorPosition,
} from './floorplan-cursor-indicator-position'

type FloorplanCursorIndicator =
  | {
      kind: 'asset'
      iconSrc: string
    }
  | {
      kind: 'icon'
      icon: string
    }

type FloorplanCursorIndicatorOverlayProps = {
  cursorPosition: FloorplanCursorPoint | null
  floorplanSelectionTool: FloorplanSelectionTool
  movingOpeningType: 'door' | 'window' | null
  isPanning: boolean
  cursorColor: string
  indicatorLineHeight?: number
  indicatorBadgeOffsetX?: number
  indicatorBadgeOffsetY?: number
}

export const FloorplanCursorIndicatorOverlay = memo(function FloorplanCursorIndicatorOverlay({
  cursorPosition,
  floorplanSelectionTool,
  movingOpeningType,
  isPanning,
  cursorColor,
  indicatorLineHeight = 18,
  indicatorBadgeOffsetX = 14,
  indicatorBadgeOffsetY = 14,
}: FloorplanCursorIndicatorOverlayProps) {
  // The typed-length box stands where the badge does, over the same point.
  const typing = usePlacementTyping((state) => state.isActive)
  const mode = useEditor((state) => state.mode)
  const tool = useEditor((state) => state.tool)
  const catalogCategory = useEditor((state) => state.catalogCategory)
  const wallMode = useEditor((state) => state.continuationByContext.wall)
  const cursorPoint = useFloorplanDraftPreview((state) => state.cursorPoint)
  const anchorRef = useRef<HTMLDivElement>(null)
  const [projectedCursorPosition, setProjectedCursorPosition] =
    useState<FloorplanCursorPoint | null>(null)

  const activeFloorplanToolConfig = useMemo(() => {
    if (movingOpeningType) {
      return structureTools.find((entry) => entry.id === movingOpeningType) ?? null
    }

    if (mode !== 'build' || !tool) {
      return null
    }

    if (tool === 'item' && catalogCategory) {
      return furnishTools.find((entry) => entry.catalogCategory === catalogCategory) ?? null
    }

    // The wall shows its Rooms variant, like the 3D cursor bubble.
    if (tool === 'wall') return wallCursorIcon(wallMode)

    return structureTools.find((entry) => entry.id === tool) ?? null
  }, [catalogCategory, mode, movingOpeningType, tool, wallMode])

  const indicator = useMemo<FloorplanCursorIndicator | null>(() => {
    if (activeFloorplanToolConfig) {
      return { kind: 'asset', iconSrc: activeFloorplanToolConfig.iconSrc }
    }

    // A tool outside the art table may still show its kind's registry icon.
    const registryIcon = mode === 'build' && tool ? registryToolCursorIcon(tool)?.icon : null
    if (registryIcon?.kind === 'url') return { kind: 'asset', iconSrc: registryIcon.src }
    if (registryIcon?.kind === 'iconify') return { kind: 'icon', icon: registryIcon.name }

    if (mode === 'select' && floorplanSelectionTool === 'marquee') {
      return { kind: 'icon', icon: 'mdi:select-drag' }
    }

    if (mode === 'delete') {
      return { kind: 'icon', icon: 'mdi:trash-can-outline' }
    }

    if (mode === 'material-paint') {
      return { kind: 'asset', iconSrc: '/icons/paint.webp' }
    }

    return null
  }, [activeFloorplanToolConfig, floorplanSelectionTool, mode, tool])

  useLayoutEffect(() => {
    const anchor = anchorRef.current
    const overlayHost = anchor?.parentElement
    const scene = overlayHost?.querySelector<SVGGElement>('[data-floorplan-scene]')
    const sceneToViewport = scene?.getScreenCTM()

    if (!(cursorPoint && cursorPosition && overlayHost && sceneToViewport)) {
      setProjectedCursorPosition(null)
      return
    }

    const overlayRect = overlayHost.getBoundingClientRect()
    const nextPosition = projectFloorplanCursorPoint(cursorPoint, sceneToViewport, {
      x: overlayRect.left,
      y: overlayRect.top,
    })
    setProjectedCursorPosition((currentPosition) =>
      currentPosition &&
      currentPosition.x === nextPosition.x &&
      currentPosition.y === nextPosition.y
        ? currentPosition
        : nextPosition,
    )
  }, [cursorPoint, cursorPosition])

  const position = resolveFloorplanCursorIndicatorPosition(cursorPosition, projectedCursorPosition)

  if (!(indicator && position) || isPanning || typing) {
    return null
  }

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute z-20"
      ref={anchorRef}
      style={{ left: position.x, top: position.y }}
    >
      {mode === 'delete' ? (
        <div
          className="flex h-8 w-8 items-center justify-center rounded-xl border border-white/5 bg-zinc-900/95 shadow-[0_8px_16px_-4px_rgba(0,0,0,0.3),0_4px_8px_-4px_rgba(0,0,0,0.2)]"
          style={{
            boxShadow: `0 8px 16px -4px rgba(0,0,0,0.3), 0 4px 8px -4px rgba(0,0,0,0.2), 0 0 18px ${cursorColor}22`,
            transform: `translate(${indicatorBadgeOffsetX}px, ${indicatorBadgeOffsetY}px)`,
          }}
        >
          {indicator.kind === 'asset' ? (
            <img
              alt=""
              aria-hidden="true"
              className="h-5 w-5 object-contain drop-shadow-[0_2px_4px_rgba(0,0,0,0.5)]"
              src={indicator.iconSrc}
            />
          ) : (
            <Icon
              aria-hidden="true"
              className="drop-shadow-[0_2px_4px_rgba(0,0,0,0.5)]"
              color={cursorColor}
              height={18}
              icon={indicator.icon}
              width={18}
            />
          )}
        </div>
      ) : (
        <>
          <div
            className="absolute top-0 left-1/2 w-px -translate-x-1/2 -translate-y-full"
            style={{
              backgroundColor: cursorColor,
              boxShadow: `0 0 12px ${cursorColor}55`,
              height: indicatorLineHeight,
            }}
          />
          <div
            className="absolute top-0 left-1/2 flex h-8 w-8 items-center justify-center rounded-xl border border-white/5 bg-zinc-900/95 shadow-[0_8px_16px_-4px_rgba(0,0,0,0.3),0_4px_8px_-4px_rgba(0,0,0,0.2)]"
            style={{
              transform: `translate(-50%, calc(-100% - ${indicatorLineHeight}px))`,
            }}
          >
            {indicator.kind === 'asset' ? (
              <img
                alt=""
                aria-hidden="true"
                className="h-5 w-5 object-contain drop-shadow-[0_2px_4px_rgba(0,0,0,0.5)]"
                src={indicator.iconSrc}
              />
            ) : (
              <Icon
                aria-hidden="true"
                className="drop-shadow-[0_2px_4px_rgba(0,0,0,0.5)]"
                color="white"
                height={18}
                icon={indicator.icon}
                width={18}
              />
            )}
          </div>
        </>
      )}
    </div>
  )
})
