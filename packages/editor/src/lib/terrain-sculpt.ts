// Sculpt-mode helpers that are pure enough to test without a canvas: sizing the
// field to a site, resolving the flatten target, and the commit.
//
// The tool component owns pointer plumbing; everything here is a function of
// data, which is what lets the interesting decisions (grid extent, undo
// granularity, when a stroke is worth persisting) be asserted in unit tests
// instead of e2e.

import {
  type BrushSettings,
  DEFAULT_TERRAIN_SPACING,
  fieldExtentForSite,
  type HeightPatch,
  minBrushRadius,
  nodeAt,
  pointInPolygon2D,
  quantize,
  runAsSingleSceneHistoryStep,
  type SiteNode,
  sampleTarget,
  type TerrainField,
  type TerrainVerb,
  useLiveTerrain,
  useScene,
} from '@pascal-app/core'
import { selectSceneRoot } from '@pascal-app/core/site-placement'
import { sculptGroundOf } from './sculpt-ground'

export { fieldExtentForSite }

/** The lot's ground as the brush, the panel and the lot-wide actions all sculpt it. */
const groundOf = (site: SiteNode) => sculptGroundOf(site, useScene.getState().nodes)

/** The field a sculpt stroke on `site` starts from. */
export function sculptFieldForSite(site: SiteNode): TerrainField {
  return groundOf(site).field()
}

/** {@link sculptFieldForSite}, or null where the brush cannot work the lot. */
export function brushFieldForSite(site: SiteNode): TerrainField | null {
  const ground = groundOf(site)
  return ground.tooLarge ? null : ground.field()
}

/** Whether an XZ point belongs to the editable property footprint. */
export function terrainPointInsideSite(
  site: Pick<SiteNode, 'polygon'>,
  x: number,
  z: number,
): boolean {
  const polygon = site.polygon?.points ?? []
  return polygon.length >= 3 && pointInPolygon2D([x, z], polygon, { includeBoundary: true })
}

/**
 * Keep a rectangular brush patch inside the property footprint.
 *
 * The heightfield stays padded and square for compact storage and predictable
 * partial uploads, but that implementation extent is not editable land. Samples
 * outside the polygon retain their current values even when a brush overlaps the
 * property line.
 */
export function clipTerrainPatchToSite(
  field: TerrainField,
  patch: HeightPatch,
  site: Pick<SiteNode, 'polygon'>,
): HeightPatch {
  let heights: Int16Array | null = null

  for (let row = 0; row < patch.rows; row += 1) {
    for (let col = 0; col < patch.cols; col += 1) {
      const fieldCol = patch.col0 + col
      const fieldRow = patch.row0 + row
      const x = field.origin[0] + fieldCol * field.spacing
      const z = field.origin[1] + fieldRow * field.spacing
      if (terrainPointInsideSite(site, x, z)) continue

      const patchIndex = row * patch.cols + col
      const previous = field.heights[fieldRow * field.cols + fieldCol] ?? 0
      if ((patch.heights[patchIndex] ?? 0) === previous) continue
      heights ??= patch.heights.slice()
      heights[patchIndex] = previous
    }
  }

  return heights ? { ...patch, heights } : patch
}

/**
 * The site node the sculpt tool acts on, read straight from the scene.
 *
 * The tool and panel get this from a subscribed selector; the keyboard handler
 * cannot, because it is one imperative listener rather than a component.
 */
export function activeSiteNode(): SiteNode | null {
  return selectSceneRoot(useScene.document.byKind('site'), useScene.getState().rootNodeIds)
}

/**
 * Largest brush radius offered, in metres.
 *
 * A taste call, unlike the minimum: 20 m covers a building pad in one pass and is
 * about where a bigger brush stops being aimable and starts being `flattenSite`.
 */
export const MAX_BRUSH_RADIUS = 20

/**
 * The legal brush-radius range for `site`, low end first.
 *
 * Exists because two controls set this value — the panel's Size slider and the
 * `[`/`]` keys — and both used to carry their own hardcoded `0.5`/`20`, with a
 * comment in the keyboard handler asserting they matched. They did, but nothing
 * held them to it, and the shared minimum was wrong anyway: it was a flat 0.5 m
 * while the real floor scales with the field's spacing, which
 * `fieldExtentForSite` stretches on large lots. Below that floor a drag paints
 * nothing at all (see `MIN_BRUSH_RADIUS_IN_SPACINGS`).
 *
 * The max is clamped to stay above the min so the range never inverts on a lot
 * big enough that the minimum passes 20 m — the brush ends up pinned to one
 * usable size, which is honest, rather than to an empty range.
 */
