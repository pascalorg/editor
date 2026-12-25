import {
  type AnyNode,
  type AnyNodeId,
  computeSegmentTransforms,
  createStairFlightFromStair,
  dirtyNodeIdsForKind,
  editRecord,
  getEffectiveNode,
  getFloorStackedPosition,
  measureStairDetail,
  type StairNode,
  type StairSegmentNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { isNativeStair } from '@pascal-app/core/schema'
import { useFrame } from '@react-three/fiber'
import { useEffect } from 'react'
import * as THREE from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { sameGeometryShape } from '../../lib/geometry-shape-hash'
import { markLiveOverridesDirty } from '../../lib/live-override-changes'
import { notifyNodeGeometryRebuilt } from '../geometry/geometry-rebuild-notifications'
import {
  applyStraightStairMaterialGroups,
  createEmptyGeometry,
  generateStairSegmentGeometry,
} from './stair-recipe'

const pendingStairUpdates = new Set<AnyNodeId>()
const MAX_STAIRS_PER_FRAME = 2
const MAX_SEGMENTS_PER_FRAME = 4

/**
 * Stairs queued for their merged body. A stair's dirty mark clears when it is queued, and a frame
 * takes only MAX_STAIRS_PER_FRAME of them, so a straight stair can still show its mount-time
 * placeholder after its mark has cleared.
 */
export function getPendingStairMergeCount(): number {
  return pendingStairUpdates.size
}

// ============================================================================
// STAIR SYSTEM
// ============================================================================

export const StairSystem = () => {
  const clearDirty = useScene((state) => state.clearDirty)
  const rootNodeIds = useScene((state) => state.rootNodeIds)
  useEffect(
    () => markLiveOverridesDirty(({ type }) => type === 'stair' || type === 'stair-segment'),
    [],
  )

  useFrame(() => {
    const dirtyNodes = useScene.getState().dirtyNodes
    if (rootNodeIds.length === 0) {
      pendingStairUpdates.clear()
      return
    }

    if (dirtyNodes.size === 0 && pendingStairUpdates.size === 0) return

    const nodes = useScene.document.retainedView().nodes

    // --- Pass 1: Process dirty stair-segments (throttled) ---
    // Collect parent stair IDs that need segment transform recomputation
    const parentsNeedingSegmentSync = new Set<AnyNodeId>()

    let segmentsProcessed = 0
    const pending = [
      ...dirtyNodeIdsForKind(dirtyNodes, 'stair-segment', nodes),
      ...dirtyNodeIdsForKind(dirtyNodes, 'stair', nodes),
    ]
    pending.forEach((id) => {
      const node = nodes[id]
      if (!node) return

      if (node.type === 'stair-segment') {
        const mesh = sceneRegistry.nodes.get(id) as THREE.Mesh
        if (mesh) {
          const isVisible = mesh.parent?.visible !== false
          if (isVisible && segmentsProcessed < MAX_SEGMENTS_PER_FRAME) {
            // Geometry will be updated; chained position is applied in the parent sync pass below.
            // Merge live overrides so width / length / height drags update the
            // mesh in real time — the resize arrows publish to
            // `useLiveNodeOverrides` and only commit to scene on pointer-up, so
            // without this the geometry would rebuild from the pre-drag values.
            const effectiveSegment = getEffectiveNode(node as StairSegmentNode)
            updateStairSegmentGeometry(effectiveSegment, mesh)
            if (node.parentId) parentsNeedingSegmentSync.add(node.parentId as AnyNodeId)
            segmentsProcessed++
          } else if (isVisible) {
            return // Over budget — keep dirty, process next frame
          } else if (mesh.geometry.type === 'BoxGeometry') {
            // Replace BoxGeometry placeholder with a non-drawing degenerate one.
            mesh.geometry.dispose()
            mesh.geometry = createEmptyGeometry()
          }
          clearDirty(id as AnyNodeId)
        } else {
          clearDirty(id as AnyNodeId)
        }
        // Queue the parent stair for a merged geometry update
        if (node.parentId) {
          pendingStairUpdates.add(node.parentId as AnyNodeId)
        }
      } else if (isNativeStair(node)) {
        pendingStairUpdates.add(id as AnyNodeId)
        // Also sync individual segment positions when in edit mode
        parentsNeedingSegmentSync.add(id as AnyNodeId)
        clearDirty(id as AnyNodeId)
      }
    })

    // --- Pass 1b: Sync chained transforms to individual segment meshes (edit mode) ---
    for (const stairId of parentsNeedingSegmentSync) {
      const baseStairNode = nodes[stairId]
      if (!isNativeStair(baseStairNode)) continue
      // Merge any in-flight drag override (e.g. parent-stair rotate handle)
      // so slab-elevation spatial queries match where the segments are
      // actually being rendered. Without this, dragging the rotate gizmo
      // looks up slabs at the pre-drag world XZ — if rotation carries a
      // segment off the original slab footprint, the floor-stack
      // resolver would otherwise read the pre-drag footprint and drop
      // the flight or landing below the floor mid-drag.
      const stairNode = getEffectiveNode(baseStairNode as StairNode)
      const group = sceneRegistry.nodes.get(stairId) as THREE.Group | undefined
      if (group) {
        syncStairGroupElevation(stairNode, group, nodes)
      }
      syncSegmentMeshTransforms(stairNode, nodes)
    }

    // --- Pass 2: Process pending merged-stair updates (throttled) ---
    let stairsProcessed = 0
    for (const id of pendingStairUpdates) {
      if (stairsProcessed >= MAX_STAIRS_PER_FRAME) break

      const node = nodes[id]
      if (!isNativeStair(node)) {
        pendingStairUpdates.delete(id)
        continue
      }
      const group = sceneRegistry.nodes.get(id) as THREE.Group
      if (group) {
        const mergedMesh = group.getObjectByName('merged-stair') as THREE.Mesh | undefined
        if (mergedMesh?.visible !== false) {
          updateMergedStairGeometry(getEffectiveNode(node as StairNode), group, nodes)
          stairsProcessed++
        }
      }
      pendingStairUpdates.delete(id)
    }
  }, 5)

  return null
}

function updateStairSegmentGeometry(node: StairSegmentNode, mesh: THREE.Mesh) {
  // Compute absolute height from parent chain
  const absoluteHeight = computeAbsoluteHeight(node)

  const parent = node.parentId
    ? useScene.document.retainedView().nodes[node.parentId as AnyNodeId]
    : undefined
  const effectiveParent = isNativeStair(parent) ? getEffectiveNode(parent) : undefined
  const newGeometry = generateStairSegmentGeometry(node, absoluteHeight, effectiveParent)
  applyStraightStairMaterialGroups(newGeometry)

  const nextGeometry = markPlainGroups(newGeometry)
  if (sameGeometryShape(mesh.geometry, nextGeometry)) {
    nextGeometry.dispose()
    return
  }

  notifyNodeGeometryRebuilt(node.id)
  mesh.geometry.dispose()
  mesh.geometry = nextGeometry

  // NOTE: position/rotation are NOT set here — they're set by syncSegmentMeshTransforms
  // which computes the chained position based on segment order and attachmentSide.
}

/**
 * Applies chained transforms to individual segment meshes (edit mode).
 * Each segment's world position is determined by the chain of previous segments,
 * not by the node's stored position field.
 */
function syncSegmentMeshTransforms(stairNode: StairNode, nodes: Record<string, AnyNode>) {
  // Merge live overrides into each segment so the chain math reflects the
  // in-flight drag (a width / length change shifts every downstream segment's
  // anchor). Without this, dragging a width handle would resize the dragged
  // segment's mesh but leave subsequent segments at their pre-drag positions.
  const segments = (stairNode.children ?? [])
    .map((childId) => nodes[childId as AnyNodeId] as StairSegmentNode | undefined)
    .filter((n): n is StairSegmentNode => n?.type === 'stair-segment')
    .map((n) => getEffectiveNode(n))

  if (segments.length === 0) return

  const transforms = computeSegmentTransforms(segments)

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!
    const transform = transforms[i]!
    const mesh = sceneRegistry.nodes.get(segment.id) as THREE.Mesh | undefined
    if (mesh) {
      if (mesh.position.y !== transform.position[1]) useScene.getState().markDirty(segment.id)
      mesh.position.set(transform.position[0], transform.position[1], transform.position[2])
      mesh.rotation.y = transform.rotation
    }
  }
}

