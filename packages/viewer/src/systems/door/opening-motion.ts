import type { PlainGeometryGroup } from '@pascal-app/core/geometry'
import { Box3, Group, Matrix4, type Object3D } from 'three'
import type { CompilerStandIn } from '../../engine/compiler/stand-in'
import { requestShadowUpdate, withSuppressedShadowUpdate } from '../../lib/shadow-cache'
import { SWUNG_SASH_NAMES } from '../window/window-pose'

function swung(name: string, userData: Record<string, unknown> | undefined, x = 0, y = 0) {
  return (
    (userData?.pascalSwingLeaf || (SWUNG_SASH_NAMES as readonly string[]).includes(name)) &&
    (Math.abs(x) > 0.001 || Math.abs(y) > 0.001)
  )
}
export function openGroups(groups: readonly PlainGeometryGroup[] = []) {
  const byId = new Map(groups.map((g) => [g.id, g]))
  const open = new Set<string>()
  for (const group of groups) {
    for (
      let g: PlainGeometryGroup | undefined = group;
      g;
      g = g.parentId ? byId.get(g.parentId) : undefined
    ) {
      if (swung(g.name, g.metadata, g.rotation?.[0], g.rotation?.[1])) {
        open.add(group.id)
        break
      }
    }
  }
  return open
}
function rig(groups: readonly PlainGeometryGroup[]) {
  const objects = new Map<string, Group>()
  for (const group of groups) {
    const object = new Group()
    object.name = group.name
    object.userData = { ...group.metadata }
    object.matrix
      .fromArray(group.matrix)
      .decompose(object.position, object.quaternion, object.scale)
    if (group.rotation) object.rotation.set(...group.rotation)
    objects.set(group.id, object)
  }
  const roots = groups.filter((group) => !group.parentId)
  const root = roots.length === 1 ? objects.get(roots[0]!.id)! : new Group()
  for (const group of groups) {
    const object = objects.get(group.id)!
    if (object !== root) (group.parentId ? objects.get(group.parentId)! : root).add(object)
  }
  root.updateMatrixWorld(true)
  const inverse = new Map(
    [...objects].map(([id, object]) => [id, object.matrixWorld.clone().invert()]),
  )
  return { groups, objects, root, inverse, moving: new Set<string>(), shadowsAskedAt: -Infinity }
}
const rigs = new WeakMap<Object3D, ReturnType<typeof rig>>()

const swept = new Box3()
/** Often enough for the light to follow a leaf. A map on every frame costs a third of the frame. */
const SHADOW_STEP_MS = 50

/**
 * The light follows an opening where it is seen while it moves. All maps are told by the landing:
 * by the new publication, or here when it is back at the pose that is published.
 */
function followShadow({ compiler, nodeId }: CompilerStandIn, current: ReturnType<typeof rig>) {
  if (!current.moving.size) return requestShadowUpdate('pose')
  const now = performance.now()
  if (now - current.shadowsAskedAt < SHADOW_STEP_MS) return
  current.shadowsAskedAt = now
  compiler.expandNodeBounds(nodeId, swept.makeEmpty())
  requestShadowUpdate('pose', 'near', swept)
}

/** Animate the recipe's transform hierarchy without instantiating any of its meshes. */
export function poseOpening(root: Object3D | undefined, apply: (object: Object3D) => boolean) {
  if (!root) return false
  if (!root.userData.compilerStandIn) return apply(root)
  const { compiler, nodeId } = root as CompilerStandIn
  const key = compiler.identity.nodes.get(nodeId)?.values().next().value
  const groups = key ? compiler.identity.slots.get(key)?.primitive.groups : undefined
  if (!groups?.length) return false
  let current = rigs.get(root)
  if (current?.groups !== groups) {
    current = rig(groups)
    rigs.set(root, current)
  }
  if (!apply(current.root)) return false
  const { objects, inverse, moving } = current
  current.root.updateMatrixWorld(true)
  let posed = false
  withSuppressedShadowUpdate(() => {
    for (const [id, object] of objects) {
      const delta = new Matrix4().multiplyMatrices(object.matrixWorld, inverse.get(id)!)
      const moved = delta.elements.some(
        (value, i) => Math.abs(value - (i % 5 === 0 ? 1 : 0)) > 1e-7,
      )
      if (moved) moving.add(id)
      else if (!moving.delete(id)) continue
      let open = false
      for (let parent: Object3D | null = object; parent; parent = parent.parent)
        if (swung(parent.name, parent.userData, parent.rotation.x, parent.rotation.y)) {
          open = true
          break
        }
      compiler.previewGroup(nodeId, id, moved ? delta : null, open)
      posed = true
    }
  })
  if (posed) followShadow(root as CompilerStandIn, current)
  return true
}

export function settleOpening(root: Object3D | undefined) {
  if (!root?.userData.compilerStandIn) return
  const current = rigs.get(root)
  if (!current) return
  const { compiler, nodeId } = root as CompilerStandIn
  for (const id of current.moving) compiler.previewGroup(nodeId, id, null)
  rigs.delete(root)
}