export function brushRadiusRange(site: SiteNode | null | undefined): [number, number] {
  const spacing = site ? groundOf(site).spacing : DEFAULT_TERRAIN_SPACING
  const min = minBrushRadius({ spacing })
  return [min, Math.max(min, MAX_BRUSH_RADIUS)]
}

/** `radius` clamped into `brushRadiusRange(site)`. */
export function clampBrushRadius(site: SiteNode | null | undefined, radius: number): number {
  const [min, max] = brushRadiusRange(site)
  return Math.min(max, Math.max(min, radius))
}

/**
 * The absolute height a `flatten` stroke aims at.
 *
 * `null` target means the user never picked one, so the first click samples the
 * ground under the cursor — flatten stays usable without ever opening a number
 * field, and "flatten this pad to match that corner" is a two-step gesture.
 */
export function resolveFlattenTarget(
  field: TerrainField,
  explicitTarget: number | null,
  x: number,
  z: number,
): number {
  return explicitTarget ?? sampleTarget(field, x, z)
}

export type SculptCommit = {
  verb: TerrainVerb
  settings: BrushSettings
}

/**
 * Drop any stroke in flight on `site` before a write that replaces the whole field.
 *
 * Every reader prefers the live stroke over the persisted terrain (that is what
 * makes a drag consistent), so a lot-wide write landing *under* a live stroke is
 * invisible: the ground keeps showing the stroke, and the stroke's own commit —
 * computed from a snapshot taken before the write — then overwrites it. The user
 * sees a button that did nothing, with no error and nothing in history to undo.
 *
 * Reachable because the brush and these controls are usable at the same moment.
 * On touch it takes no timing at all: one finger holds a stroke while the other
 * taps the panel. With a mouse a stroke stays live across a wheel zoom's 500 ms
 * `cameraDragging` window, and a held pointer that leaves the canvas keeps its
 * capture until release.
 *
 * Abandoning rather than committing first: the pending dabs are the thing the
 * user is replacing, so keeping them would mean "level the lot, except where I
 * happened to be mid-drag". Ending the live stroke without committing reverts it
 * exactly, the same as Escape.
 */
function abandonLiveStroke(site: Pick<SiteNode, 'id'>): void {
  useLiveTerrain.getState().end(site.id)
}

/**
 * Flatten the whole site to one height in a single step.
 *
 * The brush cannot do this well and should not have to: covering a lot with dabs
 * is dozens of strokes, and any sample the brush misses leaves a ridge that is
 * invisible until a slab lands on it.
 */
export function flattenSite(site: SiteNode, metres: number): void {
  abandonLiveStroke(site)
  const ground = groundOf(site)
  if (ground.tooLarge) return
  const field = ground.field()
  const heights = ground.level(field, quantize(field, metres))
  commitStroke(site.id, { ...field, heights }, field)
}

/**
 * Drop a site's sculpting entirely, back to the ground under it.
 *
 * Distinct from flattening to 0: this removes the sculpted samples, so the scene
 * returns to the exact state it had before terrain was ever touched rather than
 * carrying a field of zeroes. Undo-able like any other sculpt.
 */
export function resetSiteTerrain(site: SiteNode): void {
  // Before the guard, not after: a stroke on a site that has no
  // persisted terrain yet is exactly the case that reaches the early return, and
  // leaving it live would keep showing sculpted ground the scene graph has none of.
  abandonLiveStroke(site)
  const ground = groundOf(site)
  if (!ground.sculpted) return
  runAsSingleSceneHistoryStep(useScene, () => ground.clear(useScene.getState()))
}

/**
 * Persist a finished stroke as exactly one undo step.
 *
 * `runAsSingleSceneHistoryStep` collapses the write, which matters because a
 * stroke is one user action even though it produced dozens of dabs — without it,
 * undo would walk back through the stroke dab by dab, which is both surprising
 * and unbounded in length.
 *
 * `before` is the field the stroke started from: tiled ground stores only what moved.
 */
export function commitStroke(
  siteId: SiteNode['id'],
  field: TerrainField,
  before?: TerrainField,
): void {
  const site = nodeAt(useScene.getState().nodes, siteId, 'site')
  if (!site) return
  const ground = groundOf(site)
  const from = before ?? ground.field()
  runAsSingleSceneHistoryStep(useScene, () => ground.write(useScene.getState(), from, field))
}
