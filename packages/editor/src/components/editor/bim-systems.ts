'use client'
import {
  type AnyNode,
  type AnyNodeId,
  inspectionInfo,
  sceneRoles,
  useScene,
  useSceneNodeSelector,
} from '@pascal-app/core'
import { requestViewerFrame, useViewer } from '@pascal-app/viewer'
import { useMemo } from 'react'
import { create } from 'zustand'
import { onLevelNavigation } from '../../lib/level-selection'
import { buildBuildingSystems, type SystemGroup } from './building-systems'

export type { SystemGroup } from './building-systems'

/** An interface, so that a signature inferred from it names it instead of spelling out every node. */
export interface Graph {
  [id: string]: AnyNode
}
type Collections = Parameters<typeof buildBuildingSystems>[1]
let last:
  | { nodes: Graph; collections: Collections; result: ReturnType<typeof buildBuildingSystems> }
  | undefined
export function systemIndex(nodes: Graph, collections: Collections) {
  if (last && nodes === last.nodes && collections === last.collections) return last.result
  const result = buildBuildingSystems(nodes, collections)
  last = { nodes, collections, result }
  return result
}

// Enumeration tells useSceneNodeSelector to subscribe to the whole document,
// including additions outside collections. Keep the selector stable on rerenders.
function systemNodes(nodes: Graph) {
  void Object.keys(nodes)
  return nodes
}
const noNodes = () => null
export function useSystemNodes(enabled: boolean) {
  return useSceneNodeSelector<Graph | null>(enabled ? systemNodes : noNodes)
}

export function useBuildingSystems() {
  const collections = useScene((s) => s.collections)
  const nodes = useSceneNodeSelector(systemNodes)
  return useMemo(() => systemIndex(nodes, collections), [nodes, collections])
}
export const useBimFocus = create<{ key: string | null; pick: 'system' | 'component' }>(() => ({
  key: null,
  pick: 'system',
}))
export const useObjectIsolation = create<{ ids: AnyNodeId[] | null; searchHit?: AnyNodeId }>(
  () => ({ ids: null }),
)

// A single search result can be below a slab, inside a wall or under the roof.
// Exit on selection changes, unlike explicit isolation of a filtered list.
export function inspectSearchResult(id: AnyNodeId) {
  useObjectIsolation.setState({ ids: [id], searchHit: id })
}
export function leaveSearchResult() {
  if (useObjectIsolation.getState().searchHit) clearObjectIsolation()
}
export function clearObjectIsolation() {
  useObjectIsolation.setState({ ids: null, searchHit: undefined })
}

// Floor controls return from temporary isolation. The underlying view (cut,
// X-ray, etc.) survives unless it would leave a non-roof storey in Roof mode.
export function watchInspectionLevels(
  index: ReturnType<typeof buildBuildingSystems>,
  title: string,
  restore: (leaveRoof: boolean) => void,
) {
  return onLevelNavigation((levelId) => {
    const focused = useBimFocus.getState().key !== null
    const isolated = useObjectIsolation.getState().ids !== null
    const leaveRoof =
      title === 'Roof' &&
      !index.entries.some(
        (row) =>
          row.levelId === levelId &&
          (sceneRoles.roof.entry(row) || sceneRoles.roofSegment.entry(row)),
      )
    if (focused) useBimFocus.setState({ key: null })
    if (isolated) clearObjectIsolation()
    if (focused || isolated || leaveRoof) restore(leaveRoof)
  })
}

export function focusSystem(group: SystemGroup | null) {
  clearObjectIsolation()
  useViewer.getState().setSelection({ selectedIds: [] })
  useBimFocus.setState({ key: group?.key ?? null })
  requestViewerFrame()
}
export function groupAtHit(id: AnyNodeId) {
  const { key, pick } = useBimFocus.getState()
  if (pick !== 'system') return
  const nodes = useScene.document.view().nodes
  const state = useScene.getState()
  const root = state.rootNodeIds[0]
  if (!root || !inspectionInfo(nodes[root])) return
  const index = systemIndex(nodes, state.collections)
  const leaf = index.membership.get(id)
  if (!leaf || !['mep', 'roof'].includes(leaf.category) || key === leaf.key) return
  // Batches of tile courses can span multiple planes. Reveal the fitted
  // surfaces on the first hit so a second hit can pick the actual deck.
  // An intentional visit to Tile finishes, or Part mode, still picks the batch.
  if (
    leaf.category === 'roof' &&
    (nodes[id]?.metadata?.bim as { category?: string } | undefined)?.category === 'roof-tile'
  ) {
    const levelId = index.byId.get(id)?.levelId
    const level = levelId && nodes[levelId]
    if (level && sceneRoles.level.node(level)) {
      for (const roofId of level.children) {
        const roof = nodes[roofId]
        if (!sceneRoles.roof.node(roof) || !index.physical.has(roof.id)) continue
        for (const childId of roof.children) {
          const part = nodes[childId]
          if (
            !sceneRoles.roofSegment.node(part) ||
            !part.fittedSurface ||
            part.roofType !== 'shed' ||
            part.roofSystem === 'glazed' ||
            !index.physical.has(part.id)
          )
            continue
          const surfaces = index.membership.get(part.id)
          if (surfaces?.category === 'roof') return surfaces
        }
      }
    }
  }
  if (leaf.bucket) return key === leaf.parentKey ? undefined : index.byKey.get(leaf.parentKey!)
  return leaf
}
