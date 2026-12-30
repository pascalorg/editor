/**
 * What the viewer is told about rebuilding a lawn while it is painted (the lawn's `geometryKey`).
 * A hand stroke publishes the lawn it proposes on every pointer sample, and each one used to
 * rebuild the whole lawn. A mounted lawn now redraws the touched chunks itself
 * (`stroke-chunks.ts`) and the viewer keeps its build, through the stroke and after an exact
 * release. Where no mounted build can be redrawn, whole rebuilds are spaced: at most every
 * `LAWN_STROKE_REBUILD_MS`, and never more than `LAWN_STROKE_REBUILD_SHARE` of the time. The same
 * spacing paces the whole-lawn flower rebuilds. A cancel and every other change rebuild at once.
 */
import {
  type LawnNode,
  lawnChunkContext,
  useDrawnOverrides,
  useDrawnTerrain,
  useDrawnTransforms,
  useScene,
} from '@pascal-app/core'

export const LAWN_STROKE_REBUILD_MS = 120
export const LAWN_STROKE_REBUILD_SHARE = 0.2

type Stroke = { key?: string; at: number; cost: number; chunked: boolean }
const strokes = new Map<string, Stroke>()
const issued = new Map<string, string>()
const exact = new Map<string, unknown>()
let builds = 0
/** Strokes begun on each lawn. A stroke redraws the mounted build in place, so the key moves on. */
const begun = new Map<string, number>()
const terrainIds = new WeakMap<object, number>()
let terrains = 0

const spacing = (stroke: Stroke) =>
  Math.max(LAWN_STROKE_REBUILD_MS, stroke.cost / LAWN_STROKE_REBUILD_SHARE)

export function beginLawnStroke(id: string): void {
  strokes.set(id, { at: 0, cost: 0, chunked: false })
  begun.set(id, (begun.get(id) ?? 0) + 1)
  // A build kept from an earlier release is kept again only if this stroke is released too:
  // a cancel or a refusal must rebuild.
  exact.delete(id)
}

export function endLawnStroke(id: string): void {
  strokes.delete(id)
}

export function lawnStrokeInProgress(id: string): boolean {
  return strokes.has(id)
}

export function lawnStrokesInProgress(): string[] {
  return [...strokes.keys()]
}

/**
 * The mounted lawn redraws this stroke chunk by chunk (`stroke-chunks.ts`), so the viewer keeps
 * the build it has until the stroke ends. Without it the spaced whole rebuilds below apply.
 */
export function setLawnStrokeChunked(id: string, chunked: boolean): void {
  const stroke = strokes.get(id)
  if (stroke) stroke.chunked = chunked
}

/**
 * A released stroke left the mounted lawn, chunk by chunk, exactly as a full build of this scene
 * would make it: the viewer keeps that build until the scene changes again.
 */
export function keepLawnBuildFor(id: string, scene: unknown): void {
  exact.set(id, scene)
}

/** What the lawn's last full build cost; a slower lawn spaces its stroke rebuilds further apart. */
export function noteLawnBuild(id: string, ms: number): void {
  const stroke = strokes.get(id)
  if (stroke) stroke.cost = ms
}

/** How long after a sample the lawn is certain to accept a rebuild again. */
export function lawnStrokeCatchUpMs(id: string): number {
  const stroke = strokes.get(id)
  return stroke ? spacing(stroke) : 0
}

/** Whether anything is shown otherwise than it is saved: a build then reads the preview. */
function previewing(): boolean {
  const terrain = useDrawnTerrain.getState()
  return (
    useDrawnOverrides.getState().overrides.size > 0 ||
    useDrawnTransforms.getState().transforms.size > 0 ||
    terrain.strokes.size > 0 ||
    terrain.remoteStrokes.size > 0 ||
    !!useScene.document.transient.shown().added
  )
}

/**
 * Everything a build of the saved scene reads (`planLawn`): the lawn's
 * own fields, the ground left to it by the property, buildings, paving and beds, and the terrain.
 * Moving a sofa or renaming a room marks the lawn stale but changes none of these. The count of
 * strokes begun is part of it because a stroke repaints the mounted build in place: a cancelled
 * or undone stroke has the old contents again but must still rebuild.
 */
function savedLawnKey(node: LawnNode): string | null {
  if (previewing()) return null
  const { nodes } = useScene.getState()
  try {
    const { polygons } = lawnChunkContext(node, nodes)
    const site = node.parentId ? nodes[node.parentId] : undefined
    const terrain = site?.type === 'site' ? site.terrain : undefined
    let terrainId = 0
    if (terrain) {
      terrainId = terrainIds.get(terrain) ?? ++terrains
      terrainIds.set(terrain, terrainId)
    }
    const { name: _name, metadata: _metadata, ...own } = node
    return `lawn-saved-${begun.get(node.id) ?? 0}-${terrainId}-${JSON.stringify([own, polygons])}`
  } catch {
    // The build reports what is wrong with the lawn.
    return null
  }
}

/**
 * The lawn's `geometryKey`: the viewer keeps the current build while the key is unchanged. A saved
 * lawn is keyed by its inputs (`savedLawnKey`). While anything is previewed every call gets a new
 * key and rebuilds, except the samples of one stroke that fall inside its spacing.
 */
export function lawnGeometryKey(node: LawnNode, now = performance.now()): string {
  const stroke = strokes.get(node.id)
  const held = issued.get(node.id)
  if (stroke?.chunked && held !== undefined) return held
  if (exact.has(node.id)) {
    if (
      !stroke &&
      held !== undefined &&
      exact.get(node.id) === useScene.getState().nodes &&
      !useDrawnOverrides.getState().overrides.has(node.id)
    )
      return held
    exact.delete(node.id)
  }
  if (stroke?.key !== undefined && now - stroke.at < spacing(stroke)) return stroke.key
  const key = (!stroke && savedLawnKey(node)) || `lawn-build-${++builds}`
  issued.set(node.id, key)
  if (stroke) {
    stroke.key = key
    stroke.at = now
  }
  return key
}
