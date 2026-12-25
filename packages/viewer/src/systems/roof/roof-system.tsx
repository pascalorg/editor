import {
  type AnyNode,
  type AnyNodeId,
  dirtyNodeIdsForKind,
  drawsApartFromRoof,
  editRecord,
  getEffectiveNode,
  getRoofPlanBounds,
  isIndependentRoofSegment,
  isNativeRoof,
  type LiveTransform,
  nodeGeometryChanged,
  nodeRegistry,
  type RoofNode,
  type RoofPlanBounds,
  type RoofSegmentNode,
  roofPlanBoundsOverlap,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  withHostLocalTransform,
} from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import type * as THREE from 'three'
import { computeBoundsTree } from 'three-mesh-bvh'
import { sameGeometryShape } from '../../lib/geometry-shape-hash'
import { markLiveOverridesDirty } from '../../lib/live-override-changes'
import { registerPerfPendingReader } from '../../lib/perf-pending-work'
import useViewer from '../../store/use-viewer'
import { isRevealAssembling } from '../construction-reveal/construction-reveal'
import { notifyNodeGeometryRebuilt } from '../geometry/geometry-rebuild-notifications'
import { setGeometryFailure, useGeometryStatus } from '../geometry/geometry-status'

import {
  generateRoofSegmentGeometry as buildRoofSegmentRecipe,
  createDegenerateRoofPlaceholder,
  generateMergedRoofGeometry,
  type RoofCut,
  type RoofCuts,
} from './roof-recipe'

export {
  clipDirectRoofGeometryAgainstSiblings,
  clipGeometryBySegmentTrim,
  getRoofOuterSurfaceFrameAtPoint,
  getRoofSegmentBrushes,
  mapRoofGroupMaterialIndex,
  ROOF_MATERIAL_SLOT_COUNT,
  remapRoofShellFaces,
  roofCsgDummyMats,
  roofFramingDepth,
  type SurfaceFrame,
  splitRoofWallBandFaces,
} from './roof-recipe'

const pendingRoofUpdates = new Set<AnyNodeId>()
const pendingIndependentSegments = new Set<AnyNodeId>()
const previousRoofPlanBounds = new Map<AnyNodeId, RoofPlanBounds>()
const MAX_ROOFS_PER_FRAME = 1
/** How often a roof rebuilds while one of its segments is dragged; a release rebuilds at once. */
export const LIVE_ROOF_REBUILD_MS = 80
const liveBuiltAt = new Map<AnyNodeId, number>()
/** What the last shell took: a roof with many cuts takes far longer than the pace to cut again. */
let shellBuildMs = 0
const MAX_SEGMENTS_PER_FRAME = 3
/** When each roof was last merged under a gesture, and what that took. */
const liveMerges = new Map<AnyNodeId, { at: number; took: number }>()

/** Drops what is kept for the roofs and segments `gone` names. */
function forgetRoofs(gone: (id: string) => boolean) {
  for (const kept of [previousRoofPlanBounds, liveBuiltAt, liveMerges, mergedFrom])
    for (const id of kept.keys()) if (gone(id)) kept.delete(id)
}

const gesturing = () =>
  useLiveNodeOverrides.getState().overrides.size > 0 ||
  useLiveTransforms.getState().transforms.size > 0

/** Whether a gesture changes more of a roof or segment than what stands on it. */
function isReshaped(id: string): boolean {
  const override = useLiveNodeOverrides.getState().overrides.get(id as AnyNodeId)
  return (
    (!!override && Object.keys(override).some((key) => key !== 'children')) ||
    useLiveTransforms.getState().transforms.get(id)?.hostLocal === true
  )
}

/** What each roof's shell was last merged from: its node and its segments, as the store held them. */
const mergedFrom = new Map<AnyNodeId, Map<string, AnyNode>>()

/** Whether a node opens the roof it stands on and leaves the cutting to this system. */
function cutsRoof(node: AnyNode): boolean {
  const accessory = nodeRegistry.forNode(node)?.capabilities?.roofAccessory
  return !!accessory?.buildCut && !accessory.dirtyHandledByOwnSystem
}

