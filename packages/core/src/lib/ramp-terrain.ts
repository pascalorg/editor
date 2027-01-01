import { applySceneChanges, mergeSceneChanges } from '../agent-operations/apply-changes'
import type { SceneChanges, SceneNodes } from '../agent-operations/types'
import { refuse } from '../agent-tools/refusal'
import { queryNodes } from '../runtime/node-queries'
import { type AnyNode, RampNode, type SiteNode } from '../schema'
import { nodeAt } from './node-lookup'
import { polygonsOverlap } from './polygon-relations'
import {
  rampBounds,
  rampHeightAt,
  rampLength,
  rampOffsetPoint,
  rampProjectPoint,
  rampStations,
} from './ramp'
import {
  applyHeightPatch,
  createTerrainField,
  DEFAULT_TERRAIN_SPACING,
  heightAt,
  quantize,
  sampleRangeOver,
  storedHeightAt,
  type TerrainField,
} from './terrain-field'
import { persistedTerrainFieldOf } from './terrain-source-persisted'
import { planTerrainTileChanges } from './terrain-tile-changes'
import { terrainEditField } from './terrain-tile-write'

const GROUND_FIELDS = [
  'parentId',
  'start',
  'segments',
  'width',
  'startHeight',
  'endHeight',
  'thickness',
  'startTransition',
  'endTransition',
  'terrainMode',
  'retainingHeight',
] as const satisfies readonly (keyof RampNode)[]

