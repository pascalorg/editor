/**
 * "Pull from Blender": the way back from the desktop app `send-to-app.ts` hands scenes to.
 * After *Send changes to Pascal* in Blender, the add-on serves node patches at
 * `GET /pascal/changes`; this reads them, checks every one against the scene, and applies
 * them as one undoable change, or refuses the whole pull and says why.
 * Protocol reference: https://github.com/pascalorg/blender-addon#send-changes-back-to-pascal
 *
 * Patches are in the scene's own frame (three.js, Y up). A `move` or `copy` carries the
 * placement the node had at export (`from`) and the new one (`to`); `to.scale` is a factor
 * on the node's scale. A node is moved only when it stands on a level, unbound to a host
 * (no wall, face, ceiling or grid axis to keep in step), and its stored `position`/`rotation`
 * still equal `from`: that refuses a scene edited since the export, and every kind whose stored
 * placement is not its transform (walls by their ends, doors and windows along their wall).
 */

import {
  type AnyNode,
  type AnyNodeId,
  cloneNodesInto,
  collectSubtree,
  getFloorPlacedElevation,
  runAsSingleSceneHistoryStep,
  useScene,
} from '@pascal-app/core'
import { Euler, Quaternion } from 'three'
import { copyCreateOps } from './fresh-planar-placement'
import { LocalAppError } from './send-to-app'

export const CHANGES_FORMAT = 'pascal-blender-changes'
export const CHANGES_VERSION = 1

type Vec3 = [number, number, number]
/** [w, x, y, z], as Blender writes it. */
type Quat = [number, number, number, number]

export type PatchPlacement = { position: Vec3; quaternion: Quat }
type PatchHead = { id: string; kind: string; name: string }
export type BlenderPatch =
  | (PatchHead & {
      op: 'move' | 'copy'
      from: PatchPlacement
      to: PatchPlacement & { scale: Vec3 }
    })
  | (PatchHead & { op: 'delete' })
  | (PatchHead & { op: 'light'; power_ratio?: number; color?: string; spot_deg?: number })

export type BlenderChanges = {
  format: typeof CHANGES_FORMAT
  version: number
  siteId: string
  scene: string
  batch: string
  patches: BlenderPatch[]
  notes: string[]
}

export type PullCounts = { moved: number; deleted: number; copied: number; lights: number }

export type PullPlan = {
  batch: string
  update: { id: AnyNodeId; data: Partial<AnyNode> }[]
  copy: { sourceId: AnyNodeId; data: Partial<AnyNode> }[]
  delete: AnyNodeId[]
  counts: PullCounts
  notes: string[]
}

/** Every reason the pull was refused; nothing was applied. */
export class PullRefusedError extends Error {
  constructor(readonly problems: string[]) {
    super(
      problems.length === 1
        ? `Nothing pulled: ${problems[0]}`
        : `Nothing pulled (${problems.length} problems): ${problems.join(' · ')}`,
    )
    this.name = 'PullRefusedError'
  }
}

type FetchLike = typeof fetch

/** GET the patches Blender offered; refuses anything that is not that document. */
export async function fetchLocalChanges(
  base: string,
  fetchImpl: FetchLike = fetch,
): Promise<BlenderChanges> {
  const response = await fetchImpl(`${base}/pascal/changes`, { cache: 'no-store' })
  if (response.status === 403) {
    throw new LocalAppError('refused', 'The app has not allowed this site to pull changes.')
  }
  if (response.status === 404) {
    const body = (await response.json().catch(() => ({}))) as { error?: string }
    throw new LocalAppError(
      'rejected',
      body.error === 'no_changes'
        ? 'Blender has no changes to offer: in its Pascal tab, click Send changes to Pascal first.'
        : 'This Blender add-on cannot send changes back: update the Pascal add-on.',
    )
  }
  if (!response.ok) {
    throw new LocalAppError('rejected', `The app refused (HTTP ${response.status}).`)
  }
  const body = (await response.json()) as Partial<BlenderChanges>
  if (body.format !== CHANGES_FORMAT || body.version !== CHANGES_VERSION) {
    throw new LocalAppError(
      'rejected',
      `Blender sent changes this editor does not read (${String(body.format)} v${String(body.version)}).`,
    )
  }
  return body as BlenderChanges
}

// --- planning (pure) ----------------------------------------------------------

