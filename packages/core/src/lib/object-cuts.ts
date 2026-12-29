import { nodeRegistry } from '../registry/registry'
import type { CutsContext, GeometryContext } from '../registry/types'
import { nodeQueryOrder, queryNodes, readOnlyNodeRecord } from '../runtime/node-queries'
import { readerOf } from '../runtime/reader'
import type {
  AnyNode,
  CeilingNode,
  CutIntent,
  ItemNode,
  LevelNode,
  RockNode,
  SlabNode,
} from '../schema'
import { isNativeSlab } from '../schema/element-base-kinds'
import { getScaledDimensions, isRecessed } from '../schema/nodes/item'
import { posedNode } from '../store/shown-tree'
import { useDrawnTransforms } from '../store/use-live-transforms'
import { createCutterHostResolver, resolveCutterHost } from './cutter-host'
import { cutRing, cutsOnHost, throughCut } from './host-cuts'
import { rockHolesIn, rockSiteChain, rocksOf } from './rock-cuts'
import { effectiveBuilding, effectiveRock } from './rock-live'

type Surface = CeilingNode | SlabNode
type Nodes = Readonly<Record<string, AnyNode>>
type Ring = [number, number][]
type ItemCutter = NonNullable<NonNullable<ItemNode['source']>['manifest']['cutters']>[number]

/** What shapes a Site's ground besides its own field: a rock stands on all of it. */
const TERRAIN_PART_TYPES = ['terrain-tile', 'terrain-break', 'ramp'] as const

/** The node as a gesture shows it now, for what others are built from: builders read only what they are given. */
export function getEffectiveCutterNode(node: AnyNode): AnyNode {
  if (node.type === 'rock') return effectiveRock(node)
  if (node.type === 'building') return effectiveBuilding(node)
  const effective = posedNode(node)
  const live = useDrawnTransforms.getState().get(node.id)
  if (!live || live.hostLocal || effective.type !== 'item') return effective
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
 * Site's terrain with its tiles, breaks and ramps, and its rocks. Rocks cut slabs instead of
 * climbing them.
 */
function rockNeighbourhood(surface: Surface, context: GeometryContext): Record<string, AnyNode> {
  if (!isNativeSlab(surface)) return {}
  const resolve = (id: string) => context.resolve(id as AnyNode['id'])
  const chain = rockSiteChain(context.parent ?? undefined, resolve)
  if (!chain) return {}
  const { site, building } = chain
  const children = (ids: readonly string[]) =>
    ids.map(resolve).filter((node): node is AnyNode => !!node)
  const byId = (nodes: AnyNode[]) => Object.fromEntries(nodes.map((node) => [node.id, node]))
  const siteChildren = byId(children(site.children))
  const rocks = rocksOf(site.id, siteChildren)
  if (!rocks.length) return {}
  const levels = queryNodes<LevelNode>(byId(children(building.children)), { type: 'level' })
  // Upper storeys inherit the construction lifts of the storeys below.
  const construction = levels.flatMap((storey) => children(storey.children))
  const zones = construction.flatMap((node) =>
    isNativeSlab(node) ? children(node.zoneIds ?? []) : [],
  )
  const terrainParts = queryNodes(siteChildren, { type: TERRAIN_PART_TYPES })
  return byId([building, site, ...levels, ...construction, ...zones, ...terrainParts, ...rocks])
}

/** Only the host's neighbourhood is needed, as the context shows it. */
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
    const node = context.resolve(id as AnyNode['id'])
    if (node) nodes[node.id] = node
  }
  return nodes
}

const cutterName = (cutter: ItemCutter) =>
  cutter.host === 'mounted' ? 'cutout' : `cut:${cutter.host}`

/** An item's own plan point in its parent's frame. */
function planPointOf(node: ItemNode) {
  const cos = Math.cos(node.rotation[1]),
    sin = Math.sin(node.rotation[1])
  return (x: number, z: number): [number, number] => [
    node.position[0] + x * cos + z * sin,
    node.position[2] - x * sin + z * cos,
  ]
}

/** The hole one cutter leaves in its host, or null where it does not reach through it. */
function cutterHoleOnSurface(node: ItemNode, cutter: ItemCutter, surface: Surface): Ring | null {
  // Item Y is relative to its support: floor elevation is added by the viewer,
  // while a ceiling child already lives in the ceiling's local frame.
  const minY = node.position[1] + Math.min(cutter.minY * node.scale[1], cutter.maxY * node.scale[1])
  const maxY = node.position[1] + Math.max(cutter.minY * node.scale[1], cutter.maxY * node.scale[1])
  const bottom = isNativeSlab(surface) ? -surface.thickness : 0
  if (minY > 1e-5 || maxY < bottom - 1e-5) return null
  const point = planPointOf(node)
  return cutter.polygon.map(([x, z]) => point(x! * node.scale[0], z! * node.scale[2]))
}

type HostOf = (node: AnyNode, name: string) => AnyNode | undefined

function itemCutsBy(node: AnyNode, host: AnyNode | undefined, hostOf: HostOf): CutIntent[] {
  if (node.type !== 'item') return []
  const cutters = node.source?.manifest.cutters ?? []
  if (!cutters.length && !isRecessed(node)) return []
  if (!cutters.length && node.parentId) {
    // Leave a lip under the trim.
    const [width, , depth] = getScaledDimensions(node)
    const x = (width / 2) * 0.82,
      z = (depth / 2) * 0.82
    const point = planPointOf(node)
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
    const surface = hostOf(node, cutterName(cutter))
    if (!surface || (host && host.id !== surface.id)) return []
    const floor = isNativeSlab(surface)
    if (!floor && surface.type !== 'ceiling') return []
    const ring = cutterHoleOnSurface(node, cutter, surface)
    return ring ? [throughCut(surface.id, floor ? 'top' : 'underside', ring)] : []
  })
}

