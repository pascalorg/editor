'use client'

import { type Ring, type SiteNode, terrainFieldOf, useDrawnTerrain } from '@pascal-app/core'
import { SITE_GROUND } from '@pascal-app/viewer'
import { useEffect, useMemo, useRef } from 'react'
import type { Material } from 'three'
import { GroundVeil } from './ground-veil'
import { lotMaskedMaterial } from './lot-mask'
import { skirtRing } from './terrain-geometry'
import {
  applyTerrainPatch,
  createTerrainGeometry,
  disposeTerrainGeometry,
  needsRebuild,
  type TerrainGeometry,
} from './terrain-mesh'

/**
 * Renders the site's sculpted ground.
 *
 * Mounted by `SiteRenderer` only when the site has terrain (or a stroke is in
 * flight), so a scene that never touched terrain mounts nothing at all and pays
 * nothing.
 *
 * Two things here are load-bearing and easy to get wrong:
 *
 * - **The geometry is a ref, not React state.** A sculpt stroke pushes dozens of
 *   patches a second; routing each through a re-render would rebuild the
 *   `BufferGeometry` object identity every dab and throw away the partial-upload
 *   win entirely. The component subscribes to the *patch*, mutates the buffers in
 *   place, and never re-renders during a stroke.
 * - **It stays on the default `SCENE_LAYER`.** This is real, visible,
 *   shadow-receiving geometry — not an overlay. Overlay/hit-area meshes must use
 *   the editor layer, but moving actual scene geometry there would exclude it from
 *   the MRT depth/normal pass and break the screen-space ink against it.
 */
export const TerrainRenderer = ({
  material,
  veil,
  site,
  holes,
  polygon,
  showSkirt = true,
}: {
  /** Owned by `SiteRenderer` so the ground material stays defined in one place. */
  material: Material
  /** The veil drawn in the ground's place over a level below grade, owned there too. */
  veil: Material
  site: SiteNode
  holes: Ring[]
  /**
   * The lot's property line (live while it is being edited). With one, the
   * ground is the lot alone — cut to the line, closed by a skirt down to a flat
   * base — rather than the field's padded box.
   */
  polygon?: ReadonlyArray<readonly [number, number]> | null
  /** False where the landscape round the lot carries on from its edge: there is no side to close. */
  showSkirt?: boolean
}) => {
  const targetRef = useRef<TerrainGeometry | null>(null)

  // Persisted terrain only — the live stroke is applied imperatively below, so a
  // dab never triggers a React render.
  const persistedField = useMemo(
    () => terrainFieldOf({ id: site.id, terrain: site.terrain }),
    [site.id, site.terrain],
  )

  const target = useMemo(() => {
    const field = useDrawnTerrain.getState().fieldOf(site.id) ?? persistedField
    if (!field) return null
    const ring = polygon && polygon.length >= 3 ? skirtRing(field, polygon) : null
    return createTerrainGeometry(field, holes, ring && ring.length >= 6 ? ring : null)
  }, [persistedField, site.id, holes, polygon])

  // The surface (and the cut edges round recessed slabs) stop at the property
  // line; the skirt keeps the plain material — it *is* the line.
  const surfaceMaterial = useMemo(
    () => (polygon && polygon.length >= 3 ? lotMaskedMaterial(material, polygon) : material),
    [material, polygon],
  )
  useEffect(
    () => () => {
      if (surfaceMaterial !== material) surfaceMaterial.dispose()
    },
    [surfaceMaterial, material],
  )
  const surfaceVeil = useMemo(
    () => (polygon && polygon.length >= 3 ? lotMaskedMaterial(veil, polygon) : veil),
    [veil, polygon],
  )
  useEffect(
    () => () => {
      if (surfaceVeil !== veil) surfaceVeil.dispose()
    },
    [surfaceVeil, veil],
  )

  targetRef.current = target
  useEffect(
    () => () => {
      if (target) disposeTerrainGeometry(target)
    },
    [target],
  )

  // Imperative subscription rather than a selector hook: the point is to react to
  // a dab *without* re-rendering. Zustand's subscribe gives the previous state
  // too, so a patch is only uploaded once even if an unrelated store update
  // notifies.
  useEffect(() => {
    let lastPatch = useDrawnTerrain.getState().strokeOf(site.id)?.lastPatch ?? null
    return useDrawnTerrain.subscribe((state) => {
      const stroke = state.strokes.get(site.id)
      const current = targetRef.current
      if (!(stroke && current)) {
        lastPatch = null
        return
      }
      if (!stroke.lastPatch || stroke.lastPatch === lastPatch) return
      lastPatch = stroke.lastPatch
      // A resized field cannot be patched — the vertex count changed. That only
      // happens on import, never mid-stroke, so bail and let the persisted-field
      // rebuild handle it rather than silently corrupting the buffers.
      if (needsRebuild(current, stroke.field)) return
      applyTerrainPatch(current, stroke.field, stroke.lastPatch)
    })
  }, [site.id])

  if (!target) return null

  return (
    <>
      <mesh
        castShadow
        geometry={target.geometry}
        material={surfaceMaterial}
        receiveShadow
        userData={{ [SITE_GROUND]: 'solid' }}
      />
      <GroundVeil geometry={target.geometry} material={surfaceVeil} />
      {target.holeBoundary && (
        <>
          <mesh
            castShadow
            geometry={target.holeBoundary.geometry}
            material={surfaceMaterial}
            receiveShadow
            userData={{ [SITE_GROUND]: 'solid' }}
          />
          <GroundVeil geometry={target.holeBoundary.geometry} material={surfaceVeil} />
        </>
      )}
      {/*
        The edge curtain — along the property line when there is one, from the
        ground down to the block's flat base. Not `castShadow`: it hangs below the
        ground it closes, so it would cast a rim of shade onto the horizon disc all
        round the lot. `receiveShadow` for the same reason the surface has it — a raised edge
        is lit ground that a building next to it should darken.
      */}
      {showSkirt && (
        <>
          <mesh
            geometry={target.skirt.geometry}
            material={material}
            receiveShadow
            userData={{ [SITE_GROUND]: 'solid' }}
          />
          <GroundVeil geometry={target.skirt.geometry} material={veil} />
        </>
      )}
    </>
  )
}

export default TerrainRenderer