export function rampGroundInputsChanged(before: RampNode, after: RampNode): boolean {
  return GROUND_FIELDS.some((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
}

const siteAt = (nodes: SceneNodes, id: string | null | undefined) => nodeAt(nodes, id, 'site')
const rampAt = (nodes: SceneNodes, id: string) => nodeAt(nodes, id, 'ramp')
const rampsOf = (nodes: SceneNodes) => queryNodes<RampNode>(nodes, { type: 'ramp' })

function siteOf(ramp: RampNode, nodes: SceneNodes): SiteNode {
  const site = siteAt(nodes, ramp.parentId)
  if (!site) refuse('no_site', 'A ramp must be owned by a Site.')
  return site
}

function corridor(ramp: RampNode) {
  const stations = rampStations(ramp, Math.max(0.5, rampLength(ramp) / 500))
  const half = ramp.width / 2 + (ramp.retainingHeight > 0 ? 0.2 : 0)
  return [
    ...stations.map((station) => rampOffsetPoint(station, half)),
    ...[...stations].reverse().map((station) => rampOffsetPoint(station, -half)),
  ]
}

function requireSeparated(ramp: RampNode, nodes: SceneNodes): void {
  const otherRamps = rampsOf(nodes).filter(
    (node) => node.id !== ramp.id && node.parentId === ramp.parentId,
  )
  if (otherRamps.length > 128)
    refuse(
      'ramp_sampling_limit',
      'At most 128 existing ramp corridors can be compared in one edit.',
    )
  const bounds = rampBounds(ramp, true)
  let outline: ReturnType<typeof corridor> | undefined
  let visits = 0
  for (const other of otherRamps) {
    const box = rampBounds(other, true)
    if (
      bounds.maxX < box.minX ||
      bounds.minX > box.maxX ||
      bounds.maxZ < box.minZ ||
      bounds.minZ > box.maxZ
    )
      continue
    outline ??= corridor(ramp)
    const otherOutline = corridor(other)
    visits += outline.length * otherOutline.length
    if (visits > 2_000_000)
      refuse('ramp_sampling_limit', 'Comparing ramp corridors exceeds two million edge pairs.')
    if (polygonsOverlap(outline, otherOutline))
      refuse('ramp_self_intersection', 'The proposed ramp corridor intersects an existing ramp.', {
        rampId: other.id,
      })
  }
}

function fieldOf(site: SiteNode, nodes: SceneNodes, ramp: RampNode): TerrainField {
  const bounds = rampBounds(ramp)
  const count =
    (Math.ceil((bounds.maxX - bounds.minX) / 0.5) + 4) *
    (Math.ceil((bounds.maxZ - bounds.minZ) / 0.5) + 4)
  if (!Number.isFinite(count) || count * ramp.segments.length > 2_000_000)
    refuse('ramp_sampling_limit', 'Ramp grading exceeds two million segment projections.')
  const field = terrainEditField(site, nodes, {
    minX: bounds.minX - 0.5,
    minZ: bounds.minZ - 0.5,
    maxX: bounds.maxX + 0.5,
    maxZ: bounds.maxZ + 0.5,
  })
  if (
    !field ||
    ![
      ...field.origin,
      field.spacing,
      field.step,
      field.origin[0] + (field.cols - 1) * field.spacing,
      field.origin[1] + (field.rows - 1) * field.spacing,
    ].every(Number.isFinite) ||
    field.spacing <= 0 ||
    field.step <= 0 ||
    !field.heights.every((height) => Number.isFinite(height * field.step))
  )
    refuse('no_terrain', 'The Site terrain cannot be read as finite heights.')
  return field
}

function patchUnder(ramp: RampNode, field: TerrainField) {
  const bounds = rampBounds(ramp)
  const maxX = field.origin[0] + (field.cols - 1) * field.spacing
  const maxZ = field.origin[1] + (field.rows - 1) * field.spacing
  if (
    bounds.minX < field.origin[0] - 1e-8 ||
    bounds.minZ < field.origin[1] - 1e-8 ||
    bounds.maxX > maxX + 1e-8 ||
    bounds.maxZ > maxZ + 1e-8
  )
    refuse('outside_terrain', 'The ramp corridor extends outside the Site terrain field.')
  const range = sampleRangeOver(field, bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ)
  if (!range) refuse('outside_terrain', 'The ramp corridor misses the Site terrain field.')
  const cols = range.col1 - range.col0 + 1,
    rows = range.row1 - range.row0 + 1
  if (cols * rows * ramp.segments.length > 2_000_000)
    refuse(
      'ramp_sampling_limit',
      'Ramp terrain grading exceeds two million segment projections; simplify the alignment.',
    )
  const heights = new Int16Array(cols * rows)
  const samples: NonNullable<RampNode['terrainEffect']>['samples'] = []
  let changed = false
  for (let row = 0; row < rows; row++)
    for (let col = 0; col < cols; col++) {
      const source = (range.row0 + row) * field.cols + range.col0 + col
      const index = row * cols + col
      heights[index] = field.heights[source] ?? 0
      const x = field.origin[0] + (range.col0 + col) * field.spacing
      const z = field.origin[1] + (range.row0 + row) * field.spacing
      const projected = rampProjectPoint(ramp, [x, z])
      if (!projected.inside) continue
      const height = rampHeightAt(ramp, projected.distance) - ramp.thickness
      const units = height / field.step
      if (!Number.isFinite(units) || units < -32768 || units > 32767)
        refuse(
          'ramp_terrain_range',
          'The ramp underside exceeds the terrain height quantization range.',
        )
      const value = quantize(field, height)
      if (heights[index] !== value) samples.push([source, heights[index] ?? 0, value])
      changed ||= heights[index] !== value
      heights[index] = value
    }
  return { patch: { col0: range.col0, row0: range.row0, cols, rows, heights }, changed, samples }
}

function gradeTerrain(ramp: RampNode, nodes: SceneNodes) {
  rampLength(ramp)
  const site = siteOf(ramp, nodes)
  requireSeparated(ramp, nodes)
  if (ramp.terrainMode === 'none') return { changes: {} as SceneChanges, effect: undefined }
  const field = fieldOf(site, nodes, ramp)
  const { patch, changed, samples } = patchUnder(ramp, field)
  const effect: NonNullable<RampNode['terrainEffect']> = {
    site: { target: site.id },
    origin: [...field.origin],
    spacing: field.spacing,
    cols: field.cols,
    rows: field.rows,
    step: field.step,
    samples,
  }
  const changes = changed
    ? planTerrainTileChanges(site, nodes, field, applyHeightPatch(field, patch))
    : {}
  return { changes, effect }
}

/** Terrain-only planning; creation and edit planners also retain the ramp's owned samples. */
export function planRampTerrain(ramp: RampNode, nodes: SceneNodes): SceneChanges {
  const { changes } = gradeTerrain(ramp, nodes)
  requireRampChangeBudget(changes, nodes)
  return changes
}

function withEffect(ramp: RampNode, effect: RampNode['terrainEffect']): RampNode {
  const owned = { ...ramp }
  if (effect) owned.terrainEffect = effect
  else delete owned.terrainEffect
  return owned
}

/** Reconstruct a receipt's grid without rebasing or rewriting the frozen legacy field. */
function receiptFields(
  effect: NonNullable<RampNode['terrainEffect']>,
  site: SiteNode,
  nodes: SceneNodes,
) {
  // The release writes on the 0.5 m lattice, whatever grid the receipt was taken on.
  const lattice =
    (((effect.cols - 1) * effect.spacing) / DEFAULT_TERRAIN_SPACING + 4) *
    (((effect.rows - 1) * effect.spacing) / DEFAULT_TERRAIN_SPACING + 4)
  if (!(Math.max(effect.cols * effect.rows, lattice) <= 2_000_000))
    refuse('ramp_sampling_limit', 'The ramp receipt exceeds two million terrain samples.')
  const authority = persistedTerrainFieldOf(site, nodes)
  const field = createTerrainField(effect)
  for (let row = 0; row < field.rows; row++)
    for (let col = 0; col < field.cols; col++)
      field.heights[row * field.cols + col] = authority
        ? quantize(
            field,
            storedHeightAt(
              authority,
              field.origin[0] + col * field.spacing,
              field.origin[1] + row * field.spacing,
            ),
          )
        : 0
  const before = { ...field, heights: field.heights.slice() }
  const after = { ...field, heights: field.heights.slice() }
  for (const [index, previous, applied] of effect.samples) {
    if (index >= field.heights.length)
      refuse(
        'ramp_terrain_grid_changed',
        'A ramp terrain receipt contains an invalid sample index.',
      )
    before.heights[index] = previous
    after.heights[index] = applied
  }
  return { before, after }
}

/** Restore only ground still equal to the receipt, including receipts tied to a legacy grid. */
function planRampGroundRelease(ramp: RampNode, nodes: SceneNodes): SceneChanges {
  const effect = ramp.terrainEffect
  if (!effect?.samples.length) return {}
  const site = siteAt(nodes, effect.site.target)
  if (!site) return {}
  const receipt = receiptFields(effect, site, nodes)
  const field = terrainEditField(site, nodes, {
    minX: effect.origin[0],
    minZ: effect.origin[1],
    maxX: effect.origin[0] + (effect.cols - 1) * effect.spacing,
    maxZ: effect.origin[1] + (effect.rows - 1) * effect.spacing,
  })
  const heights = new Int16Array(field.heights)
  for (let row = 0; row < field.rows; row++)
    for (let col = 0; col < field.cols; col++) {
      const index = row * field.cols + col
      const x = field.origin[0] + col * field.spacing
      const z = field.origin[1] + row * field.spacing
      const previous = quantize(field, heightAt(receipt.before, x, z))
      const applied = quantize(field, heightAt(receipt.after, x, z))
      if (previous !== applied && heights[index] === applied) heights[index] = previous
    }
  const changes = planTerrainTileChanges(site, nodes, field, { ...field, heights })
  requireRampChangeBudget(changes, nodes)
  return changes
}

/** The ramps that go with `deleted`, their Site staying: named there, or under a node that is. */
export function rampsGoingWith(nodes: SceneNodes, deleted: ReadonlySet<string>) {
  const goes = (id: string | null | undefined) => {
    const seen = new Set<string>()
    for (let at = id; at && !seen.has(at); at = nodes[at]?.parentId) {
      if (deleted.has(at)) return true
      seen.add(at)
    }
    return false
  }
  return rampsOf(nodes).filter((ramp) => goes(ramp.id) && !goes(ramp.terrainEffect?.site.target))
}

/**
 * The ground every ramp deleted with `deletedIds` gives back, one after the other, unless its Site
 * goes with it. `nodes` still holds them, with every other write of the same edit in.
 */
export function planDeletedRampReleases(
  deletedIds: Iterable<string>,
  nodes: SceneNodes,
): SceneChanges[] {
  let working = nodes
  const releases: SceneChanges[] = []
  for (const ramp of rampsGoingWith(nodes, new Set(deletedIds))) {
    if (releases.length) working = applySceneChanges(working, releases.at(-1))
    releases.push(planRampGroundRelease(ramp, working))
  }
  return releases
}

type DeletingChanges = Pick<SceneChanges, 'create' | 'update' | 'delete'>

/**
 * The same changes with the ground their deleted ramps give back. Terrain the changes write
 * themselves, or wrote just before (`alreadyWritten`), is what it is to be: a release never writes
 * over it.
 */
export function withReleasedRampGround<Changes extends DeletingChanges>(
  nodes: SceneNodes,
  changes: Changes,
  alreadyWritten: Iterable<string> = [],
): Changes & DeletingChanges {
  if (!changes.delete?.length || !rampsGoingWith(nodes, new Set(changes.delete)).length)
    return changes
  const { create = [], update = [] } = changes
  const written = new Set([
    ...alreadyWritten,
    ...create.map(({ node }) => node.id),
    ...update.map(({ id }) => id),
  ])
  const releases = planDeletedRampReleases(
    changes.delete,
    applySceneChanges(nodes, { create, update }),
  )
  return {
    ...changes,
    create: [...create, ...releases.flatMap((release) => release.create ?? [])],
    update: [
      ...update,
      ...releases.flatMap((release) => release.update ?? []).filter(({ id }) => !written.has(id)),
    ],
  }
}

export function planRampCreation(ramp: RampNode, nodes: SceneNodes): SceneChanges {
  const { changes: terrain, effect } = gradeTerrain(ramp, nodes)
  const changes: SceneChanges = {
    ...terrain,
    create: [
      ...(terrain.create ?? []),
      { node: withEffect(ramp, effect), parentId: ramp.parentId ?? undefined },
    ],
  }
  requireRampChangeBudget(changes, nodes)
  return changes
}

/** The fields of `next` that are not `previous`'s, one it dropped as `undefined`. */
function changedFields(previous: RampNode, next: RampNode): Partial<AnyNode> {
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]) as Set<keyof RampNode>
  return Object.fromEntries(
    [...keys]
      .filter((key) => JSON.stringify(previous[key]) !== JSON.stringify(next[key]))
      .map((key) => [key, next[key]]),
  )
}