const POSITION_MATCH = 1e-3 // metres; the GLB stores float32
const ROTATION_MATCH = (0.01 * Math.PI) / 180
const SCALE_MATCH = 1e-4

function toQuaternion([w, x, y, z]: Quat) {
  return new Quaternion(x, y, z, w).normalize()
}

function storedQuaternion(rotation: unknown): Quaternion | null {
  if (typeof rotation === 'number') return new Quaternion().setFromEuler(new Euler(0, rotation, 0))
  if (Array.isArray(rotation) && rotation.length === 3) {
    const [x, y, z] = rotation as Vec3
    return new Quaternion().setFromEuler(new Euler(x, y, z, 'XYZ'))
  }
  return null
}

/** `round(π / 2, 6)` is 1.570796, not 1.5707959999999999 as `Math.round(v / 1e-6) * 1e-6` gives. */
const round = (value: number, decimals: number) => Number(value.toFixed(decimals))

/** The yaw nearest `near` (2π apart are the same turn) for a turn about +Y only, else null. */
function pureYaw(q: Quaternion, near: number): number | null {
  if (Math.abs(q.x) > 1e-6 || Math.abs(q.z) > 1e-6) return null
  const yaw = 2 * Math.atan2(q.y, q.w)
  return yaw + 2 * Math.PI * Math.round((near - yaw) / (2 * Math.PI))
}

/**
 * The node fields a placement patch writes, or the reason this node cannot take it.
 * Components Blender did not touch keep the node's own values.
 */
function placementData(
  node: AnyNode,
  patch: Extract<BlenderPatch, { op: 'move' | 'copy' }>,
  nodes: Readonly<Record<string, AnyNode>>,
): Partial<AnyNode> | string {
  const stored = node as { position?: unknown; rotation?: unknown; scale?: unknown }
  const position = stored.position
  const rotation = storedQuaternion(stored.rotation)
  if (!Array.isArray(position) || position.length !== 3 || !rotation) {
    return `${patch.name} is a ${node.type}, which Pascal does not place by a position and rotation; edit it in Pascal`
  }
  const at = position as Vec3
  // A floor item renders on top of the slab under it (the viewer's floor elevation), and the
  // export carries that rendered height, while the node keeps its height above the floor.
  const lift = getFloorPlacedElevation({
    node,
    nodes: nodes as Record<string, AnyNode>,
    position: at,
    rotation: stored.rotation,
  })
  const exported: Vec3 = [at[0], at[1] + lift, at[2]]
  const fromRotation = toQuaternion(patch.from.quaternion)
  if (
    exported.some((value, axis) => Math.abs(value - patch.from.position[axis]!) > POSITION_MATCH) ||
    rotation.angleTo(fromRotation) > ROTATION_MATCH
  ) {
    return `${patch.name} (${node.type}) is not where the export put it: changed in Pascal since, or a kind placed relative to its host; send the scene to Blender again`
  }

  // Blender's float32 round trip leaves noise on axes nobody touched: only a change past the
  // match tolerance counts, so an untouched axis keeps the node's exact value.
  const data: Record<string, unknown> = {}
  const to = patch.to
  const movedAxis = (axis: number) =>
    Math.abs(to.position[axis]! - patch.from.position[axis]!) > POSITION_MATCH
  if ([0, 1, 2].some(movedAxis)) {
    // Height moves by Blender's change, so the floor lift is never written into the node.
    data.position = at.map((value, axis) =>
      !movedAxis(axis)
        ? value
        : axis === 1
          ? round(value + to.position[1]! - patch.from.position[1]!, 6)
          : to.position[axis],
    )
  }
  const raised = movedAxis(1)
  const vertical = stored as { base?: unknown; top?: unknown }
  if (raised && (vertical.base || vertical.top)) {
    return `${patch.name} (${node.type}) takes its height from a binding; change that in Pascal`
  }
  const turned = toQuaternion(to.quaternion)
  if (turned.angleTo(fromRotation) > ROTATION_MATCH) {
    if (typeof stored.rotation === 'number') {
      const yaw = pureYaw(turned, stored.rotation)
      if (yaw === null)
        return `${patch.name} (${node.type}) only turns about the vertical in Pascal`
      data.rotation = round(yaw, 6)
    } else {
      const was = stored.rotation as Vec3
      const yaw = was[0] === 0 && was[2] === 0 ? pureYaw(turned, was[1]) : null
      const euler =
        yaw === null ? new Euler().setFromQuaternion(turned, 'XYZ').toArray() : [0, yaw, 0]
      data.rotation = was.map((value, axis) =>
        Math.abs((euler[axis] as number) - value) <= ROTATION_MATCH
          ? value
          : round(euler[axis] as number, 6),
      )
    }
  }
  const scaledAxis = (axis: number) => Math.abs(to.scale[axis]! - 1) > SCALE_MATCH
  if ([0, 1, 2].some(scaledAxis)) {
    if (!Array.isArray(stored.scale) || stored.scale.length !== 3) {
      return `${patch.name} (${node.type}) has no scale in Pascal`
    }
    data.scale = (stored.scale as Vec3).map((value, axis) =>
      scaledAxis(axis) ? round(value * to.scale[axis]!, 4) : value,
    )
  }
  return data as Partial<AnyNode>
}

