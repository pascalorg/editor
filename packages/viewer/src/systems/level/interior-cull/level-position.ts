import { type AnyNode, sceneRegistry } from '@pascal-app/core'
import * as THREE from 'three'

function readFinitePosition3(node: AnyNode): readonly [number, number, number] | null {
  const pos = (node as { position?: unknown }).position
  if (!Array.isArray(pos) || pos.length < 3) return null
  const x = pos[0]
  const y = pos[1]
  const z = pos[2]
  if (
    typeof x !== 'number' ||
    !Number.isFinite(x) ||
    typeof y !== 'number' ||
    !Number.isFinite(y) ||
    typeof z !== 'number' ||
    !Number.isFinite(z)
  ) {
    return null
  }
  return [x, y, z]
}

function readRotation3(node: AnyNode): readonly [number, number, number] {
  const rot = (node as { rotation?: unknown }).rotation
  if (typeof rot === 'number') return [0, Number.isFinite(rot) ? rot : 0, 0]
  if (Array.isArray(rot) && rot.length >= 3) {
    const rx = typeof rot[0] === 'number' && Number.isFinite(rot[0]) ? rot[0] : 0
    const ry = typeof rot[1] === 'number' && Number.isFinite(rot[1]) ? rot[1] : 0
    const rz = typeof rot[2] === 'number' && Number.isFinite(rot[2]) ? rot[2] : 0
    return [rx, ry, rz]
  }
  return [0, 0, 0]
}

const _ancestorVec = new THREE.Vector3()
const _ancestorEuler = new THREE.Euler()

export function resolveNodeLevelXZ(
  node: AnyNode,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  resolvedLevelPosition?: readonly [number, number],
): readonly [number, number] | null {
  if (resolvedLevelPosition) {
    const [lx, lz] = resolvedLevelPosition
    return Number.isFinite(lx) && Number.isFinite(lz) ? [lx, lz] : null
  }

  const localPos = readFinitePosition3(node)
  if (!localPos) return null
  _ancestorVec.set(localPos[0], localPos[1], localPos[2])

  let current: AnyNode | undefined = node
  let depth = 0
  while (current?.parentId && current.parentId !== levelId && depth++ < 32) {
    const parent: AnyNode | undefined = nodes[current.parentId]
    if (!parent) return null
    if (parent.type === 'procedural-item') {
      const attachments = (parent as { attachments?: Record<string, unknown> }).attachments
      if (attachments && attachments[current.id] !== undefined) {
        // Pure-node check cannot evaluate procedural recipe surface frames without live Object3D hierarchy.
        return null
      }
    }
    if (parent.type === 'ceiling') {
      // Ceilings live in level XZ space with no horizontal offset or rotation.
      current = parent
      continue
    }
    const parentPos = readFinitePosition3(parent)
    if (!parentPos) return null
    const [rx, ry, rz] = readRotation3(parent)
    if (rx !== 0 || ry !== 0 || rz !== 0) {
      _ancestorEuler.set(rx, ry, rz, 'XYZ')
      _ancestorVec.applyEuler(_ancestorEuler)
    }
    _ancestorVec.x += parentPos[0]
    _ancestorVec.y += parentPos[1]
    _ancestorVec.z += parentPos[2]
    current = parent
  }

  return [_ancestorVec.x, _ancestorVec.z]
}

const _localVec = new THREE.Vector3()

export function resolveObjectLevelXZ(
  obj: THREE.Object3D,
  levelId: string,
): readonly [number, number] | undefined {
  const levelObj = sceneRegistry.nodes.get(levelId)
  if (!levelObj) return undefined
  _localVec.set(0, 0, 0)
  let cur: THREE.Object3D | null = obj
  let depth = 0
  while (cur && cur !== levelObj && depth++ < 64) {
    _localVec.multiply(cur.scale).applyQuaternion(cur.quaternion).add(cur.position)
    cur = cur.parent
  }
  if (cur !== levelObj) return undefined
  return [_localVec.x, _localVec.z]
}
