import {
  type AnyNode,
  heightAt,
  levelPlaneWorldY,
  queryNodes,
  sceneRegistry,
  type TerrainField,
} from '@pascal-app/core'
import { type Object3D, Vector3 } from 'three'
import { nodesOfSite } from '../../../lib/site-nodes'
import type { GroundOpening, GroundOpeningContext } from '../../../lib/viewer-contribution'
import { ownBounds } from './compiled-parts'
import { contributingNodes } from './contributing-nodes'
import type { GroundHole } from './ground-hole-rims'

type Nodes = Readonly<Record<string, AnyNode>>

function bottomOf(id: string): number | null {
  const root = sceneRegistry.nodes.get(id)
  if (!root) return null
  root.updateWorldMatrix(true, true)
  const { min } = ownBounds(root)
  return Number.isFinite(min.y) ? min.y : null
}

/** What each kind tells of where it is dug into the ground, node by node. */
function* toldOpenings(nodes: Nodes): Generator<[AnyNode, GroundOpening]> {
  let context: GroundOpeningContext | undefined
  for (const [node, openingsOf] of contributingNodes(nodes, 'groundOpenings')) {
    if (!context) {
      const levelY = (id: string | null) =>
        levelPlaneWorldY(nodes as Parameters<typeof levelPlaneWorldY>[0], id ?? '') ?? 0
      context = { nodes, levelY, bottomOf }
    }
    for (const opening of openingsOf(node, context))
      if (opening.outline.length >= 3) yield [node, opening]
  }
}

/**
 * What is dug into the ground, as the kinds tell it: the Site is drawn open over it, and a sheet of
 * ground across it would hold the walker at its brim. The ground stays closed wherever no floor lies
 * under it to land on. `nodes` are those of the one Site whose ground it is (`nodesOfSite`).
 */
export function dugGroundOpenings(nodes: Nodes, field: TerrainField | null): GroundHole[] {
  const holes: GroundHole[] = []
  for (const [, { outline, floor }] of toldOpenings(nodes)) {
    const ring = outline.map(([x, z]): [number, number] => [x, z])
    const heights = ring.map(([x, z]) => (field ? heightAt(field, x, z) : 0))
    if (typeof floor === 'number') {
      if (floor < Math.min(...heights)) holes.push({ ring })
    } else if (ring.some(([x, z], i) => floor(x, z) < heights[i]!))
      holes.push({ ring, floorAt: floor })
  }
  return holes
}

/** An opening in the ground as a file carries it: its outline at the height of the floor in it. */
export type BakedGroundOpening = [x: number, y: number, z: number][]

/** Each Site with what stands on it; a scene that has none is read as one. */
function grounds(nodes: Nodes): [own: Nodes, site: Object3D | undefined][] {
  const sites = queryNodes(nodes, { type: 'site' })
  if (sites.length === 0) return [[nodes, undefined]]
  return sites.map(({ id }) => [nodesOfSite(nodes, id), sceneRegistry.nodes.get(id)])
}

/**
 * The openings of every node that is mounted, each in the metres of that node, so that they go with
 * it into a file and are left out where it is. They are read from the live scene: the floor of some
 * is known from how the node is drawn.
 */
export function captureGroundOpenings(nodes: Nodes): Map<string, BakedGroundOpening[]> {
  const openings = new Map<string, BakedGroundOpening[]>()
  const at = new Vector3()
  for (const [own, site] of grounds(nodes)) {
    site?.updateWorldMatrix(true, false)
    for (const [node, { outline, floor }] of toldOpenings(own)) {
      const root = sceneRegistry.nodes.get(node.id)
      if (!root) continue
      root.updateWorldMatrix(true, false)
      const toNode = root.matrixWorld.clone().invert()
      const ring = outline.map(([x, z]): BakedGroundOpening[number] => {
        at.set(x, 0, z)
        if (site) at.applyMatrix4(site.matrixWorld)
        at.setY(typeof floor === 'number' ? floor : floor(x, z))
        return at.applyMatrix4(toNode).toArray()
      })
      openings.set(node.id, [...(openings.get(node.id) ?? []), ring])
    }
  }
  return openings
}