/** All surfaces apply the profile, released ground and new cut/fill in the same undo step. */
export function planRampEdit(ramp: RampNode, nodes: SceneNodes): SceneChanges {
  const previous = rampAt(nodes, ramp.id)
  if (!previous) refuse('ramp_not_found', 'The ramp to edit is not in the scene.')
  rampLength(ramp)
  const updated = (effect: RampNode['terrainEffect']): SceneChanges => {
    const data = changedFields(previous, withEffect(ramp, effect))
    return Object.keys(data).length ? { update: [{ id: ramp.id, data }] } : {}
  }
  if (!rampGroundInputsChanged(previous, ramp)) {
    const changes = updated(previous.terrainEffect)
    requireRampChangeBudget(changes, nodes)
    return changes
  }
  const released = planRampGroundRelease(previous, nodes)
  const { changes: terrain, effect } = gradeTerrain(ramp, applySceneChanges(nodes, released))
  const changes = mergeSceneChanges([released, terrain, updated(effect)])
  requireRampChangeBudget(changes, nodes)
  return changes
}

/**
 * Why a ramp is not written with `grade: false`; null for any other. Its schema would drop the field
 * in silence, and the ground be graded against what was asked.
 */
export const ungradedRampRefusal = (fields: object): string | null =>
  (fields as { grade?: unknown }).grade === false
    ? 'A ramp has no "grade" field. To leave the ground as it is, give it terrainMode: "none".'
    : null