export function itemCuts(node: AnyNode, { nodes, host }: CutsContext): CutIntent[] {
  return itemCutsBy(node, host, (child, name) => resolveCutterHost(child, name, nodes))
}

export function rockCuts(node: AnyNode, { nodes, host }: CutsContext): CutIntent[] {
  if (!isNativeSlab(host) || node.visible === false) return []
  return rockHolesIn(host, node as RockNode, nodes).map((ring) => throughCut(host.id, 'top', ring))
}

/** `floorItems` stand on the surface's level, `hostOf` finds what each of their cutters opens. */
function holesOn(
  surface: Surface,
  nodes: Nodes,
  floorItems: readonly AnyNode[],
  hostOf: HostOf,
): Ring[] {
  const floor = isNativeSlab(surface)
  const candidates = queryNodes(nodes, { parentId: surface.id })
  if (floor) {
    candidates.push(...floorItems)
    candidates.sort(
      (a, b) => (nodeQueryOrder(nodes, a.id) ?? 0) - (nodeQueryOrder(nodes, b.id) ?? 0),
    )
  }
  const cuts = candidates.flatMap((child) => {
    const capabilities = nodeRegistry.forNode(child)?.capabilities
    // An item answers through `hostOf`, which a whole pass resolves once for all its surfaces.
    if (capabilities?.cuts && capabilities.cuts !== itemCuts)
      return cutsOnHost(surface, child, nodes)
    // API v1 plugins can still supply a projected outline.
    const ring = !floor && !capabilities?.cuts && capabilities?.ceilingCut?.buildCeilingHole(child)
    return ring
      ? [throughCut(surface.id, 'underside', ring)]
      : itemCutsBy(child, surface, hostOf).filter((cut) => cut.host.nodeId === surface.id)
  })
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

const levelItems = (surface: Surface, nodes: Nodes) =>
  isNativeSlab(surface) && surface.parentId
    ? queryNodes(nodes, { parentId: surface.parentId, type: 'item' })
    : []

export function hostedCutterHoles(surface: Surface, nodes: Nodes): Ring[] {
  return holesOn(surface, nodes, levelItems(surface, nodes), (node, name) =>
    resolveCutterHost(node, name, nodes),
  )
}

export function withHostedCutterHoles<T extends Surface>(surface: T, nodes: Nodes): T {
  const holes = hostedCutterHoles(surface, nodes)
  return holes.length ? { ...surface, holes: [...surface.holes, ...holes] } : surface
}

/**
 * The record a whole pass reads, while nothing edits it: a plain one is indexed once. A tracked one
 * stays as it is, for it records what each query selects instead of a read of every node.
 */
export function passRecord(nodes: Nodes): Nodes {
  return readerOf(nodes) ? nodes : readOnlyNodeRecord(nodes)
}

export type HostedCutterHoleLookup = {
  hostedCutterHoles(surface: Surface): Ring[]
  withHostedCutterHoles<T extends Surface>(surface: T): T
}

/**
 * `hostedCutterHoles` for a pass over many surfaces: the host of every cutter is found once, not
 * again for each surface of its level. Give it the surfaces as authored, without their construction
 * lift, as for `hostedCutterHoles`.
 */
export function createHostedCutterHoleLookup(
  scene: Nodes,
  getBaseLift?: (base: SlabNode) => number,
): HostedCutterHoleLookup {
  const nodes = passRecord(scene)
  const hostOf = createCutterHostResolver(nodes, getBaseLift)
  const levels = new Map<string, { bySlab: Map<string, AnyNode[]>; anySlab: AnyNode[] }>()
  const cuttersOnLevel = (surface: Surface) => {
    const levelId = surface.parentId ?? ''
    let level = levels.get(levelId)
    if (level) return level
    level = { bySlab: new Map(), anySlab: [] }
    levels.set(levelId, level)
    for (const item of levelItems(surface, nodes)) {
      const publish = nodeRegistry.forNode(item)?.capabilities.cuts
      if (publish && publish !== itemCuts) {
        level.anySlab.push(item)
        continue
      }
      const cutters = item.type === 'item' ? (item.source?.manifest.cutters ?? []) : []
      const hosts = new Set(cutters.map((cutter) => hostOf(item, cutterName(cutter))?.id))
      for (const id of hosts) {
        if (!id) continue
        const items = level.bySlab.get(id)
        if (items) items.push(item)
        else level.bySlab.set(id, [item])
      }
    }
    return level
  }
  const holes = (surface: Surface): Ring[] => {
    if (!isNativeSlab(surface)) return holesOn(surface, nodes, [], hostOf)
    const { bySlab, anySlab } = cuttersOnLevel(surface)
    return holesOn(surface, nodes, [...(bySlab.get(surface.id) ?? []), ...anySlab], hostOf)
  }
  return {
    hostedCutterHoles: holes,
    withHostedCutterHoles: (surface) => {
      const cut = holes(surface)
      return cut.length ? { ...surface, holes: [...surface.holes, ...cut] } : surface
    },
  }
}
