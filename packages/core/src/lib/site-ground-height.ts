import type { AnyNode } from '../schema'
import { heightAt, type TerrainField } from './terrain-field'
import { terrainFieldOf } from './terrain-source'

/**
 * Where a flat site's ground lies: the plane the site renderer draws its fill on, a hand under
 * the datum so the floors laid at grade sit on it and never inside it.
 */
export const FLAT_GROUND_Y = -0.05

/** The sculpted ground of a node that is a Site; null for any other node and for flat ground. */
export function groundFieldOf(
  site: AnyNode | null | undefined,
  nodes?: Readonly<Record<string, AnyNode>>,
): TerrainField | null {
  return site?.type === 'site' ? terrainFieldOf(site, nodes) : null
}

/**
 * The height of the site's ground at a world XZ, as the renderer draws it: the sculpted terrain
 * where the site has one, the flat plane everywhere else. `site` is the site node (the caller
 * knows it; looking it up here would walk every node for every call). `nodes` is the record its
 * tiles and breaks are read from: the live scene without it. It comes last, so a plugin that
 * passes the site and the point alone reads the same ground.
 */
export function groundHeightAt(
  site: AnyNode | null | undefined,
  x: number,
  z: number,
  nodes?: Readonly<Record<string, AnyNode>>,
): number {
  const field = groundFieldOf(site, nodes)
  return field ? heightAt(field, x, z) : FLAT_GROUND_Y
}
