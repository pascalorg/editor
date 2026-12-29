import {
  type AnyNode,
  type AnyNodeId,
  areSemanticValuesEqual,
  changedNodeKeys,
  floorConstructionLift,
  getRenderableSlabPolygon,
  hasNativeTrait,
  isDrapedSurface,
  isFloorPlate,
  isNativeSlab,
  isNativeWall,
  prepareSlabPolygonContext,
  queryNodes,
  queryWalls,
  type SlabNode,
  scopeSlabPolygonContext,
  slabPolygonContextChanges,
  slabPolygonContextForLevel,
  verticalLevelIndexes,
  wallThroughCuts,
} from '@pascal-app/core'
import { laterSlabCover, slabFinishVariant } from './finish-depth'

type Nodes = Record<string, AnyNode>
type CachedLevel = {
  prepared: ReturnType<typeof prepareSlabPolygonContext>
  slabs: Map<AnyNodeId, { node: SlabNode; polygon: SlabNode['polygon']; geometry: unknown[] }>
}

// Compare only changed records. In particular a level's children array changes
// for unrelated furniture inserts, and renaming a wall leaves every seam intact.
function inputs(node: AnyNode | undefined) {
  if (!node) return null
  if (node.type === 'level')
    return [node.type, node.parentId, node.level, node.height, node.baseElevation]
  if (node.type === 'building') return [node.type, node.parentId, node.position, node.rotation]
  if (node.type === 'site') return [node.type, node.terrain, node.terrainVersion]
  if (isGroundPart(node)) return [node]
  return isNativeWall(node)
    ? [
        node.type,
        node.parentId,
        node.start,
        node.end,
        node.thickness,
        node.justification,
        node.curveOffset,
        node.supportSlabId,
        node.supportOffset,
        node.height,
        node.endHeightOffset,
        node.topProfile,
        node.top,
        node.visible,
        node.wallType,
        node.underpinning?.rim,
        node.underpinning?.stem,
        node.fillToTerrain,
      ]
    : isNativeSlab(node)
      ? [
          node.type,
          node.parentId,
          node.polygon,
          node.holes,
          node.elevation,
          node.thickness,
          node.recessed,
          node.support,
          node.plateRole,
          node.fillToTerrain,
          node.terrainMode,
          node.floorHeight,
          node.referenceFloorElevation,
          node.foundation,
          node.boundary,
          node.zoneIds,
          // A base plate's edge finish shows on the plates over it; other paint stays on its slab.
          node.plateRole === 'base' ? node.slots : undefined,
          node.visible,
        ]
      : hasNativeTrait(node, 'wallCut')
        ? [node.type, node.parentId, node.position, node.width, node.height, node.verticalAnchor]
        : node.type === 'zone'
          ? [
              node.type,
              node.parentId,
              node.spaceRole,
              node.hasFloor,
              node.polygon,
              node.holes,
              node.floor,
              node.floorStepFinish,
              node.floorStepOverrides,
              node.floorEdgeFinish,
              // a deck's plate is its boards and frame (`buildDeckMeshParts`)
              node.roomType,
              node.decking,
            ]
          : null
}

/** What the ground is made of beside the site's own heightfield: a draped surface follows it. */
function isGroundPart(node: AnyNode) {
  return node.type === 'terrain-tile' || node.type === 'terrain-break' || node.type === 'ramp'
}

function affectedLevels(before: Nodes, after: Nodes, ids: Iterable<string>) {
  const local = new Set<string>()
  const wallLevels = new Set<string>()
  let stackChanged = false
  function visit(node: AnyNode | undefined, nodes: Nodes) {
    if (!node) return
    if (isGroundPart(node)) {
      visit(node.parentId ? nodes[node.parentId] : undefined, nodes)
      return
    }
    if (node.type === 'site' || node.type === 'building' || node.type === 'level') {
      stackChanged = true
      if (node.type === 'level') local.add(node.id)
      else
        for (const level of queryNodes(nodes, {
          type: 'level',
          parentId: node.type === 'building' ? node.id : undefined,
        }))
          local.add(level.id)
      return
    }
    if (!node.parentId) return
    if (hasNativeTrait(node, 'wallCut')) {
      const host = nodes[node.parentId]
      if (isNativeWall(host) && host.parentId) local.add(host.parentId)
    } else if (isNativeWall(node) || isNativeSlab(node) || node.type === 'zone') {
      local.add(node.parentId)
      if (isNativeWall(node)) wallLevels.add(node.parentId)
      if (isNativeSlab(node) && node.plateRole === 'base') stackChanged = true
    }
  }
  for (const id of ids) {
    if (areSemanticValuesEqual(inputs(before[id]), inputs(after[id]))) continue
    visit(before[id], before)
    visit(after[id], after)
  }
  const levels = new Set(local)
  if (wallLevels.size || stackChanged)
    for (const nodes of [before, after]) {
      const index = verticalLevelIndexes(nodes)
      if (!index.active) continue
      if (stackChanged) {
        // A changed datum can move a slab into or out of any crossing in the stack.
        for (const id of index.crossedLevels.keys()) levels.add(id)
        for (const id of index.topLevel.keys()) levels.add(id)
      } else
        for (const levelId of wallLevels) {
          // A wall also moves the miters of its neighbours. Follow their old and
          // new vertical memberships, including walls removed by this commit.
          for (const wall of queryWalls(nodes, levelId)) {
            const membership = index.members.get(wall.id)
            if (!membership) continue
            for (const id of membership.crossed) levels.add(id)
            for (const id of membership.top) levels.add(id)
          }
        }
    }
  return { levels, local }
}

