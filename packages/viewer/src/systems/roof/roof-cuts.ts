import {
  type AnyNode,
  type CutIntent,
  type CutPublisher,
  cutRing,
  cutsOnHost,
  getActiveRoofHeight,
  nodeRegistry,
  type RoofNode,
  type RoofSegmentNode,
  roofWallsFilled,
  throughCut,
} from '@pascal-app/core'
import * as THREE from 'three'
import type { RoofCut, RoofCuts } from './roof-recipe'

/** Preserve the actual solid through the worker boundary. A peaked or tilted cut cannot
 * be reconstructed by extruding its plan projection. */
export function solidCut(
  host: AnyNode,
  geometry: THREE.BufferGeometry | null,
  surfaceId = 'top',
): CutIntent[] {
  if (!geometry) return []
  try {
    geometry.computeBoundingBox()
    const { min, max } = geometry.boundingBox!
    if (!Number.isFinite(min.x)) return []
    const lo = surfaceId.startsWith('face:') ? min.y : min.z
    const hi = surfaceId.startsWith('face:') ? max.y : max.z
    const intent = throughCut(host.id, surfaceId, [
      [min.x, lo],
      [max.x, lo],
      [max.x, hi],
      [min.x, hi],
    ])
    const position = geometry.getAttribute('position')
    intent.solid = {
      positions: Array.from({ length: position.count * 3 }, (_, i) =>
        position.getComponent(Math.floor(i / 3), i % 3),
      ),
      indices: geometry.index ? Array.from(geometry.index.array) : undefined,
    }
    return [intent]
  } finally {
    geometry.dispose()
  }
}

export function roofCutIntents(
  segment: RoofSegmentNode,
  child: AnyNode,
  nodes: Record<string, AnyNode>,
  fallback?: CutPublisher,
) {
  return cutsOnHost(segment, child, nodes, (node, ctx) => {
    const v1 = nodeRegistry.forNode(node)?.capabilities.roofAccessory
    if (v1?.buildCut)
      return solidCut(
        segment,
        v1.buildCut(node, segment),
        v1.cutScope === 'wall' ? 'face:wall' : 'top',
      )
    return fallback?.(node, ctx) ?? []
  })
}

/** What the walls attached to its roof take out of a segment's own walls, whose place they fill. */
function attachedWallCuts(segment: RoofSegmentNode, nodes: Record<string, AnyNode>): RoofCut[] {
  const half = segment.wallThickness / 2
  const tall = segment.wallHeight + getActiveRoofHeight(segment) + 10
  return roofWallsFilled(segment, nodes).map(({ axis, at, from, to }) => {
    const [along, across] = [to - from + 2 * half + 0.02, 2 * half + 0.04]
    const box = new THREE.BoxGeometry(
      ...(axis === 'x' ? [across, 2 * tall, along] : [along, 2 * tall, across]),
    )
    const mid = (from + to) / 2
    box.translate(axis === 'x' ? at : mid, 0, axis === 'x' ? mid : at)
    const cut: RoofCut = {
      positions: Array.from(box.getAttribute('position').array),
      indices: Array.from(box.index!.array),
      scope: 'wall',
    }
    box.dispose()
    return cut
  })
}

/** Both the live and the worker path consume these same segment-local brushes. */
export function resolveRoofCuts(
  nodes: Record<string, AnyNode>,
  host: RoofNode | RoofSegmentNode,
  fallback?: CutPublisher,
): RoofCuts {
  const cuts: RoofCuts = {}
  const segments = host.type === 'roof-segment' ? [host] : host.children.map((id) => nodes[id])
  for (const segment of segments) {
    if (segment?.type !== 'roof-segment') continue
    const filled = attachedWallCuts(segment, nodes)
    if (filled.length) cuts[segment.id] = filled
    for (const id of segment.children ?? []) {
      const child = nodes[id]
      if (!child || child.metadata?.isTransient) continue
      for (const cut of roofCutIntents(segment, child, nodes, fallback)) {
        let solid = cut.solid
        if (!solid && cut.host.surfaceId === 'top' && cut.depth === 'through') {
          const shape = new THREE.Shape(
            cutRing(cut.shape).map(([x, z]) => new THREE.Vector2(x, -z)),
          )
          const height =
            segment.wallHeight +
            getActiveRoofHeight(segment) +
            segment.deckThickness +
            segment.shingleThickness +
            2
          const geometry = new THREE.ExtrudeGeometry(shape, { depth: height, bevelEnabled: false })
          geometry.rotateX(-Math.PI / 2).translate(0, -1, 0)
          solid = solidCut(segment, geometry)[0]?.solid
        }
        if (!solid) continue
        cuts[segment.id] ??= []
        cuts[segment.id]!.push({
          ...solid,
          scope: cut.host.surfaceId.startsWith('face:') ? 'wall' : 'all',
        })
      }
    }
  }
  return cuts
}
