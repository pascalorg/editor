'use client'

import {
  raycastTerrain,
  type SiteNode,
  type TerrainField,
  useNodesOfKind,
  useScene,
} from '@pascal-app/core'
import { selectSceneRoot } from '@pascal-app/core/site-placement'
import { useThree } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import { Raycaster, Vector2 } from 'three'
import { createBrushGesture, installBrushInput } from '../../../lib/brush-gesture'
import { brushFieldForSite, terrainPointInsideSite } from '../../../lib/terrain-sculpt'
import useEditor from '../../../store/use-editor'
import { isBoxSelectPointerSuppressed } from '../select/box-select-state'
import { terrainBrushConsumer } from './terrain-brush'
import { TerrainBrushCursor, type TerrainBrushFocus } from './terrain-brush-cursor'
import { TerrainSculptGrid } from './terrain-sculpt-grid'

/**
 * The sculpt tool: pointer motion → terrain, while `mode === 'terrain-sculpt'`.
 *
 * Pointer handling is DOM-level on the canvas rather than R3F mesh events, for
 * the same reason `useGridEvents` is: a mesh handler can be swallowed by any
 * geometry that calls `stopPropagation`, and the ground is precisely the surface
 * that everything else sits on top of.
 *
 * It is a *mode*, so it is mutually exclusive with select/build/delete/paint, and
 * the mode holds the `sculpting` scope so other handles stay stepped back between
 * dabs. The stroke itself runs on the shared brush gesture: one owning pointer, a
 * second finger abandons (pinch), camera drags skip dabs, Escape, blur, lost
 * capture and pointer cancel abandon, and the release commits one undo step.
 */
export const TerrainSculptTool: React.FC = () => {
  const { camera, gl } = useThree()
  const brushFocusRef = useRef<TerrainBrushFocus | null>(null)
  const sites = useNodesOfKind('site')
  const rootNodeIds = useScene((state) => (sites.length > 1 ? state.rootNodeIds : null))
  const site = selectSceneRoot(sites, rootNodeIds)
  // Read by the listeners, so a site edit does not re-attach them mid-stroke.
  const latest = useRef(site)
  latest.current = site

  useEffect(() => {
    const canvas = gl.domElement
    const raycaster = new Raycaster()
    const pointer = new Vector2()
    /**
     * Where the pointer meets the ground. A live stroke aims at the field it
     * started on: aiming at the sculpted field would make the cursor climb the
     * hill it is building.
     */
    const groundPoint = (event: PointerEvent, field: TerrainField): [number, number] | null => {
      const rect = canvas.getBoundingClientRect()
      pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1
      pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1
      raycaster.setFromCamera(pointer, camera)
      const { origin, direction } = raycaster.ray
      const hit = raycastTerrain(
        field,
        [origin.x, origin.y, origin.z],
        [direction.x, direction.y, direction.z],
      )
      const target = latest.current
      return hit && target && terrainPointInsideSite(target, hit.x, hit.z) ? [hit.x, hit.z] : null
    }
    // The scene's copy, not the rendered one: a concurrent edit must make the stroke stale at once.
    const liveSite = () => {
      const id = latest.current?.id
      return id ? ((useScene.getState().nodes[id] as SiteNode | undefined) ?? null) : null
    }
    const gesture = createBrushGesture(terrainBrushConsumer(liveSite))
    return installBrushInput({
      element: canvas,
      gesture,
      point: (event, state) => {
        const target = latest.current
        if (!target) return null
        const field = state ? state.stroke.snapshot : brushFieldForSite(target)
        return field && groundPoint(event, field)
      },
      // Polygon handles on this canvas mark their presses first, so a corner press
      // switches to boundary editing without also depositing a dab.
      ignorePress: (event) =>
        useEditor.getState().mode !== 'terrain-sculpt' || isBoxSelectPointerSuppressed(event),
    })
  }, [camera, gl])

  if (!site) return null

  return (
    <>
      <TerrainSculptGrid focusRef={brushFocusRef} site={site} />
      <TerrainBrushCursor focusRef={brushFocusRef} site={site} />
    </>
  )
}

export default TerrainSculptTool