/**
 * A plain write of `data` to node `id`, as the ramp edit it is: the ground moves with the profile.
 * Null where it is no ramp, or nothing the ground follows. A write that would leave a ramp its schema
 * cannot read is refused: nobody could tell whether the ground follows it, and the write that mends
 * it would find the profile already changed.
 */
export function planRampWrite(
  id: string,
  data: Readonly<Record<string, unknown>>,
  nodes: SceneNodes,
): SceneChanges | null {
  const previous = rampAt(nodes, id)
  if (!previous) return null
  const merged = Object.entries({ ...previous, ...data }).filter(([, value]) => value !== undefined)
  const { data: next, error } = RampNode.safeParse(Object.fromEntries(merged))
  if (!next) {
    const issues = error.issues
      .slice(0, 4)
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
    refuse('invalid_update', `Invalid update for ramp "${id}": ${issues.join('; ')}`, { id })
  }
  return rampGroundInputsChanged(previous, next) ? planRampEdit(next, nodes) : null
}

/** Each node must fit; the shared authority splits a multi-node edit into operations. */
export function requireRampChangeBudget(changes: SceneChanges, nodes: SceneNodes): void {
  const updates = changes.update?.map(({ id, data }) => ({
    id,
    data,
    from: Object.fromEntries(
      Object.keys(data).map((key) => [
        key,
        (nodes[id] as unknown as Record<string, unknown> | undefined)?.[key] ?? null,
      ]),
    ),
  }))
  const deletes = changes.delete?.map((id) => ({ id, from: nodes[id] }))
  const limitBytes = 62 * 1024
  for (const mutation of [...(updates ?? []), ...(changes.create ?? []), ...(deletes ?? [])]) {
    const bytes = new TextEncoder().encode(JSON.stringify(mutation)).byteLength
    if (bytes > limitBytes)
      refuse(
        'terrain_write_too_large',
        'A ramp or terrain node exceeds the shared scene operation size; nothing was written.',
        { bytes, limitBytes },
      )
  }
}
