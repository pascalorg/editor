'use client'

import {
  type AnyNode,
  type AnyNodeId,
  findLevelAncestorId,
  isFenceFeatureNode,
  nodeRegistry,
  queryNodes,
  sceneRegistry,
  useDrawnOverrides,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { useFrame } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import type { Object3D } from 'three'
import { resolveFenceLiftElevationForNodes, resolveFenceSupportSlabId } from './lift'
import type { FenceNode } from './schema'

function followsSurfaces(fence: FenceNode): boolean {
  return (fence.path?.length ?? 0) >= 2 || Math.abs(fence.curveOffset ?? 0) > 1e-4
}

function supportLevels(nodes: Record<AnyNodeId, AnyNode>, fences: FenceNode[]) {
  const levels = new Map<AnyNodeId, AnyNodeId>()
  if (!fences.some(followsSurfaces)) return levels
  const types = new Set(['slab'])
  for (const [kind, definition] of nodeRegistry.kindEntries())
    if (kind !== 'fence' && definition.capabilities.surfaces?.top) types.add(kind)
  for (const node of queryNodes(nodes, { type: [...types] })) {
    const level = findLevelAncestorId(node.id as AnyNodeId, nodes)
    if (level) levels.set(node.id as AnyNodeId, level as AnyNodeId)
  }
  return levels
}

function markFenceAndChildren(id: AnyNodeId) {
  const state = useScene.getState()
  state.markDirty(id)
  const node = useScene.document.get(id)
  if (node?.type === 'fence')
    for (const childId of node.children ?? []) state.markDirty(childId as AnyNodeId)
}

const FenceSystems = () => {
  const outputs = useRef(new Map<AnyNodeId, Object3D | null>())
  const levels = useRef(new Map<AnyNodeId, AnyNodeId>())
  const scanned = useRef({ registry: -1, geometry: -1, levels: levels.current })

  useEffect(() => {
    const initial = useScene.document.retainedView().nodes
    levels.current = supportLevels(initial, queryNodes<FenceNode>(initial, { type: 'fence' }))
    const unsubscribe = useScene.subscribeChanges((state, previous, ids) => {
      const previousNodes = previous.nodes
      const currentNodes = state.nodes
      if (currentNodes === previousNodes) return
      const fences = queryNodes<FenceNode>(currentNodes, { type: 'fence' })
      const previousLevels = levels.current
      const currentLevels = supportLevels(currentNodes, fences)
      const changedLevels = new Set<AnyNodeId>()
      for (const id of new Set([...previousLevels.keys(), ...currentLevels.keys()])) {
        if (
          previousNodes[id] === currentNodes[id] &&
          previousLevels.get(id) === currentLevels.get(id)
        )
          continue
        const oldLevel = previousLevels.get(id)
        const newLevel = currentLevels.get(id)
        if (oldLevel) changedLevels.add(oldLevel)
        if (newLevel) changedLevels.add(newLevel)
      }
      for (const id of ids) {
        const before = previousNodes[id as AnyNodeId]
        const after = currentNodes[id as AnyNodeId]
        if (before === after) continue
        if (after?.type === 'fence') markFenceAndChildren(after.id)
        if (before?.type === 'fence' || after?.type === 'fence') {
          for (const neighbor of fences) {
            if (neighbor.id === id) continue
            for (const changed of [before, after]) {
              if (changed?.type !== 'fence' || changed.parentId !== neighbor.parentId) continue
              if (
                [changed.start, changed.end].some((point) =>
                  [neighbor.start, neighbor.end].some(
                    (other) => Math.hypot(point[0] - other[0], point[1] - other[1]) < 0.001,
                  ),
                )
              ) {
                markFenceAndChildren(neighbor.id)
                break
              }
            }
          }
        }
        if (isFenceFeatureNode(before) && before.parentId)
          markFenceAndChildren(before.parentId as AnyNodeId)
        if (isFenceFeatureNode(after) && after.parentId)
          markFenceAndChildren(after.parentId as AnyNodeId)
      }
      levels.current = currentLevels
      for (const fence of fences) {
        if (followsSurfaces(fence)) {
          const level = findLevelAncestorId(fence.id as AnyNodeId, currentNodes)
          if (level && changedLevels.has(level as AnyNodeId)) markFenceAndChildren(fence.id)
        } else if (resolveFenceSupportSlabId(fence) || fence.supportSurfaceNodeId) {
          const previous = previousNodes[fence.id as AnyNodeId] as FenceNode | undefined
          if (
            previous?.supportSurfaceNodeId !== fence.supportSurfaceNodeId ||
            (fence.supportSurfaceNodeId &&
              previousNodes[fence.supportSurfaceNodeId as AnyNodeId] !==
                currentNodes[fence.supportSurfaceNodeId as AnyNodeId]) ||
            resolveFenceLiftElevationForNodes(fence, currentNodes) !==
              resolveFenceLiftElevationForNodes(fence, previousNodes)
          )
            markFenceAndChildren(fence.id)
        }
      }
    })
    const unsubscribeLive = useDrawnOverrides.subscribe((state, previous) => {
      for (const id of new Set([...state.overrides.keys(), ...previous.overrides.keys()])) {
        if (state.overrides.get(id) === previous.overrides.get(id)) continue
        const node = useScene.document.get(id as AnyNodeId)
        if (node?.type === 'fence') markFenceAndChildren(node.id)
        if (isFenceFeatureNode(node) && node.parentId) {
          const before = previous.overrides.get(id) ?? {}
          const after = state.overrides.get(id) ?? {}
          const changedFields = new Set([...Object.keys(before), ...Object.keys(after)])
          const onlyGateAngle =
            node.type === 'fence-gate' &&
            [...changedFields].every((key) => key === 'openAngle' || before[key] === after[key])
          // Swinging a leaf does not change the opening cut or its sibling gates.
          if (!onlyGateAngle) markFenceAndChildren(node.parentId as AnyNodeId)
        }
      }
    })
    return () => {
      unsubscribeLive()
      unsubscribe()
      outputs.current.clear()
    }
  }, [])

  useFrame(() => {
    const registry = sceneRegistry.revision
    const geometry = useViewer.getState().geometryRevision
    const last = scanned.current
    if (last.registry === registry && last.geometry === geometry && last.levels === levels.current)
      return
    scanned.current = { registry, geometry, levels: levels.current }
    if (!levels.current.size) {
      outputs.current.clear()
      return
    }
    const changedLevels = new Set<AnyNodeId>()
    for (const [id, level] of levels.current) {
      const root = sceneRegistry.nodes.get(id as AnyNodeId)
      const output = root?.children.find((child) => child.userData.__fromGeometry) ?? null
      if (outputs.current.get(id) !== output) {
        outputs.current.set(id, output)
        changedLevels.add(level)
      }
    }
    for (const id of outputs.current.keys()) {
      if (!levels.current.has(id)) outputs.current.delete(id)
    }
    if (changedLevels.size === 0) return
    const nodes = useScene.document.retainedView().nodes
    for (const node of queryNodes<FenceNode>(nodes, { type: 'fence' })) {
      if (!followsSurfaces(node)) continue
      const level = findLevelAncestorId(node.id as AnyNodeId, nodes)
      if (level && changedLevels.has(level as AnyNodeId)) markFenceAndChildren(node.id)
    }
  }, 3)

  return null
}

export default FenceSystems
