'use client'

import { resolveSiteGround } from '@pascal-app/core'
import {
  clearGroundGridCursor,
  useEditor,
  useRegistryToolContext,
  visibleScene,
} from '@pascal-app/editor'
import { createPortal, useThree } from '@react-three/fiber'
import { useEffect, useMemo, useState } from 'react'
import type { Mesh } from 'three'
import { GardenGhost, GardenToolTarget } from '../shared/garden-draft-preview'
import { applyGhost } from '../shared/ghost-materials'
import { siteFrame } from '../shared/site-frame'
import { useSiteGroundNavigationGuard } from '../shared/site-ground-navigation'
import { installSiteGroundInput, publishSiteGroundGrid } from '../shared/site-pointer-ground'
import { buildRockGeometry } from './geometry'
import {
  drawRockSeed,
  ownsRockPlacement,
  placeRock,
  previewRock,
  snapRockPlacementPoint,
} from './placement'
import { useRockPlacementScope } from './placement-scope'

/** Point placement has no persisted draft; the panel edits the rock after its single commit. */
export default function RockTool() {
  useRockPlacementScope()
  const { sceneApi, activeLevelId, selectNode, isCameraDragging } = useRegistryToolContext()
  const navigationAllows = useSiteGroundNavigationGuard()
  const scene = useThree((state) => state.scene)
  const camera = useThree((state) => state.camera)
  const canvas = useThree((state) => state.gl.domElement)
  const [target, setTarget] = useState<[number, number] | null>(null)
  // The rock a click sets is the one shown: drawn once, when the tool is taken.
  const [seed] = useState(drawRockSeed)
  const siteId = siteFrame(sceneApi, activeLevelId)?.site.id
  const ghost = useMemo(() => {
    const rock = previewRock(sceneApi.nodes(), siteId, seed)
    if (!rock) return null
    // Without its Site the rock is built around the origin on the datum: the tool moves it.
    const root = buildRockGeometry({ ...rock, parentId: null })
    // The editor's ghost treatment; green, as a rock is refused at no ground point.
    return { root, release: applyGhost(root, { valid: true }) }
  }, [sceneApi, siteId, seed])
  useEffect(
    () => () => {
      ghost?.release()
      ghost?.root.traverse((object) => (object as Mesh).geometry?.dispose())
    },
    [ghost],
  )
  useEffect(() => {
    const frame = () => {
      const site = siteFrame(sceneApi, activeLevelId)?.site ?? null
      return { site, ground: resolveSiteGround(site?.id, sceneApi.nodes()) }
    }
    const uninstall = installSiteGroundInput({
      canvas,
      camera,
      frame,
      owns: (event) =>
        ownsRockPlacement('3d', event.target) && !isCameraDragging() && navigationAllows(event),
      onMove: (point, event) => {
        // The target stands where a click would set the rock, snapping included.
        const landing = snapRockPlacementPoint(point, event.altKey)
        publishSiteGroundGrid(landing, frame().ground)
        setTarget((current) =>
          current && current[0] === landing[0] && current[1] === landing[1] ? current : landing,
        )
      },
      onLeave: () => setTarget(null),
      onClick: (point, event) => {
        const at = snapRockPlacementPoint(point, event.altKey)
        if (placeRock(sceneApi, at, selectNode, frame().site?.id, undefined, seed)) {
          // The rock stands; its ghost and target go.
          setTarget(null)
          useEditor.getState().setTool(null)
          useEditor.getState().setMode('select')
        }
      },
    })
    const stopViewWatch = useEditor.subscribe((state, before) => {
      if (visibleScene(state) === visibleScene(before)) return
      clearGroundGridCursor()
      setTarget(null)
    })
    return () => {
      uninstall()
      clearGroundGridCursor()
      stopViewWatch()
    }
  }, [
    sceneApi,
    activeLevelId,
    selectNode,
    isCameraDragging,
    navigationAllows,
    camera,
    canvas,
    seed,
  ])
  const ground = resolveSiteGround(siteId, sceneApi.nodes())
  // ToolManager mounts under the active building; the Site-space target must not inherit it.
  return createPortal(
    <group userData={{ pascalExport: 'strip' }}>
      <GardenToolTarget at={target} ground={ground} />
      <GardenGhost at={target} ground={ground} object={ghost?.root ?? null} />
    </group>,
    scene,
  )
}
