'use client'

import { HedgeNode, resolveSiteGround } from '@pascal-app/core'
import {
  clearGroundGridCursor,
  useEditor,
  useRegistryToolContext,
  visibleScene,
} from '@pascal-app/editor'
import { Html } from '@react-three/drei'
import { createPortal, useThree } from '@react-three/fiber'
import { useCallback, useEffect } from 'react'
import { GardenDraftPreview } from '../shared/garden-draft-preview'
import { siteFrame } from '../shared/site-frame'
import { useSiteGroundNavigationGuard } from '../shared/site-ground-navigation'
import { installSiteGroundInput, publishSiteGroundGrid } from '../shared/site-pointer-ground'
import { snapHedgeDraftPoint, useHedgeDraft, useHedgeDraftController } from './draft'

/** What a click-drawn hedge is planted with: the schema's own width and height. */
const HEDGE_DRAFT_VOLUME = {
  width: HedgeNode.shape.width.parse(undefined),
  height: HedgeNode.shape.height.parse(undefined),
}

/** Canvas input and the SVG tool share one Site-space draft, never the same pointer event. */
export default function HedgeTool() {
  const context = useRegistryToolContext()
  const navigationAllows = useSiteGroundNavigationGuard()
  const scene = useThree((state) => state.scene)
  const camera = useThree((state) => state.camera)
  const canvas = useThree((state) => state.gl.domElement)
  const frame = siteFrame(context.sceneApi, context.activeLevelId)
  const finishTool = useCallback(() => useEditor.getState().setTool(null), [])
  const { addPoint, error } = useHedgeDraftController({
    ...context,
    siteId: frame?.site.id,
    finishTool,
    view: '3d',
  })
  useEffect(() => {
    const frame = () => {
      const site = siteFrame(context.sceneApi, context.activeLevelId)?.site ?? null
      return { site, ground: resolveSiteGround(site?.id, context.sceneApi.nodes()) }
    }
    const uninstall = installSiteGroundInput({
      canvas,
      camera,
      frame,
      owns: (event) =>
        visibleScene(useEditor.getState()) !== '2d' &&
        typeof HTMLCanvasElement !== 'undefined' &&
        event.target instanceof HTMLCanvasElement &&
        !context.isCameraDragging() &&
        navigationAllows(event),
      onMove: (point, event) => {
        const hover = snapHedgeDraftPoint(point, event.altKey)
        publishSiteGroundGrid(hover, frame().ground)
        useHedgeDraft.setState({ hover })
      },
      onLeave: () => useHedgeDraft.setState({ hover: null }),
      onClick: (point, event) => addPoint(snapHedgeDraftPoint(point, event.altKey)),
    })
    // A view change (2D, split) leaves no ground point under the pointer, as Tree and Rock do.
    const stopViewWatch = useEditor.subscribe((state, before) => {
      if (visibleScene(state) === visibleScene(before)) return
      clearGroundGridCursor()
      useHedgeDraft.setState({ hover: null })
    })
    return () => {
      uninstall()
      clearGroundGridCursor()
      stopViewWatch()
    }
  }, [
    addPoint,
    context.isCameraDragging,
    navigationAllows,
    context.sceneApi,
    context.activeLevelId,
    camera,
    canvas,
  ])
  const points = useHedgeDraft((draft) => draft.points)
  const hover = useHedgeDraft((draft) => draft.hover)
  const ground = resolveSiteGround(frame?.site.id, context.sceneApi.nodes())
  const first = points[0]
  // ToolManager mounts under the building; a Site-space guide must not inherit its transform.
  return createPortal(
    <group userData={{ pascalExport: 'strip' }}>
      <GardenDraftPreview
        closed={false}
        ground={ground}
        hover={hover}
        invalid={!!error}
        lift={0.05}
        points={points}
        volume={HEDGE_DRAFT_VOLUME}
      />
      {error && first && (
        <Html
          position={[first[0], ground.heightAt(first[0], first[1]) + 0.05, first[1]]}
          style={{ pointerEvents: 'none', width: 260 }}
        >
          <p className="rounded-lg bg-background p-2 text-xs text-foreground" role="status">
            {error}
          </p>
        </Html>
      )}
    </group>,
    scene,
  )
}
