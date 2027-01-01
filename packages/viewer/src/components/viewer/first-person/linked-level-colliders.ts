import {
  type AnyNode,
  type AnyNodeId,
  findLevelAncestorId,
  getLevelElevations,
  nodeRegistry,
  queryNodes,
  resolveLinkedLevelPrototype,
  sceneRegistry,
} from '@pascal-app/core'
import * as THREE from 'three'
import { installedContribution } from '../../../lib/viewer-contribution'
import { applyWorldMatrixPreservingWinding } from './collider-geometry'
import { isColliderVisible, isGenericColliderNode, type SceneNodes } from './collider-nodes'
import { ownBounds } from './compiled-parts'
import { collectColliderGeometriesFromNode } from './node-collider-parts'
import { hasNoSolid } from './opening-colliders'

type LevelNode = Extract<AnyNode, { type: 'level' }>

export function linkedPlanMatrix(
  linked: NonNullable<ReturnType<typeof resolveLinkedLevelPrototype>>,
) {
  return new THREE.Matrix4()
    .makeRotationY(THREE.MathUtils.degToRad(linked.rotationDeg))
    .scale(
      new THREE.Vector3(linked.mirrorAxis === 'x' ? -1 : 1, 1, linked.mirrorAxis === 'z' ? -1 : 1),
    )
}

function* prototypeColliderSources(
  prototype: LevelNode,
  nodes: SceneNodes,
  boundaries: Set<THREE.Object3D>,
) {
  const children = new Set<string>(prototype.children)
  for (const [id, root] of sceneRegistry.nodes) {
    const child = nodes[id as AnyNodeId]
    if (!child || !isGenericColliderNode(child) || hasNoSolid(child)) continue
    if (!children.has(id) && findLevelAncestorId(child.id, nodes) !== prototype.id) continue
    if (!isColliderVisible(child, nodes, prototype.id)) continue
    root.updateWorldMatrix(true, false)
    const bounds = ownBounds(root)
    if (bounds.isEmpty()) continue
    const furnish = nodeRegistry.forNode(child)?.category === 'furnish'
    const excluded = installedContribution(child)?.excludedColliderMeshes
    yield {
      bounds,
      build() {
        root.updateWorldMatrix(true, true)
        return collectColliderGeometriesFromNode(root, furnish, undefined, boundaries, excluded)
      },
    }
  }
}

// A linked level has no authored meshes of its own. Move the prototype's world-space
// collision into the instance frame, just as LinkedLevelSystem does for its drawables.
export function* linkedLevelColliderSources(nodes: SceneNodes, boundaries: Set<THREE.Object3D>) {
  const prototypeSources = new Map<
    string,
    Array<{ bounds: THREE.Box3; build: () => THREE.BufferGeometry[] }>
  >()
  for (const { level, linked, delta } of linkedFrames(nodes)) {
    const cached = prototypeSources.get(linked.prototype.id)
    const sources = cached ?? []
    prototypeSources.set(linked.prototype.id, sources)
    for (const source of cached ?? prototypeColliderSources(linked.prototype, nodes, boundaries)) {
      if (!cached) sources.push(source)
      yield {
        storey: level.id,
        bounds: source.bounds.clone().applyMatrix4(delta),
        build() {
          const parts = source.build()
          for (const part of parts) applyWorldMatrixPreservingWinding(part, delta)
          return parts
        },
      }
    }
  }
}

export function* linkedFrames(nodes: SceneNodes) {
  const elevations = getLevelElevations(nodes)
  for (const level of queryNodes<LevelNode>(nodes, { type: 'level' })) {
    if (level.type !== 'level' || !level.instanceOf || !isColliderVisible(level, nodes)) continue
    const linked = resolveLinkedLevelPrototype(nodes, level)
    if (!linked) continue
    const sourceElevation = elevations.get(linked.prototype.id)!
    const destinationElevation = elevations.get(level.id)!
    const building =
      destinationElevation.buildingId && sceneRegistry.nodes.get(destinationElevation.buildingId)
    const prototypeFrame = new THREE.Matrix4().makeTranslation(0, sourceElevation.baseY, 0)
    const linkedFrame = new THREE.Matrix4().makeTranslation(0, destinationElevation.baseY, 0)
    if (building) {
      building.updateWorldMatrix(true, false)
      prototypeFrame.premultiply(building.matrixWorld)
      linkedFrame.premultiply(building.matrixWorld)
    }
    const delta = linkedFrame.multiply(linkedPlanMatrix(linked)).multiply(prototypeFrame.invert())
    yield { level, linked, delta }
  }
}