type LightEffectLike = {
  kind: 'light'
  color: string
  intensityRange: [number, number]
  spot?: { angle: number }
}

function lightData(
  node: AnyNode,
  patch: Extract<BlenderPatch, { op: 'light' }>,
): Partial<AnyNode> | string {
  const asset = (node as { asset?: { interactive?: { effects?: unknown[] } } }).asset
  const effects = asset?.interactive?.effects ?? []
  const lights = effects.filter(
    (effect): effect is LightEffectLike => (effect as { kind?: string }).kind === 'light',
  )
  if (lights.length !== 1) {
    return `${patch.name} (${node.type}) has ${lights.length} lights in Pascal, so Blender's one light cannot say which changed`
  }
  const light = lights[0]!
  if (patch.spot_deg !== undefined && !light.spot) {
    return `${patch.name} is a point light in Pascal; Blender changed a spot's size`
  }
  const next: LightEffectLike = {
    ...light,
    ...(patch.color ? { color: patch.color } : {}),
    ...(patch.power_ratio !== undefined
      ? {
          intensityRange: light.intensityRange.map((value) => value * patch.power_ratio!) as [
            number,
            number,
          ],
        }
      : {}),
    ...(patch.spot_deg !== undefined && light.spot
      ? { spot: { ...light.spot, angle: Math.min(179, Math.max(1, patch.spot_deg)) } }
      : {}),
  }
  return {
    asset: {
      ...asset,
      interactive: {
        ...asset!.interactive,
        effects: effects.map((effect) => (effect === light ? next : effect)),
      },
    },
  } as Partial<AnyNode>
}

/** Fields that tie a node's placement to something else: moving `position` alone would
 * leave them stale (wall-local items keep `wallT`, columns their grid axes). */
const HOST_FIELDS = ['wallId', 'roofSegmentId', 'blockFaceId', 'planBinding'] as const

/** Why Blender's parent-local move cannot be written to this node, or null when it can. */
function hostedReason(node: AnyNode, nodes: Readonly<Record<string, AnyNode>>): string | null {
  const parent = node.parentId ? nodes[node.parentId] : undefined
  if (parent?.type !== 'level') return `is hosted by a ${parent?.type ?? 'nothing'}, not a level`
  const fields = node as Record<string, unknown> & { asset?: { attachTo?: string } }
  const bound = HOST_FIELDS.find((field) => fields[field] !== undefined && fields[field] !== null)
  if (bound) return `is bound to its host (${bound})`
  if (fields.asset?.attachTo) return `attaches to a ${fields.asset.attachTo}`
  return null
}

export type PlanPullOptions = {
  /** The site the editor holds; Blender's changes must come from an export of it. */
  siteId: string | undefined
  /** Batches already pulled this session: pulling one twice would copy twice. */
  pulledBatches?: ReadonlySet<string>
  /** Kinds the editor's own Duplicate refuses (levels, zones, spawns…). */
  canDuplicate?: (node: AnyNode) => boolean
}