export function createSlabDependencyTracker(initialNodes: Nodes) {
  const cache = new Map<string, CachedLevel>()
  let previous = initialNodes

  function refresh(nodes: Nodes, levels: Set<string>, local: Set<string>, seed = false) {
    const dirty: AnyNodeId[] = []
    for (const levelId of levels) {
      const siblings = queryNodes(nodes, { type: 'slab', parentId: levelId }).filter(isNativeSlab)
      if (!siblings.length) {
        cache.delete(levelId)
        continue
      }
      const level = nodes[levelId]
      const building = level?.parentId ? nodes[level.parentId] : undefined
      const transform =
        building?.type === 'building' ? [building.id, building.position, building.rotation] : null
      const cached = cache.get(levelId)
      const context = slabPolygonContextForLevel(level ?? null, (id) => nodes[id], siblings)
      const prepared = prepareSlabPolygonContext(context, cached?.prepared)
      const affected = cached ? slabPolygonContextChanges(cached.prepared, prepared) : () => true
      const slabs: CachedLevel['slabs'] = new Map()
      const vertical = seed ? verticalLevelIndexes(nodes) : null
      const needsCuts =
        !vertical || vertical.crossedLevels.has(levelId) || vertical.topLevel.has(levelId)
      // Drawn slabs in the order of their storey: a later one hides the top of those it lies on.
      const order = new Map(
        (level && 'children' in level ? level.children : []).map((id, i) => [id as string, i]),
      )
      const drawn = siblings
        .filter((slab) => !isFloorPlate(slab) && order.has(slab.id))
        .sort((a, b) => order.get(a.id)! - order.get(b.id)!)
      const topOf = (slab: SlabNode) => slab.elevation + floorConstructionLift(nodes, slab)
      for (const slab of siblings) {
        const prior = cached?.slabs.get(slab.id)
        const plate = isFloorPlate(slab)
        const polygon =
          prior?.node === slab && !affected(slab)
            ? prior.polygon
            : getRenderableSlabPolygon(slab, scopeSlabPolygonContext(slab, prepared))
        const lift = plate ? 0 : floorConstructionLift(nodes, slab)
        const geometry = [
          polygon,
          slabFinishVariant(slab, siblings),
          needsCuts ? wallThroughCuts(slab, nodes) : [],
          slab.elevation + lift,
          slab.thickness,
          slab.recessed,
          isDrapedSurface(slab) || (slab.fillToTerrain && !slab.recessed) ? transform : null,
          isDrapedSurface(slab),
          drawn.length > 1 ? laterSlabCover(slab, drawn, topOf) : [],
        ]
        slabs.set(slab.id, { node: slab, polygon, geometry })
        // Plates also draw room finishes, partitions and openings on their level, and a draped
        // surface the ground under it.
        if (
          ((plate || isDrapedSurface(slab)) && local.has(levelId)) ||
          !areSemanticValuesEqual(prior?.geometry, geometry)
        )
          dirty.push(slab.id)
      }
      cache.set(levelId, { prepared, slabs })
    }
    return dirty
  }

  return (nodes: Nodes, ids: Iterable<string> = changedNodeKeys(previous, nodes)) => {
    const { levels, local } = affectedLevels(previous, nodes, ids)
    // Seed only edited levels from the retained boundary. Mounting a large document
    // must not synchronously compute every slab polygon a second time.
    const missing = new Set([...levels].filter((level) => !cache.has(level)))
    if (missing.size) refresh(previous, missing, new Set(), true)
    previous = nodes
    return refresh(nodes, levels, local)
  }
}
