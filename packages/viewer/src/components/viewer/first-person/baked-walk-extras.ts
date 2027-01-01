import {
  type AnyNode,
  coveredBelowGradeFootprints,
  getLevelElevations,
  heightAtSample,
  queryNodes,
  type Ring,
  sceneRegistry,
  type TerrainField,
  terrainFieldOf,
  terrainOverFloors,
} from '@pascal-app/core'
import { type Mesh, type Object3D, Vector3 } from 'three'
import { nodesOfSite } from '../../../lib/site-nodes'
import { installedContribution } from '../../../lib/viewer-contribution'
import type { SceneNodes } from './collider-nodes'
import { levelFallbackPlate } from './ground-colliders'
import { type DugOpening, openedGround } from './ground-openings'

type Nodes = Readonly<Record<string, AnyNode>>

/** An outline in the metres of the object that carries it, each corner at the height it lies at. */
export type BakedOutline = [x: number, y: number, z: number][]

/** The ground of a Site that shows no mesh of it: what holds a walker past the lot, or all over. */
export type BakedSiteGround = {
  /** Height of a plate that nothing drawn lies under: the datum, or the lowest shaped ground. */
  y: number
  /** Where the house has the ground open. What is dug into it is told by who dug it. */
  open: Ring[]
  /** Ground that is lower than the datum within the lot goes on at the datum past it. */
  lot?: Ring
}

/** What a walk of a file needs to know of an object, and cannot see in its meshes. */
export type BakedWalkExtras = {
  /** Where the node is dug into the ground, each outline at the height of the floor in it. */
  groundOpenings?: BakedOutline[]
  /** Owning Site id resolved for `groundOpenings`, or null when the scene has no Site. */
  groundOpeningsSiteId?: string | null
  /** Null marks a hidden Site whose ground was intentionally omitted (distinct from legacy files). */
  siteGround?: BakedSiteGround | null
  /** The plate that stands for the floor of a level that has none. */
  floorPlate?: BakedOutline
  /** Owning Site id resolved for `floorPlate`, or null when the level has no visible owning Site. */
  floorPlateSiteId?: string | null
}

function lowestOf(field: TerrainField): number {
  if (field.heightBounds) return field.heightBounds[0]
  let lowest = Number.POSITIVE_INFINITY
  for (let row = 0; row < field.rows; row++)
    for (let col = 0; col < field.cols; col++)
      lowest = Math.min(lowest, heightAtSample(field, col, row))
  return lowest
}

/**
 * What a walk of an export has to be told, by the node that carries it into the file and is left out
 * with it. It is read from the live scene, as the walk here reads it: the floor of some openings is
 * known from how the node is drawn.
 */
export function captureWalkExtras(nodes: Nodes): Map<string, BakedWalkExtras> {
  const extras = new Map<string, BakedWalkExtras>()
  const add = (id: string, more: BakedWalkExtras) => extras.set(id, { ...extras.get(id), ...more })
  const at = new Vector3()

  const addOpening = (
    site: Object3D | undefined,
    siteId: string | null,
    node: AnyNode,
    { ring, floor }: DugOpening,
  ) => {
    const root = sceneRegistry.nodes.get(node.id)
    if (!root) return
    root.updateWorldMatrix(true, false)
    const toNode = root.matrixWorld.clone().invert()
    const outline = ring.map(([x, z]): BakedOutline[number] => {
      at.set(x, 0, z)
      if (site) at.applyMatrix4(site.matrixWorld)
      at.setY(typeof floor === 'number' ? floor : floor(x, z))
      return at.applyMatrix4(toNode).toArray()
    })
    add(node.id, {
      groundOpenings: [...(extras.get(node.id)?.groundOpenings ?? []), outline],
      groundOpeningsSiteId: siteId,
    })
  }

  const sites = queryNodes(nodes, { type: 'site' })
  // A scene that has no Site is read as one.
  if (sites.length === 0)
    for (const [node, opening] of openedGround(nodes, null))
      addOpening(undefined, null, node, opening)
  for (const site of sites) {
    if (site.type !== 'site') continue
    // A hidden Site takes its ground and openings with it; record null so the reader does not
    // mistake the export for a legacy file and synthesize a ground plate over its pits.
    if (site.visible === false) {
      add(site.id, { siteGround: null })
      continue
    }
    const own = nodesOfSite(nodes, site.id) as SceneNodes
    const root = sceneRegistry.nodes.get(site.id)
    root?.updateWorldMatrix(true, false)
    const field = terrainFieldOf(site, nodes)
    for (const [node, opening] of openedGround(own, field)) addOpening(root, site.id, node, opening)
    const y = field ? Math.min(0, lowestOf(field)) : 0
    const lot = site.polygon?.points
    add(site.id, {
      siteGround: {
        y,
        open: [...coveredBelowGradeFootprints(own), ...(field ? terrainOverFloors(own) : [])],
        ...(y < 0 && lot && lot.length >= 3 ? { lot } : {}),
      },
    })
  }

  const elevations = getLevelElevations(nodes as SceneNodes)
  for (const level of queryNodes(nodes, { type: 'level' })) {
    if (level.type !== 'level' || level.visible === false) continue
    if (elevations.get(level.id)?.baseY !== 0) continue
    const plate = levelFallbackPlate(level, nodes as SceneNodes)
    if (!plate) continue
    const { center, size, frame, site } = plate
    const toLevel = sceneRegistry.nodes.get(level.id)!.matrixWorld.clone().invert()
    const corners = [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ] as const
    add(level.id, {
      floorPlate: corners.map(([x, z]) =>
        at
          .set(center[0] + (x * size[0]) / 2, 0, center[1] + (z * size[1]) / 2)
          .applyMatrix4(frame)
          .applyMatrix4(toLevel)
          .toArray(),
      ),
      floorPlateSiteId: site && site.visible !== false ? site.id : null,
    })
  }
  return extras
}

/**
 * Writes on the objects of an export what a walk of the file cannot see in its meshes: what was
 * captured of each node, and which of its meshes are only drawn. `kept` holds the copies that go
 * into the file, by the object of the live scene that `entries` names.
 */
export function stampWalkExtras(
  kept: ReadonlyMap<Object3D, Object3D>,
  entries: readonly (readonly [id: string, original: Object3D])[],
  nodes: Nodes,
  extras: ReadonlyMap<string, BakedWalkExtras>,
): void {
  const roots = new Set(entries.map(([, original]) => kept.get(original)))
  for (const [id, original] of entries) {
    const root = kept.get(original)
    const node = nodes[id]
    if (!root || !node) continue
    Object.assign(root.userData, extras.get(id))
    const onlyDrawn = installedContribution(node)?.excludedColliderMeshes
    if (!onlyDrawn) continue
    const visit = (object: Object3D) => {
      if ((object as Mesh).isMesh && onlyDrawn(object.name)) object.userData.walkedThrough = true
      for (const child of object.children) if (!roots.has(child)) visit(child)
    }
    visit(root)
  }
}