/**
 * Queues the roof an opening is cut in, and its segment where that draws apart from the shell:
 * that one is returned. The roofs around it are left alone.
 */
function queueCutHost(opening: AnyNode, nodes: Record<string, AnyNode>): AnyNodeId | null {
  const segment = nodes[opening.parentId ?? '']
  if (segment?.type !== 'roof-segment' || !segment.parentId) return null
  pendingRoofUpdates.add(segment.parentId as AnyNodeId)
  if (!drawsApartFromRoof(segment)) return null
  pendingIndependentSegments.add(segment.id)
  return segment.id
}

/** A roof's shell is merged from the roof and its segments; its faces of other kinds draw apart. */
const shellInputIds = (roof: RoofNode, nodes: Record<string, AnyNode>): string[] => [
  roof.id,
  ...(roof.children ?? []).filter((id) => nodes[id]?.type === 'roof-segment'),
]

function rememberMergedInputs(roof: RoofNode, nodes: Record<string, AnyNode>) {
  const inputs = new Map<string, AnyNode>()
  for (const id of shellInputIds(roof, nodes)) {
    const node = nodes[id]
    if (node) inputs.set(id, node)
  }
  mergedFrom.set(roof.id as AnyNodeId, inputs)
}

/** Whether nothing a roof's shell is made of has changed since it was merged. */
function mergedFromStillHolds(roofId: AnyNodeId, nodes: Record<string, AnyNode>): boolean {
  const inputs = mergedFrom.get(roofId)
  const roof = nodes[roofId]
  if (!inputs || !isNativeRoof(roof)) return false
  const ids = shellInputIds(roof, nodes)
  return ids.length === inputs.size && ids.every((id) => inputs.get(id) === nodes[id])
}

/** Whether a mounted shell is queued, without collecting queues or creating callbacks. */
export function hasPendingRoofMerges(relevant: (id: string) => boolean = () => true): boolean {
  for (const id of pendingRoofUpdates) if (sceneRegistry.nodes.has(id) && relevant(id)) return true
  for (const id of pendingIndependentSegments)
    if (sceneRegistry.nodes.has(id) && relevant(id)) return true
  return false
}

/**
 * Roofs whose merged shell is still to build: until it is, the roof shows its segments apart (or
 * an old shell), and a capture would show that. Only roofs on screen count, a first merge (a
 * mounted group with no shell yet) included: one never mounted stays queued and would hold every
 * capture.
 */
export function getPendingRoofMergeCount(): number {
  return countPendingRoofShells([...pendingRoofUpdates, ...pendingIndependentSegments], (id) =>
    sceneRegistry.nodes.get(id as AnyNodeId),
  )
}

export function countPendingRoofShells(
  pending: Iterable<string>,
  mounted: (id: string) => THREE.Object3D | undefined,
): number {
  let count = 0
  for (const id of pending) if (mounted(id)) count++
  return count
}

