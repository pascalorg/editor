import { nodeRegistry } from '../registry/registry'
import type { CutsContext, GeometryContext } from '../registry/types'
import { nodeQueryOrder, queryNodes } from '../runtime/node-queries'
import type { AnyNode, CeilingNode, CutIntent, LevelNode, RockNode, SlabNode } from '../schema'
import { isNativeSlab } from '../schema/element-base-kinds'
import { getScaledDimensions } from '../schema/nodes/item'
import { getEffectiveNode } from '../store/use-live-node-overrides'
import useLiveTransforms from '../store/use-live-transforms'
import { resolveCutterHost } from './cutter-host'
import { cutRing, cutsOnHost, throughCut } from './host-cuts'
import { rockHolesIn, rockSiteChain, rocksOf } from './rock-cuts'
import { effectiveBuilding, effectiveRock } from './rock-live'

type Surface = CeilingNode | SlabNode

export function getEffectiveCutterNode(node: AnyNode): AnyNode {
  const effective = getEffectiveNode(node)
  const live = useLiveTransforms.getState().get(node.id)
  if (!live || effective.type !== 'item') return effective
  // Ceiling drags publish building-local Y; the mounting depth stays host-relative.
  return {
    ...effective,
    position:
      effective.asset.attachTo === 'ceiling'
        ? [live.position[0], effective.position[1], live.position[2]]
        : live.position,
    rotation: [effective.rotation[0], live.rotation, effective.rotation[2]],
  }
}

/**
 * What a slab needs from its Site: the building's storey construction for its height, the
 * Site's terrain, and its rocks. Rocks cut slabs instead of climbing them.
 */
function rockNeighbourhood(surface: Surface, context: GeometryContext): Record<string, AnyNode> {
  if (!isNativeSlab(surface)) return {}
  const resolve = (id: string) =>
    context.sceneNodes
      ? context.sceneNodes[id as AnyNode['id']]
      : context.resolve(id as AnyNode['id'])
  const chain = rockSiteChain(context.parent ?? undefined, resolve)
  if (!chain) return {}
  const { site, building } = chain
  const children = (ids: readonly string[]) =>
    ids.map(resolve).filter((node): node is AnyNode => !!node)
  const rocks = children(site.children)
    .filter((node): node is RockNode => node.type === 'rock')
    .map((rock) => (context.sceneNodes ? rock : effectiveRock(rock)))
  if (!rocks.length) return {}
  const levels = children(building.children).filter(
    (node): node is LevelNode => node.type === 'level',
  )
  // Upper storeys inherit the construction lifts of the storeys below.
  const construction = levels.flatMap((storey) => children(storey.children))
  const zones = construction.flatMap((node) =>
    isNativeSlab(node) ? children(node.zoneIds ?? []) : [],
  )
  return Object.fromEntries(
    [
      context.sceneNodes ? building : effectiveBuilding(building),
      site,
      ...levels,
      ...construction,
      ...zones,
      ...rocks,
    ].map((node) => [node.id, node]),
  )
}

/** Only the host's neighbourhood is needed; pure builders need no scene store. */
export function cutterContextNodes(
  surface: Surface,
  context: GeometryContext,
): Record<string, AnyNode> {
  const nodes: Record<string, AnyNode> = {
    ...rockNeighbourhood(surface, context),
    [surface.id]: surface,
  }
  const parent = context.parent
  if (parent) nodes[parent.id] = parent
  for (const id of [
    ...(parent && 'children' in parent ? parent.children : []),
    ...('children' in surface ? surface.children : []),
  ]) {
    const node = context.sceneNodes
      ? context.sceneNodes[id as AnyNode['id']]
      : context.resolve(id as AnyNode['id'])
    if (node) nodes[node.id] = context.sceneNodes ? node : getEffectiveCutterNode(node)
  }
  return nodes
}

