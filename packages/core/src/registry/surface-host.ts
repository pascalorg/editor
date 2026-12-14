import type { RoofSurfaceLine } from '../intent/roof-lines'
import { blockSurfaceHost } from '../node-behaviors/block-surfaces'
import { buildingSurfaceHost } from '../node-behaviors/building-surfaces'
import { cabinetModuleSurfaceHost } from '../node-behaviors/cabinet-module-surfaces'
import { cabinetSurfaceHost } from '../node-behaviors/cabinet-surfaces'
import { ceilingSurfaceHost } from '../node-behaviors/ceiling-surfaces'
import { columnSurfaceHost } from '../node-behaviors/column-surfaces'
import { dormerSurfaceHost } from '../node-behaviors/dormer-surfaces'
import { fenceSurfaceHost } from '../node-behaviors/fence-surfaces'
import { itemSurfaceHost } from '../node-behaviors/item-surfaces'
import { levelSurfaceHost } from '../node-behaviors/level-surfaces'
import { proceduralItemSurfaceHost } from '../node-behaviors/procedural-item-surfaces'
import { roofSegmentSurfaceHost } from '../node-behaviors/roof-segment-surfaces'
import { roofSurfaceHost } from '../node-behaviors/roof-surfaces'
import { shelfSurfaceHost } from '../node-behaviors/shelf-surfaces'
import { siteSurfaceHost } from '../node-behaviors/site-surfaces'
import { slabSurfaceHost } from '../node-behaviors/slab-surfaces'
import { wallSurfaceHost } from '../node-behaviors/wall-surfaces'
import type { Vec3 } from '../procedural-items/recipe'
import type { Frame } from '../procedural-items/spatial'
import type { DoorNode, WindowNode } from '../schema'
import type { AnyNode } from '../schema/types'
import type { PlacementSurface } from './placement'

type Get = (id: string) => AnyNode | undefined
/** Pure kind declarations available even before a UI plugin is loaded. */
export type SurfaceHost<N = AnyNode> = {
  opening?: {
    features: (node: N) => string[]
    coordinates?: (node: N, feature: string, point: Vec3) => Vec3
    evaluate?: (node: N, feature: string, u: number, v: number) => Frame | null
    fields?: (node: N, feature?: string) => Partial<DoorNode | WindowNode>
    distance?: (node: N, point: Vec3) => number
    outside?: (node: N) => 1 | -1 | null
  }
  supportScope?: 'building' | 'site'
  lines?: (node: N) => RoofSurfaceLine[]
  category?: PlacementSurface
  features?: (node: N, get: Get) => string[]
  evaluate?: (node: N, feature: string, u: number, v: number, get: Get) => Frame
  coordinates?: (
    node: N,
    feature: string,
    point: Vec3,
    get: Get,
  ) => { u: number; v: number; offset: number }
  boundary?: (node: N, feature: string, get: Get) => Vec3[] | undefined
  hit?: (
    node: N,
    point: Vec3,
    nodes: Readonly<Record<string, AnyNode>>,
    opening: boolean,
  ) => { host: AnyNode; feature?: string }
  featureAt?: (node: N, point: Vec3) => string | undefined
  members?: (node: N, get: Get) => AnyNode[]
}
const declarations = {
  dormer: dormerSurfaceHost,
  fence: fenceSurfaceHost,
  wall: wallSurfaceHost,
  block: blockSurfaceHost,
  column: columnSurfaceHost,
  slab: slabSurfaceHost,
  ceiling: ceilingSurfaceHost,
  'roof-segment': roofSegmentSurfaceHost,
  cabinet: cabinetSurfaceHost,
  shelf: shelfSurfaceHost,
  item: itemSurfaceHost,
  'procedural-item': proceduralItemSurfaceHost,
  'cabinet-module': cabinetModuleSurfaceHost,
  roof: roofSurfaceHost,
  site: siteSurfaceHost,
  level: levelSurfaceHost,
  building: buildingSurfaceHost,
}
export function surfaceHostOf(node: AnyNode): SurfaceHost | undefined {
  return Object.hasOwn(declarations, node.type)
    ? (declarations[node.type as keyof typeof declarations] as SurfaceHost)
    : undefined
}