function queueSiblingRoofUpdates(
  roofId: AnyNodeId,
  nodes: Record<string, AnyNode>,
  changedSegmentId?: AnyNodeId,
) {
  const queueIndependent = (roof: RoofNode) => {
    for (const id of roof.children) {
      const segment = nodes[id]
      if (
        segment?.type === 'roof-segment' &&
        segment.id !== changedSegmentId &&
        isIndependentRoofSegment(getEffectiveNode(segment))
      )
        pendingIndependentSegments.add(segment.id)
    }
  }
  const currentRoof = nodes[roofId]
  if (isNativeRoof(currentRoof)) queueIndependent(currentRoof)
  pendingRoofUpdates.add(roofId)
  const roof = isNativeRoof(nodes[roofId]) ? getEffectiveNode(nodes[roofId]) : undefined
  if (!isNativeRoof(roof) || !roof.parentId) return
  const currentBounds = getRoofPlanBounds({
    position: roof.position,
    rotation: roof.rotation,
    segments: (roof.children ?? []).flatMap((id) => {
      const segment = nodes[id as AnyNodeId]
      if (segment?.type !== 'roof-segment') return []
      const effective = getEffectiveNode(segment)
      return [
        {
          position: effective.position,
          rotation: effective.rotation,
          width: effective.width,
          depth: effective.depth,
        },
      ]
    }),
  })
  const oldBounds = previousRoofPlanBounds.get(roofId)
  if (currentBounds) previousRoofPlanBounds.set(roofId, currentBounds)
  const parent = nodes[roof.parentId as AnyNodeId]
  if (!parent || !('children' in parent) || !Array.isArray(parent.children)) return
  for (const siblingId of parent.children) {
    const sibling = nodes[siblingId as AnyNodeId]
    if (!isNativeRoof(sibling) || sibling.id === roofId) continue
    const effectiveSibling = getEffectiveNode(sibling)
    const siblingBounds = getRoofPlanBounds({
      position: effectiveSibling.position,
      rotation: effectiveSibling.rotation,
      segments: (effectiveSibling.children ?? []).flatMap((id) => {
        const segment = nodes[id as AnyNodeId]
        if (segment?.type !== 'roof-segment') return []
        const effective = getEffectiveNode(segment)
        return [
          {
            position: effective.position,
            rotation: effective.rotation,
            width: effective.width,
            depth: effective.depth,
          },
        ]
      }),
    })
    if (!siblingBounds) continue
    previousRoofPlanBounds.set(sibling.id, siblingBounds)
    if (
      (currentBounds && roofPlanBoundsOverlap(currentBounds, siblingBounds)) ||
      (oldBounds && roofPlanBoundsOverlap(oldBounds, siblingBounds))
    ) {
      pendingRoofUpdates.add(sibling.id)
      queueIndependent(sibling)
    }
  }
}

// ============================================================================
// ROOF SYSTEM
// ============================================================================

/** What a plugin adds to a segment mesh after its geometry is rebuilt. */
export type RoofGeometryAdapter = {
  syncGeometry: (node: RoofSegmentNode, mesh: THREE.Mesh) => void
}