export function itemCuts(node: AnyNode, { nodes, host }: CutsContext): CutIntent[] {
  if (node.type !== 'item') return []
  const cutters = node.source?.manifest.cutters ?? []
  const recessed = node.asset?.recessed && node.asset.attachTo === 'ceiling'
  if (!cutters.length && !recessed) return []
  const cos = Math.cos(node.rotation[1]),
    sin = Math.sin(node.rotation[1])
  const point = (x: number, z: number): [number, number] => [
    node.position[0] + x * cos + z * sin,
    node.position[2] - x * sin + z * cos,
  ]
  if (!cutters.length && node.parentId) {
    // Leave a lip under the trim.
    const [width, , depth] = getScaledDimensions(node)
    const x = (width / 2) * 0.82,
      z = (depth / 2) * 0.82
    return [
      throughCut(node.parentId, 'underside', [
        point(-x, -z),
        point(x, -z),
        point(x, z),
        point(-x, z),
      ]),
    ]
  }
  return cutters.flatMap((cutter) => {
    const name = cutter.host === 'mounted' ? 'cutout' : `cut:${cutter.host}`
    const surface = resolveCutterHost(node, name, nodes)
    if (!surface || (host && host.id !== surface.id)) return []
    const floor = isNativeSlab(surface)
    if (!floor && surface.type !== 'ceiling') return []
    const minY =
      node.position[1] + Math.min(cutter.minY * node.scale[1], cutter.maxY * node.scale[1])
    const maxY =
      node.position[1] + Math.max(cutter.minY * node.scale[1], cutter.maxY * node.scale[1])
    if (minY > 1e-5 || maxY < (floor ? -surface.thickness : 0) - 1e-5) return []
    return [
      throughCut(
        surface.id,
        floor ? 'top' : 'underside',
        cutter.polygon.map(([x, z]) => point(x! * node.scale[0], z! * node.scale[2])),
      ),
    ]
  })
}

export function rockCuts(node: AnyNode, { nodes, host }: CutsContext): CutIntent[] {
  if (!isNativeSlab(host) || node.visible === false) return []
  return rockHolesIn(host, node as RockNode, nodes).map((ring) => throughCut(host.id, 'top', ring))
}

export function hostedCutterHoles(
  surface: Surface,
  nodes: Readonly<Record<string, AnyNode>>,
): [number, number][][] {
  const floor = isNativeSlab(surface)
  const candidates = queryNodes(nodes, { parentId: surface.id })
  if (floor && surface.parentId) {
    candidates.push(...queryNodes(nodes, { parentId: surface.parentId, type: 'item' }))
    candidates.sort(
      (a, b) => (nodeQueryOrder(nodes, a.id) ?? 0) - (nodeQueryOrder(nodes, b.id) ?? 0),
    )
  }
  const cuts = candidates.flatMap((child) =>
    cutsOnHost(surface, child, nodes, (node, ctx) => {
      if (node.type === 'item') return itemCuts(node, ctx)
      // API v1 plugins can still supply a projected outline.
      const ring =
        !floor && nodeRegistry.forNode(node)?.capabilities.ceilingCut?.buildCeilingHole(node)
      return ring ? [throughCut(surface.id, 'underside', ring)] : []
    }),
  )
  if (floor) {
    const level = nodes[surface.parentId ?? '']
    const siteId = nodes[level?.parentId ?? '']?.parentId
    if (siteId)
      for (const rock of rocksOf(siteId, nodes))
        cuts.push(...cutsOnHost(surface, rock, nodes, rockCuts))
  }
  return cuts
    .filter(
      (cut) => cut.host.surfaceId === (floor ? 'top' : 'underside') && cut.depth === 'through',
    )
    .map((cut) => cutRing(cut.shape))
}

export function withHostedCutterHoles<T extends Surface>(
  surface: T,
  nodes: Readonly<Record<string, AnyNode>>,
): T {
  const holes = hostedCutterHoles(surface, nodes)
  return holes.length ? { ...surface, holes: [...surface.holes, ...holes] } : surface
}