/** Check every patch against the scene; refuse the whole pull on any problem. */
export function planPull(
  nodes: Readonly<Record<string, AnyNode>>,
  changes: BlenderChanges,
  { siteId, pulledBatches, canDuplicate = () => true }: PlanPullOptions,
): PullPlan {
  const problems: string[] = []
  if (siteId !== changes.siteId) {
    throw new PullRefusedError([
      `Blender's scene "${changes.scene}" was exported from another project (site ${changes.siteId}, this one is ${siteId ?? 'without a site'})`,
    ])
  }
  if (pulledBatches?.has(changes.batch)) {
    throw new PullRefusedError([
      'these changes were already pulled; send changes from Blender again to pull newer ones',
    ])
  }

  const plan: PullPlan = {
    batch: changes.batch,
    update: [],
    copy: [],
    delete: [],
    counts: { moved: 0, deleted: 0, copied: 0, lights: 0 },
    notes: changes.notes ?? [],
  }
  const updates = new Map<AnyNodeId, Record<string, unknown>>()
  const unknown: string[] = []
  for (const patch of changes.patches) {
    const node = nodes[patch.id]
    if (!node) {
      unknown.push(`${patch.name} (${patch.id})`)
      continue
    }
    const id = patch.id as AnyNodeId
    if (patch.op === 'delete') {
      plan.delete.push(id)
      plan.counts.deleted++
      continue
    }
    if (patch.op === 'copy' && !canDuplicate(node)) {
      problems.push(`${patch.name}: a ${node.type} is not copied node by node in Pascal`)
      continue
    }
    const hosted = patch.op === 'light' ? null : hostedReason(node, nodes)
    if (hosted) {
      problems.push(`${patch.name} (${node.type}) ${hosted}; move it in Pascal`)
      continue
    }
    const data = patch.op === 'light' ? lightData(node, patch) : placementData(node, patch, nodes)
    if (typeof data === 'string') {
      problems.push(data)
      continue
    }
    if (patch.op === 'copy') {
      plan.copy.push({ sourceId: id, data })
      plan.counts.copied++
      continue
    }
    updates.set(id, { ...updates.get(id), ...data })
    plan.counts[patch.op === 'light' ? 'lights' : 'moved']++
  }
  if (unknown.length) {
    problems.unshift(
      `Blender names ${unknown.length === 1 ? 'a node' : 'nodes'} this scene does not have: ${unknown.join(', ')}`,
    )
  }
  if (problems.length) throw new PullRefusedError(problems)
  plan.update = [...updates].map(([id, data]) => ({ id, data: data as Partial<AnyNode> }))
  return plan
}

export function describePull(counts: PullCounts): string {
  const parts = (['moved', 'deleted', 'copied'] as const)
    .filter((key) => counts[key])
    .map((key) => `${counts[key]} ${key}`)
  if (counts.lights) parts.push(`${counts.lights} light${counts.lights === 1 ? '' : 's'}`)
  return parts.length ? parts.join(', ') : 'no changes'
}

// --- applying -----------------------------------------------------------------

/** One undoable change: the moves and lights, the copies (with what they host), the deletes. */
export function applyPull(plan: PullPlan): void {
  const { nodes, readOnly } = useScene.getState()
  // The scene store ignores writes to a read-only scene without a word: say so instead of
  // reporting a pull that did not land (and marking its batch as pulled).
  if (readOnly) throw new PullRefusedError(['this scene is read-only'])
  const create: ReturnType<typeof copyCreateOps> = []
  for (const { sourceId, data } of plan.copy) {
    const source = nodes[sourceId]
    const subtree = collectSubtree(nodes, sourceId)
    const parentId = source?.parentId as AnyNodeId | null | undefined
    if (!source || !subtree || !parentId) {
      throw new PullRefusedError([`${sourceId} has no parent to copy into`])
    }
    // The editor's own Duplicate (`duplicateWithoutMove`), seated where Blender put the copy.
    // Given the new root position, the clone shifts level-space and bound descendants with it.
    const position = (data as { position?: Vec3 }).position
    const cloned = cloneNodesInto(
      [subtree.root, ...subtree.descendants],
      { rootId: sourceId, parentId, ...(position ? { position } : {}) },
      (id) => nodes[id],
    )
    const ops = copyCreateOps(cloned, parentId)
    ops[0] = { ...ops[0]!, node: { ...ops[0]!.node, ...data } as AnyNode }
    create.push(...ops)
  }
  runAsSingleSceneHistoryStep(useScene, () => {
    useScene.getState().applyNodeChanges({ create, update: plan.update, delete: plan.delete })
  })
}