export const RoofSystem = ({ geometryAdapter }: { geometryAdapter?: RoofGeometryAdapter } = {}) => {
  const roomNodes = useRef(new WeakMap<THREE.Object3D, AnyNode>())
  useEffect(
    () => registerPerfPendingReader('roof-merges', () => getPendingRoofMergeCount() > 0),
    [],
  )
  const clearDirty = useScene((state) => state.clearDirty)
  const rootNodeIds = useScene((state) => state.rootNodeIds)
  useEffect(
    () =>
      useLiveTransforms.subscribe((state, previous) =>
        queueRoofLiveTransforms(state.transforms, previous.transforms),
      ),
    [],
  )

  useEffect(
    () =>
      markLiveOverridesDirty(
        (node) => isNativeRoof(node) || node.type === 'roof-segment' || cutsRoof(node),
      ),
    [],
  )

  // What is kept to build a roof again goes with the roof, and all of it with the system.
  useEffect(() => {
    const stop = useScene.subscribe(({ nodes }, before) => {
      if (nodes !== before.nodes) forgetRoofs((id) => !nodes[id as AnyNodeId])
    })
    return () => {
      stop()
      forgetRoofs(() => true)
    }
  }, [])

  // "Framing" opens the decks' structure band (`roofFramingDepth`): every segment, and so every
  // roof shell, rebuilds when it flips.
  useEffect(
    () =>
      useViewer.subscribe((state, previous) => {
        if (state.framingShown === previous.framingShown) return
        const scene = useScene.getState()
        for (const node of useScene.document.byKind('roof-segment')) scene.markDirty(node.id)
      }),
    [],
  )

  useFrame(() => {
    const dirtyNodes = useScene.getState().dirtyNodes
    // Clear stale pending updates when the scene is unloaded
    if (rootNodeIds.length === 0) {
      pendingRoofUpdates.clear()
      pendingIndependentSegments.clear()
      forgetRoofs(() => true)
      return
    }

    if (
      dirtyNodes.size === 0 &&
      pendingRoofUpdates.size === 0 &&
      pendingIndependentSegments.size === 0
    )
      return

    const nodes = useScene.document.retainedView().nodes
    const framing = useViewer.getState().framingShown

    // --- Pass 1: Process dirty roof-segments (throttled) ---
    let segmentsProcessed = 0
    const pending = new Set<AnyNodeId>([
      ...dirtyNodeIdsForKind(dirtyNodes, 'roof-segment', nodes),
      ...dirtyNodeIdsForKind(dirtyNodes, 'roof', nodes),
      ...pendingIndependentSegments,
    ])
    for (const [kind, def] of nodeRegistry.kindEntries()) {
      const accessory = def.capabilities?.roofAccessory
      if (accessory && !accessory.dirtyHandledByOwnSystem)
        for (const id of dirtyNodeIdsForKind(dirtyNodes, kind, nodes)) pending.add(id)
    }
    pending.forEach((id) => {
      const independentCascade = pendingIndependentSegments.has(id) && !dirtyNodes.has(id)
      const node = nodes[id]
      if (!node) {
        pendingIndependentSegments.delete(id)
        return
      }

      // Cutting roof accessories cascade their dirty mark to the host
      // segment's parent roof so the merged shell re-CSGs with the new
      // cut. Non-cutting accessories (vents, panels, gutters, etc.) sit on
      // top of the shell and should not force a full roof merge.
      const def = nodeRegistry.forNode(node)
      // Kinds with `dirtyHandledByOwnSystem` (door / window) reach the roof
      // through their own geometry system's parentId cascade instead —
      // their dirty marks belong to that system, not to this loop.
      const roofAccessory = def?.capabilities?.roofAccessory
      if (roofAccessory && !roofAccessory.dirtyHandledByOwnSystem) {
        if (roofAccessory.buildCut) {
          const apart = queueCutHost(node, nodes)
          if (apart) pending.add(apart)
        }
        clearDirty(id as AnyNodeId)
        return
      }

      if (node.type === 'roof-segment') {
        const mesh = sceneRegistry.nodes.get(id) as THREE.Mesh
        const previousGeometry = mesh?.geometry
        // Merge any live override (width / depth / wallHeight / pitch /
        // rotation) so the mesh rebuild reflects the in-flight handle drag
        // without zustand churn. When no override is set this returns the
        // scene node unchanged. Same pattern as DoorSystem / WallSystem.
        const effectiveSegment = getEffectiveNode(node as RoofSegmentNode)
        // Its roof, and every roof and plane that touches it, is cut again on a rebuild: a drag
        // paces that. The mark stays, so the last step is built whatever follows it.
        const reshaped = isReshaped(id)
        if (!reshaped) liveBuiltAt.delete(id)
        else {
          const now = performance.now()
          // At most half of a drag goes to rebuilding; the arrows and the section keep moving.
          const pace = Math.max(LIVE_ROOF_REBUILD_MS, 2 * shellBuildMs)
          if (now - (liveBuiltAt.get(id) ?? Number.NEGATIVE_INFINITY) < pace) {
            if (mesh) placeSegmentMesh(mesh, effectiveSegment)
            return
          }
          liveBuiltAt.set(id, now)
        }
        if (mesh) {
          // Only compute expensive individual CSG when the segment is actually rendered
          // (its parent group is visible = the roof is selected for editing)
          const isVisible = mesh.parent?.visible !== false
          // Accessory-reveal mode (RoofEditSystem): the wrapper is shown so
          // portaled handles render, but the merged shell stays visible and
          // the segment meshes are stripped to empty placeholders. Rebuilding
          // per-segment CSG here would draw UNCUT geometry on top of the
          // merged shell — hiding a freshly cut opening (door / window /
          // skylight) until the next deselect. Full edit mode hides the
          // merged mesh, so gate the rebuild on its visibility.
          const revealOnly =
            mesh.parent?.name === 'segments-wrapper' &&
            mesh.parent?.parent?.getObjectByName('merged-roof')?.visible === true
          if (isVisible && !revealOnly && segmentsProcessed < MAX_SEGMENTS_PER_FRAME) {
            updateRoofSegmentGeometry(effectiveSegment, mesh, nodes, geometryAdapter, framing)
            segmentsProcessed++
          } else if (isVisible && !revealOnly) {
            return // Over budget — keep dirty, process next frame
          } else {
            // Just sync transform, skip CSG — the merged roof handles visuals.
            // But replace the initial BoxGeometry once: it has 6 groups (materialIndex 0-5)
            // while roofMaterials only has 4 entries. Three.js raycasts into invisible groups,
            // so MeshBVH hits groups[4].materialIndex → undefined.side → crash.
            if (mesh.geometry.type === 'BoxGeometry') {
              mesh.geometry.dispose()
              mesh.geometry = createDegenerateRoofPlaceholder()
            }
            placeSegmentMesh(mesh, effectiveSegment)
          }
          clearDirty(id as AnyNodeId)
        } else {
          clearDirty(id as AnyNodeId)
        }
        pendingIndependentSegments.delete(id)
        const parentId = effectiveSegment.parentId as AnyNodeId | null
        if (
          parentId &&
          !independentCascade &&
          !(isRevealAssembling(parentId) && mergedFromStillHolds(parentId, nodes))
        ) {
          // Something moving over it changes its own roof alone.
          if (effectiveSegment !== node && !reshaped) pendingRoofUpdates.add(parentId)
          else queueSiblingRoofUpdates(parentId, nodes, id)
        }
        const roomShape =
          !mesh ||
          nodeGeometryChanged(effectiveSegment, roomNodes.current.get(mesh)) ||
          mesh.geometry !== previousGeometry
        if (mesh) roomNodes.current.set(mesh, effectiveSegment)
        notifyNodeGeometryRebuilt(id, roomShape)
      } else if (isNativeRoof(node)) {
        queueSiblingRoofUpdates(id as AnyNodeId, nodes)
        clearDirty(id as AnyNodeId)
      }
    })

    // --- Pass 2: Process pending merged-roof updates (max 1 per frame) ---
    let roofsProcessed = 0
    const live = gesturing()
    for (const id of pendingRoofUpdates) {
      if (roofsProcessed >= MAX_ROOFS_PER_FRAME) break
      // A roof slow to merge leaves the frames between to the gesture; its last step, and the
      // release, are always built.
      const last = live ? liveMerges.get(id) : undefined
      if (last && performance.now() - last.at < 2 * last.took) continue

      const node = nodes[id]
      if (!isNativeRoof(node)) {
        pendingRoofUpdates.delete(id)
        mergedFrom.delete(id)
        continue
      }

      const group = sceneRegistry.nodes.get(id) as THREE.Group
      if (!group) continue

      const mergedMesh = group.getObjectByName('merged-roof') as THREE.Mesh | undefined
      if (!mergedMesh) continue

      // Built even while hidden: a roof assembling from its segments (construction
      // reveal) hides its shell, and must show it whole the moment it is captured.
      const previousGeometry = mergedMesh.geometry
      rememberMergedInputs(node as RoofNode, nodes)
      const startedAt = performance.now()
      try {
        updateMergedRoofGeometry(node as RoofNode, group, nodes, framing)
        const at = performance.now()
        shellBuildMs = at - startedAt
        if (live) liveMerges.set(id, { at, took: shellBuildMs })
        else liveMerges.delete(id)
      } catch (error) {
        setGeometryFailure(node.id, 'build-failed')
        console.error('Roof rebuild failed:', error)
      }
      roofsProcessed++

      pendingRoofUpdates.delete(id)
      const roomShape =
        nodeGeometryChanged(node, roomNodes.current.get(group)) ||
        mergedMesh.geometry !== previousGeometry
      roomNodes.current.set(group, node)
      notifyNodeGeometryRebuilt(id, roomShape)
    }
  }, 5) // Priority 5: run after all other systems have settled

  return null
}

