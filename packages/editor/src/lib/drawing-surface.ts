import {
  type AnyNode,
  type AnyNodeId,
  floorConstructionLift,
  nodeRegistry,
  useScene,
  type WallNode,
  wallDraftFields,
} from '@pascal-app/core'
import { getLevelPresentationY, useViewer } from '@pascal-app/viewer'
import type { SnapLine } from '../components/tools/wall/wall-drafting'
import useEditor from '../store/use-editor'

/** What the armed tool draws on instead of a floor: a deck its railing goes round, by its defaults. */
export const drawingSurfaceId = (kind = useEditor.getState().tool) =>
  kind ? useEditor.getState().toolDefaults[kind]?.supportSurfaceNodeId : undefined

export function drawingSurface(
  nodes: Readonly<Record<string, AnyNode>> = useScene.getState().nodes,
  id: unknown = drawingSurfaceId(),
  levelId = useViewer.getState().selection.levelId,
  levelMode = useViewer.getState().levelMode,
) {
  if (typeof id !== 'string') return null
  const node = nodes[id as AnyNodeId]
  if (!node?.parentId || node.parentId !== levelId || node.visible === false) return null
  const top = nodeRegistry.forNode(node)?.capabilities?.surfaces?.top
  if (!top?.boundary) return null
  const position = (node as unknown as { position: number[] }).position
  const height = typeof top.height === 'function' ? top.height(node, { nodes }) : top.height
  return {
    id,
    boundary: top.boundary(node, 0.08),
    levelElevation: getLevelPresentationY(node.parentId, nodes, levelMode),
    elevation: (position?.[1] ?? 0) + height + floorConstructionLift(nodes, node),
  }
}

/** Its edges, for what is drawn on it to join. */
export function drawingSurfaceLines(): SnapLine[] {
  const surface = drawingSurface()
  return (surface?.boundary ?? []).map(
    (start, index, ring): SnapLine => ({
      object: 'node',
      id: surface!.id as WallNode['id'],
      ...wallDraftFields(),
      type: 'wall',
      parentId: null,
      visible: true,
      metadata: {},
      children: [],
      start: [start[0], start[1]],
      end: [...ring[(index + 1) % ring.length]!] as [number, number],
      frontSide: 'unknown',
      backSide: 'unknown',
    }),
  )
}
