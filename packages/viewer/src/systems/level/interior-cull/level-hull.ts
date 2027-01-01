import { type AnyNode, sceneRegistry } from '@pascal-app/core'
import * as THREE from 'three'
import { getLevelPresentationY } from '../level-utils'
import type { InteriorCullViewerState } from './cull-view'
import { findBuildingAncestorId, getLevelCullMetadata } from './level-metadata'
import type { LevelBoundsXZ } from './level-plan-shapes'

const _hullLocalBox = new THREE.Box3()
export const _hullMatrix = new THREE.Matrix4()
const _localStepMatrix = new THREE.Matrix4()
const _hullQuat = new THREE.Quaternion()
const _hullPos = new THREE.Vector3()
const _hullScale = new THREE.Vector3()
const _upAxis = new THREE.Vector3(0, 1, 0)
const _hullChain: THREE.Object3D[] = []

export function computeLevelWorldHullBox(
  levelId: string,
  bounds: LevelBoundsXZ,
  nodes: Readonly<Record<string, AnyNode>>,
  levelMode: InteriorCullViewerState['levelMode'],
  out: THREE.Box3,
): THREE.Box3 {
  const height = getLevelCullMetadata(nodes).heights.get(levelId)
  if (height === undefined || !Number.isFinite(height) || height <= 0) return out.makeEmpty()
  const levelObj = sceneRegistry.nodes.get(levelId)
  if (levelObj) {
    _hullChain.length = 0
    let cur: THREE.Object3D | null = levelObj
    let depth = 0
    while (cur && depth++ < 64) {
      _hullChain.push(cur)
      cur = cur.parent
    }
    _hullMatrix.identity()
    for (let i = _hullChain.length - 1; i >= 0; i--) {
      const node = _hullChain[i]!
      _localStepMatrix.compose(node.position, node.quaternion, node.scale)
      _hullMatrix.multiply(_localStepMatrix)
    }
    _hullChain.length = 0
    _hullLocalBox.min.set(bounds.minX, 0, bounds.minZ)
    _hullLocalBox.max.set(bounds.maxX, height, bounds.maxZ)
    return out.copy(_hullLocalBox).applyMatrix4(_hullMatrix)
  }

  const levelY = getLevelPresentationY(levelId, nodes as Record<string, unknown>, levelMode)
  const buildingId = findBuildingAncestorId(levelId, nodes)
  const building = buildingId ? nodes[buildingId] : undefined
  const bPos = building?.type === 'building' ? (building.position ?? [0, 0, 0]) : [0, 0, 0]
  const bRotY = building?.type === 'building' ? (building.rotation?.[1] ?? 0) : 0
  if (bRotY !== 0) {
    _hullQuat.setFromAxisAngle(_upAxis, bRotY)
    _hullPos.set(bPos[0] ?? 0, (bPos[1] ?? 0) + levelY, bPos[2] ?? 0)
    _hullScale.set(1, 1, 1)
    _hullMatrix.compose(_hullPos, _hullQuat, _hullScale)
    _hullLocalBox.min.set(bounds.minX, 0, bounds.minZ)
    _hullLocalBox.max.set(bounds.maxX, height, bounds.maxZ)
    return out.copy(_hullLocalBox).applyMatrix4(_hullMatrix)
  }
  out.min.set(bounds.minX + (bPos[0] ?? 0), levelY + (bPos[1] ?? 0), bounds.minZ + (bPos[2] ?? 0))
  out.max.set(
    bounds.maxX + (bPos[0] ?? 0),
    levelY + (bPos[1] ?? 0) + height,
    bounds.maxZ + (bPos[2] ?? 0),
  )
  return out
}