// ============================================================================
// GEOMETRY GENERATION
// ============================================================================

function updateRoofSegmentGeometry(
  node: RoofSegmentNode,
  mesh: THREE.Mesh,
  nodes?: Record<string, AnyNode>,
  adapter?: RoofGeometryAdapter,
  framing = false,
) {
  let newGeo: THREE.BufferGeometry
  try {
    newGeo = generateRoofSegmentGeometry(node, nodes, { framing })
  } catch (error) {
    setGeometryFailure(node.id, 'build-failed')
    console.error('Roof segment rebuild failed:', error)
    return
  }
  if (useGeometryStatus.getState().failures.has(node.id)) {
    newGeo.dispose()
    return
  }

  const geometryChanged = !sameGeometryShape(mesh.geometry, newGeo)
  const transformChanged =
    mesh.position.x !== node.position[0] ||
    mesh.position.y !== node.position[1] ||
    mesh.position.z !== node.position[2] ||
    mesh.rotation.y !== node.rotation
  if (!geometryChanged && !transformChanged) {
    newGeo.dispose()
    adapter?.syncGeometry(node, mesh)
    return
  }

  if (geometryChanged) {
    mesh.geometry.dispose()
    mesh.geometry = newGeo
    if (!newGeo.userData.placeholder) computeBoundsTree.call(newGeo)
  } else {
    newGeo.dispose()
  }

  placeSegmentMesh(mesh, node)
  adapter?.syncGeometry(node, mesh)
}

