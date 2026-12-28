import {
  type AnyNode,
  type AnyNodeId,
  editRecord,
  getDrawnNode,
  getFloorStackedPosition,
  nodeRegistry,
  onSceneDirty,
  sceneRegistry,
  useDrawnOverrides,
  useDrawnTransforms,
  useScene,
} from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useEffect, useMemo } from 'react'
import type { Object3D } from 'three'
import { withLiveTransform } from '../../lib/element-group-transform'

type PositionedNode = AnyNode & {
  position?: [number, number, number]
  rotation?: [number, number, number] | number
}

/**
 * Generic floor-elevation system.
 *
 * Walks `dirtyNodes` and, for any kind that declares
 * `capabilities.floorPlaced`, lifts the registered mesh's Y by whatever
 * slab the footprint overlaps. Items / shelves / etc. that sit directly
 * on a level pick this up automatically — no per-kind elevation logic.
 *
 * Skips nodes whose parent is not a level (items hosted on shelves /
 * tables inherit Y from the parent group), and respects
 * `floorPlaced.applies` so items with `asset.attachTo` (wall / ceiling
 * mounted) are left alone.
 *
 * Runs at priority 1 — before the priority-2 systems (`GeometrySystem`,
 * `ItemSystem`) so the dirty mark survives long enough for those to do
 * their own work. Kinds with no geometry/system have no downstream dirty
 * consumer, so this system clears their dirty mark after applying the lift,
 * at priority 2 like every other consumer: the node batch snapshots marks at
 * priority 1, and a mark cleared there could run before that snapshot.
 */
export const FloorElevationSystem = () => {
  const clearDirty = useScene((s) => s.clearDirty)
  const consumed = useMemo(() => new Set<AnyNodeId>(), [])
  const pending = useMemo(() => new Set<AnyNodeId>(), [])
  useEffect(() => {
    const enqueue = (key: string) => {
      const id = key as AnyNodeId
      if (!sceneRegistry.mounted.has(id)) {
        pending.delete(id)
        return
      }
      const node = useScene.document.get(id)
      if (node && nodeRegistry.forNode(node)?.capabilities.floorPlaced) pending.add(id)
    }
    for (const id of sceneRegistry.mounted.keys()) enqueue(id)
    const mounts = sceneRegistry.onMountChange(enqueue)
    const dirty = onSceneDirty(enqueue)
    const edits = useScene.subscribeChanges((_state, _previous, ids) => {
      for (const id of ids) enqueue(id)
    })
    // Let go, its renderer puts it back at its stored height: it is lifted again.
    const poses = useDrawnTransforms.subscribe(({ transforms }, { transforms: before }) => {
      for (const id of before.keys()) if (!transforms.has(id)) enqueue(id)
    })
    return () => {
      mounts()
      dirty()
      edits()
      poses()
    }
  }, [pending])
  useFrame(() => {
    const dirtyNodes = useScene.getState().dirtyNodes
    // Nodes with a live preview (override / transform) are reapplied EVERY
    // frame, not only while dirty: the React commit that rebinds the group's
    // base-Y position can land between frames, after the dirty mark was
    // already consumed by the priority-2 systems — without this the lift
    // vanishes until the next pointer tick re-dirties (visible Y blink
    // during group drags over elevated slabs).
    const overrides = useDrawnOverrides.getState().overrides
    const transforms = useDrawnTransforms.getState().transforms
    if (!pending.size && !overrides.size && !transforms.size) return
    const nodes = useScene.document.retainedView().nodes

    const applyLift = (id: AnyNodeId) => {
      const node = nodes[id]
      if (!node) return

      const def = nodeRegistry.forNode(node)
      const floorPlaced = def?.capabilities?.floorPlaced
      if (!floorPlaced) return

      const mesh = sceneRegistry.mounted.get(id) as Object3D | undefined
      if (!mesh || mesh.userData.compilerStandIn) return

      const liveTransform = useDrawnTransforms.getState().get(id)
      const effectiveNode = withLiveTransform(getDrawnNode(node as AnyNode), liveTransform)
      const position = (effectiveNode as PositionedNode).position
      if (!position) return

      // A mounted object still loading (a scripted column's artifact) keeps its mark, so
      // scene-ready and bakes wait for it; settling marks the node dirty again.
      const settled = def.capabilities?.batchable?.settled?.(mesh.userData) ?? true
      const ownsDirty = def.geometry || (def.system && def.system.consumesDirty !== false)
      if (!ownsDirty && dirtyNodes.has(id) && settled) consumed.add(id)

      // `applies === false` means the kind opts OUT of floor stacking for this
      // node: its Y belongs to a host frame (a wall/ceiling-mounted item, a
      // cabinet module inside a run, a wall duct terminal). `getFloorPlacedElevation`
      // already returns 0 for them, so the write below would degenerate to
      // copying `position[1]` into the mesh — and tools publish live transforms
      // in WORLD space, so during a drag that lifts the ghost off its host by
      // the host frame's own elevation.
      if (floorPlaced.applies && !floorPlaced.applies(effectiveNode)) return
      // Hosted meshes inherit elevation from their parent (and possibly a surface group).
      // Their live transform can be world-space, so it cannot replace the mesh's local Y.
      if (!effectiveNode.parentId || nodes[effectiveNode.parentId as AnyNodeId]?.type !== 'level')
        return

      // This system is the single drag-time authority for floor-stack mesh Y:
      // tools publish base positions to live stores, renderers may
      // reconcile that base Y onto the group, then this presentation system
      // reapplies the resolver-derived visual Y before render. Because the
      // override/store position remains base-height, the slab lift is never
      // committed or applied twice.
      const resolverNodes = effectiveNode === node ? nodes : editRecord(nodes)
      if (effectiveNode !== node) resolverNodes[effectiveNode.id] = effectiveNode
      const visualPosition = getFloorStackedPosition({
        node: effectiveNode,
        nodes: resolverNodes,
        position,
        // 3D drags publish the pointer-decided surface cap with their live
        // transform; honoring it here keeps this system's per-frame Y in
        // agreement with the tool's preview (no deck/floor flicker).
        maxElevation: liveTransform?.supportElevationCap,
      })
      mesh.position.y = visualPosition[1]
    }

    for (const id of overrides.keys())
      if (sceneRegistry.mounted.has(id)) pending.add(id as AnyNodeId)
    for (const id of transforms.keys())
      if (sceneRegistry.mounted.has(id)) pending.add(id as AnyNodeId)
    for (const id of pending) applyLift(id)
    pending.clear()
  }, 1)

  useFrame(() => {
    for (const id of consumed) clearDirty(id)
    consumed.clear()
  }, 2)

  return null
}
