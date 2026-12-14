'use client'

import { HedgeNode, resolveSiteGround } from '@pascal-app/core'
import {
  clearGroundGridCursor,
  EDITOR_LAYER,
  useEditor,
  useRegistryToolContext,
  visibleScene,
} from '@pascal-app/editor'
import { Html } from '@react-three/drei'
import { createPortal, useThree } from '@react-three/fiber'
import { useCallback, useEffect } from 'react'
import { MeshBasicMaterial, RingGeometry } from 'three'
import { GardenDraftPreview } from '../shared/garden-draft-preview'
import { siteFrame } from '../shared/site-frame'
import { useSiteGroundNavigationGuard } from '../shared/site-ground-navigation'
import { installSiteGroundInput, publishSiteGroundGrid } from '../shared/site-pointer-ground'
import { resolveHedgeDraftPoint, useHedgeDraft, useHedgeDraftController } from './draft'

/** What a click-drawn hedge is planted with: the schema's own width and height. */
const HEDGE_DRAFT_VOLUME = {
  width: HedgeNode.shape.width.parse(undefined),
  height: HedgeNode.shape.height.parse(undefined),
}
/** The ring round a hedge end the pointer has snapped onto: the green of the fence's end ring. */
const END_RING = new RingGeometry(0.085, 0.13, 32)
const END_RING_MATERIAL = new MeshBasicMaterial({
  color: '#22c55e',
  depthTest: false,
  depthWrite: false,
})
const NO_RAYCAST = () => {}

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
        const { point: hover, end } = resolveHedgeDraftPoint(
          context.sceneApi.nodes(),
          point,
          event.altKey,
        )
        publishSiteGroundGrid(hover, frame().ground)
        useHedgeDraft.setState({ hover, end: end?.point ?? null })
      },
      onLeave: () => useHedgeDraft.setState({ hover: null, end: null }),
      onClick: (point, event) => {
        const { point: at, end } = resolveHedgeDraftPoint(
          context.sceneApi.nodes(),
          point,
          event.altKey,
        )
        addPoint(at, end)
      },
    })
    // A view change (2D, split) leaves no ground point under the pointer, as Tree and Rock do.
    const stopViewWatch = useEditor.subscribe((state, before) => {
      if (visibleScene(state) === visibleScene(before)) return
      clearGroundGridCursor()
      useHedgeDraft.setState({ hover: null, end: null })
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
  const end = useHedgeDraft((draft) => draft.end)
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
      {end && (
        // The ring's shape and colour are shared and outlive this mesh: R3F must not dispose them.
        <mesh
          dispose={null}
          geometry={END_RING}
          layers={EDITOR_LAYER}
          material={END_RING_MATERIAL}
          position={[end[0], ground.heightAt(end[0], end[1]) + 0.06, end[1]]}
          raycast={NO_RAYCAST}
          renderOrder={3}
          rotation={[-Math.PI / 2, 0, 0]}
        />
      )}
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
