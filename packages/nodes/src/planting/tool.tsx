'use client'

import { resolveSiteGround } from '@pascal-app/core'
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
import { snapPlantingDraftPoint, usePlantingDraft, usePlantingDraftController } from './draft'

export default function PlantingTool() {
  const context = useRegistryToolContext()
  const navigationAllows = useSiteGroundNavigationGuard()
  const scene = useThree((state) => state.scene)
  const camera = useThree((state) => state.camera)
  const canvas = useThree((state) => state.gl.domElement)
  const frame = siteFrame(context.sceneApi, context.activeLevelId)
  const finishTool = useCallback(() => useEditor.getState().setTool(null), [])
  const { addPoint, finish, error } = usePlantingDraftController({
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
        const hover = snapPlantingDraftPoint(point, event.altKey)
        publishSiteGroundGrid(hover, frame().ground)
        usePlantingDraft.setState({ hover })
      },
      onLeave: () => usePlantingDraft.setState({ hover: null }),
      onClick: (point, event) => addPoint(snapPlantingDraftPoint(point, event.altKey)),
      // The double-click's second click adds no point; the outline closes.
      onDoubleClick: () => finish(),
    })
    // A view change (2D, split) leaves no ground point under the pointer, as Tree and Rock do.
    const stopViewWatch = useEditor.subscribe((state, before) => {
      if (visibleScene(state) === visibleScene(before)) return
      clearGroundGridCursor()
      usePlantingDraft.setState({ hover: null })
    })
    return () => {
      uninstall()
      clearGroundGridCursor()
      stopViewWatch()
    }
  }, [
    addPoint,
    finish,
    context.isCameraDragging,
    navigationAllows,
    context.sceneApi,
    context.activeLevelId,
    camera,
    canvas,
  ])
  const points = usePlantingDraft((draft) => draft.points)
  const hover = usePlantingDraft((draft) => draft.hover)
  const ground = resolveSiteGround(frame?.site.id, context.sceneApi.nodes())
  const first = points[0]
  // ToolManager mounts under the active building; the Site-space guide must not inherit it.
  return createPortal(
    <group userData={{ pascalExport: 'strip' }}>
      <GardenDraftPreview
        closed
        ground={ground}
        hover={hover}
        invalid={!!error}
        lift={0.05}
        points={points}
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