function syncStairGroupElevation(
  stairNode: StairNode,
  group: THREE.Group,
  nodes: Record<string, AnyNode>,
) {
  const effectiveNodes = editRecord(nodes)
  effectiveNodes[stairNode.id] = stairNode
  for (const childId of stairNode.children ?? []) {
    const segment = nodes[childId as AnyNodeId]
    if (segment?.type === 'stair-segment') {
      effectiveNodes[segment.id] = getEffectiveNode(segment as StairSegmentNode)
    }
  }
  const visualPosition = getFloorStackedPosition({
    node: stairNode,
    nodes: effectiveNodes,
    position: stairNode.position,
    rotation: stairNode.rotation,
  })
  if (group.position.y !== visualPosition[1]) {
    notifyNodeGeometryRebuilt(stairNode.id)
    group.position.y = visualPosition[1]
  }
}

// ============================================================================
// MERGED STAIR GEOMETRY
// ============================================================================

const _matrix = new THREE.Matrix4()
const _position = new THREE.Vector3()
const _quaternion = new THREE.Quaternion()
const _scale = new THREE.Vector3(1, 1, 1)
const _yAxis = new THREE.Vector3(0, 1, 0)

function updateMergedStairGeometry(
  stairNode: StairNode,
  group: THREE.Group,
  nodes: Record<string, AnyNode>,
) {
  const mergedMesh = group.getObjectByName('merged-stair') as THREE.Mesh | undefined
  if (!mergedMesh) return

  if (stairNode.stairType === 'curved' || stairNode.stairType === 'spiral') {
    replaceMeshGeometry(stairNode.id, mergedMesh, createEmptyGeometry())
    return
  }

  const children = stairNode.children ?? []
  // Merge live overrides — same reason as `syncSegmentMeshTransforms`: a
  // width / length / height drag publishes the new value to
  // `useLiveNodeOverrides`, so the merged geometry has to read through that
  // overlay or the merged mesh stays at pre-drag values until pointer-up.
  const segments = children
    .map((childId) => nodes[childId as AnyNodeId] as StairSegmentNode | undefined)
    .filter((n): n is StairSegmentNode => n?.type === 'stair-segment')
    .map((n) => getEffectiveNode(n))

  // A straight stair with no segments has nothing to merge and would render as
  // nothing at all — the state a stair authored as curved lands in the moment
  // it is switched to straight. Draw the flight its own fields describe
  // instead of vanishing; it is the same flight the panel materializes.
  const bodySegments =
    segments.length > 0 ? segments : [createStairFlightFromStair(stairNode, nodes)]

  if (measureStairDetail(stairNode, bodySegments).error) {
    replaceMeshGeometry(stairNode.id, mergedMesh, createEmptyGeometry())
    return
  }

  // Compute chained transforms for segments
  const transforms = computeSegmentTransforms(bodySegments)

  const geometries: THREE.BufferGeometry[] = []
  const materialOffsets: number[] = []

  for (let i = 0; i < bodySegments.length; i++) {
    const segment = bodySegments[i]!
    if (segment.visible === false) continue
    materialOffsets.push(i * 2)
    const transform = transforms[i]!

    const absoluteHeight = transform.position[1]
    const geo = generateStairSegmentGeometry(segment, absoluteHeight, stairNode)
    applyStraightStairMaterialGroups(geo)

    // Apply segment transform (position + rotation) relative to parent stair
    _position.set(transform.position[0], transform.position[1], transform.position[2])
    _quaternion.setFromAxisAngle(_yAxis, transform.rotation)
    _matrix.compose(_position, _quaternion, _scale)
    geo.applyMatrix4(_matrix)

    geometries.push(geo)
  }

  const merged =
    (geometries.length ? mergeGeometries(geometries, false) : null) ?? createEmptyGeometry()
  merged.clearGroups()
  let vertexOffset = 0
  for (const [index, geometry] of geometries.entries()) {
    for (const group of geometry.groups)
      merged.addGroup(
        vertexOffset + group.start,
        group.count,
        materialOffsets[index]! + (group.materialIndex ?? 0),
      )
    vertexOffset += geometry.getAttribute('position').count
  }
  const nextSlotIds = bodySegments.flatMap(() => ['treads', 'body'])
  const nextSurfaceNodeIds = bodySegments.flatMap((segment) => [segment.id, segment.id])
  const nextSegmentIds = bodySegments.flatMap((segment) => [segment.id, segment.id])
  const metadataChanged =
    !sameStringList(mergedMesh.userData.slotIds, nextSlotIds) ||
    !sameStringList(mergedMesh.userData.surfaceNodeIds, nextSurfaceNodeIds) ||
    !sameStringList(mergedMesh.userData.segmentIds, nextSegmentIds)
  mergedMesh.userData.slotIds = nextSlotIds
  mergedMesh.userData.surfaceNodeIds = nextSurfaceNodeIds
  mergedMesh.userData.segmentIds = nextSegmentIds
  replaceMeshGeometry(stairNode.id, mergedMesh, merged, metadataChanged)

  // Dispose individual geometries
  for (const geo of geometries) {
    geo.dispose()
  }
}