function placeSegmentMesh(mesh: THREE.Mesh, { position, rotation }: RoofSegmentNode) {
  mesh.position.set(position[0], position[1], position[2])
  mesh.rotation.y = rotation
}

/**
 * Subtract every hosted accessory cut (`capabilities.roofAccessory.
 * buildCut`) from a segment's brushes, in SEGMENT-LOCAL space. Shared by
 * the merged-shell path AND the per-segment path (full edit mode /
 * painted segments) — without the latter, selecting a segment used to
 * swap the merged shell for uncut per-segment meshes and every door /
 * window / skylight hole vanished until deselect. Children are read
 * live-effective so an in-flight handle drag carves the live hole.
 * Registry-driven so the viewer never names a kind.
 */

export function resolveRoofCuts(
  nodes: Record<string, AnyNode>,
  host: RoofNode | RoofSegmentNode,
): RoofCuts {
  const cuts: RoofCuts = {}
  const segments = host.type === 'roof-segment' ? [host] : host.children.map((id) => nodes[id])
  for (const node of segments) {
    if (node?.type !== 'roof-segment') continue
    for (const id of node.children ?? []) {
      const child = nodes[id]
      if (!child || child.metadata?.isTransient) continue
      const cut = cutOf(child, node)
      if (!cut) continue
      cuts[node.id] ??= []
      cuts[node.id]!.push(cut)
    }
  }
  return cuts
}

/** A gesture previews a segment as a new object at each step: only what shapes it is compared. */
const isSameShape = (a: RoofSegmentNode, b: RoofSegmentNode) =>
  a === b ||
  [...new Set([...Object.keys(a), ...Object.keys(b)] as (keyof RoofSegmentNode)[])].every(
    (key) => key === 'children' || a[key] === b[key],
  )

/**
 * What an opening cuts. Through a gesture it is worked out once for as long as it and its segment
 * stay as they are; a build at rest always asks the kind again.
 */
const cutsOf = new WeakMap<AnyNode, { segment: RoofSegmentNode; cut: RoofCut | null }>()

function cutOf(opening: AnyNode, segment: RoofSegmentNode): RoofCut | null {
  const known = cutsOf.get(opening)
  if (known && gesturing() && isSameShape(known.segment, segment)) return known.cut
  const capability = nodeRegistry.forNode(opening)?.capabilities.roofAccessory
  const geometry = capability?.buildCut?.(opening, segment)
  const position = geometry?.getAttribute('position')
  const cut: RoofCut | null = position
    ? {
        positions: Array.from({ length: position.count * 3 }, (_, i) =>
          position.getComponent(Math.floor(i / 3), i % 3),
        ),
        indices: geometry!.index ? Array.from(geometry!.index.array) : undefined,
        scope: capability?.cutScope ?? 'all',
      }
    : null
  geometry?.dispose()
  cutsOf.set(opening, { segment, cut })
  return cut
}

