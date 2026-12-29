import {
  advanceStroke,
  applyHeightPatch,
  beginStroke,
  detachStrokeAnchor,
  type HeightPatch,
  minBrushRadius,
  type SiteNode,
  type TerrainField,
  type TerrainStroke,
  useScene,
} from '@pascal-app/core'
import type { BrushConsumer } from '../../../lib/brush-gesture'
import { sculptGroundOf } from '../../../lib/sculpt-ground'
import { sfxEmitter } from '../../../lib/sfx-bus'
import { clipTerrainPatchToSite, resolveFlattenTarget } from '../../../lib/terrain-sculpt'
import useEditor from '../../../store/use-editor'

export type TerrainBrushState = {
  siteId: SiteNode['id']
  /** The stored ground the stroke started from; any other change makes it stale. */
  source: unknown
  stroke: TerrainStroke
  /** The running result the mesh shows. `stroke.snapshot` stays the pointer-down field. */
  field: TerrainField
  lastPatch: HeightPatch | null
}

const groundOf = (site: SiteNode) => sculptGroundOf(site, useScene.getState().nodes)

/**
 * Terrain dabs on the shared brush gesture. The raycast surface is the frozen
 * pointer-down snapshot, dabs land live in the raster preview, and the release
 * writes the quantised field once.
 */
export function terrainBrushConsumer(
  /** The live site being sculpted, read from the scene store. */
  site: () => SiteNode | null,
): BrushConsumer<TerrainBrushState, [number, number]> {
  return {
    kind: 'terrain-brush',
    scope: 'sculpting',
    start(point) {
      const target = site()
      if (!target) return null
      const ground = groundOf(target)
      if (ground.tooLarge) return null
      const field = ground.field()
      const editor = useEditor.getState()
      // Eyedropper: sampling is the whole gesture, so it never deposits a dab.
      if (editor.terrainSampling) {
        editor.setTerrainFlattenTarget(resolveFlattenTarget(field, null, ...point))
        return null
      }
      // The stored default radius can resolve to no samples on a coarse field.
      const stroke = beginStroke({
        field,
        verb: editor.terrainVerb,
        settings: {
          ...editor.terrainBrush,
          radius: Math.max(editor.terrainBrush.radius, minBrushRadius(field)),
        },
        target:
          editor.terrainVerb === 'flatten'
            ? resolveFlattenTarget(field, editor.terrainFlattenTarget, ...point)
            : undefined,
      })
      sfxEmitter.emit('sfx:terrain-sculpt-start', editor.terrainVerb)
      return { siteId: target.id, source: ground.source, stroke, field, lastPatch: null }
    },
    sample(state, [x, z]) {
      const live = site()
      if (!live || live.id !== state.siteId) return 'skip'
      const patch = advanceStroke(state.stroke, x, z)
      if (!patch) return 'skip'
      const clipped = clipTerrainPatchToSite(state.field, patch, live)
      state.field = applyHeightPatch(state.field, clipped)
      state.lastPatch = clipped
      return 'apply'
    },
    preview: (state) => ({
      terrain: {
        [state.siteId]: {
          snapshot: state.stroke.snapshot,
          field: state.field,
          lastPatch: state.lastPatch,
        },
      },
    }),
    // Dab spacing is an arc length: without dropping the anchor the next dab would
    // bridge from the pre-zoom centre and paint the whole smear in one call.
    cameraMoved: (state) => detachStrokeAnchor(state.stroke),
    stale(state) {
      const live = site()
      return live?.id !== state.siteId || groundOf(live).source !== state.source
    },
    commit(state, tx) {
      const live = site()
      if (live) groundOf(live).write(tx, state.stroke.snapshot, state.field)
    },
    end: () => sfxEmitter.emit('sfx:terrain-sculpt-stop'),
  }
}