function sameStringList(a: unknown, b: readonly string[]): boolean {
  if (!Array.isArray(a) || a.length !== b.length) return false
  for (let i = 0; i < b.length; i++) if (a[i] !== b[i]) return false
  return true
}

function replaceMeshGeometry(
  nodeId: string,
  mesh: THREE.Mesh,
  geometry: THREE.BufferGeometry,
  forceNotify = false,
) {
  const nextGeometry = markPlainGroups(geometry)
  if (!forceNotify && sameGeometryShape(mesh.geometry, nextGeometry)) {
    nextGeometry.dispose()
    return
  }
  notifyNodeGeometryRebuilt(nodeId)
  mesh.geometry.dispose()
  mesh.geometry = nextGeometry
}

/**
 * Computes the absolute Y height of a segment by traversing the stair's segment chain.
 */
function computeAbsoluteHeight(node: StairSegmentNode): number {
  const nodes = useScene.document.retainedView().nodes
  if (!node.parentId) return 0

  const parent = nodes[node.parentId as AnyNodeId]
  if (!isNativeStair(parent)) return 0

  const stair = getEffectiveNode(parent)
  const segments = (stair.children ?? [])
    .map((childId) => nodes[childId as AnyNodeId] as StairSegmentNode | undefined)
    .filter((n): n is StairSegmentNode => n?.type === 'stair-segment')
    .map((segment) => getEffectiveNode(segment))

  const transforms = computeSegmentTransforms(segments)
  const index = segments.findIndex((s) => s.id === node.id)
  if (index < 0) return 0

  return transforms[index]?.position[1] ?? 0
}

function markPlainGroups(geometry: THREE.BufferGeometry) {
  if (geometry.groups.some((group) => group.count > 0) && !geometry.userData.placeholder) {
    geometry.userData.plainGroups = true
    geometry.computeBoundingBox()
    geometry.computeBoundingSphere()
  }
  return geometry
}