export function generateRoofSegmentGeometry(
  node: RoofSegmentNode,
  nodes?: Record<string, AnyNode>,
  options: { framing?: boolean } = {},
) {
  const effective = effectiveRoofNodes(nodes ?? {})
  try {
    const geometry = buildRoofSegmentRecipe(node, effective, {
      ...options,
      cuts: resolveRoofCuts(effective, node),
    })
    setGeometryFailure(node.id, null)
    if (geometry.groups.some((group) => group.count > 0) && !geometry.userData.placeholder) {
      geometry.userData.plainGroups = true
      geometry.computeBoundingBox()
      geometry.computeBoundingSphere()
    }
    return geometry
  } catch (error) {
    setGeometryFailure(node.id, 'build-failed')
    throw error
  }
}
function updateMergedRoofGeometry(
  node: RoofNode,
  group: THREE.Group,
  nodes: Record<string, AnyNode>,
  framing: boolean,
) {
  const mesh = group.getObjectByName('merged-roof') as THREE.Mesh | undefined
  if (!mesh) return
  const effective = effectiveRoofNodes(nodes)
  const geometry = generateMergedRoofGeometry(
    node,
    effective,
    framing,
    resolveRoofCuts(effective, node),
  )
  if (geometry.groups.some((group) => group.count > 0) && !geometry.userData.placeholder) {
    geometry.userData.plainGroups = true
    geometry.computeBoundingBox()
    geometry.computeBoundingSphere()
  }
  if (sameGeometryShape(mesh.geometry, geometry)) {
    geometry.dispose()
    setGeometryFailure(node.id, null)
    return
  }
  mesh.geometry.dispose()
  mesh.geometry = geometry
  setGeometryFailure(node.id, null)
}

/**
 * The roof nodes as a live gesture shows them: override fields, and host-local
 * transforms (a segment's rotate or move handle), so the merged shell turns
 * with the segment instead of staying frozen under its accessories.
 */
export function effectiveRoofNodes(nodes: Record<string, AnyNode>) {
  const overrides = useLiveNodeOverrides.getState().overrides
  const transforms = useLiveTransforms.getState().transforms
  if (!overrides.size && !transforms.size) return nodes
  const effective = editRecord(nodes)
  for (const id of overrides.keys()) if (nodes[id]) effective[id] = getEffectiveNode(nodes[id]!)
  for (const [id, transform] of transforms)
    if (effective[id] && transform.hostLocal)
      effective[id] = withHostLocalTransform(effective[id]!, transform)
  return effective
}

/**
 * Queue the shells whose segments a host-local transform moved, published or
 * cleared (a cancel must restore the shell too). The transient channel writes
 * no dirty marks, so the merge queue is fed here.
 */
export function queueRoofLiveTransforms(
  next: ReadonlyMap<string, LiveTransform>,
  previous: ReadonlyMap<string, LiveTransform>,
) {
  if (next === previous) return
  const nodes = useScene.document.retainedView().nodes
  for (const id of new Set([...next.keys(), ...previous.keys()])) {
    const now = next.get(id)
    const before = previous.get(id)
    if (now === before || !(now?.hostLocal || before?.hostLocal)) continue
    const segment = nodes[id as AnyNodeId]
    if (segment && cutsRoof(segment)) queueCutHost(segment, nodes)
    if (segment?.type !== 'roof-segment' || !segment.parentId) continue
    queueSiblingRoofUpdates(segment.parentId as AnyNodeId, nodes, segment.id as AnyNodeId)
    if (isIndependentRoofSegment(getEffectiveNode(segment)))
      pendingIndependentSegments.add(segment.id)
  }
}
