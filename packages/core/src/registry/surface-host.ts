import type { SurfaceOffer } from '../intent/host-surfaces'
import type { RoofSurfaceLine } from '../intent/roof-lines'
import type {
  evaluateSurface,
  openingHostCoordinates,
  openingHostFeatures,
  surfaceCoordinates,
  surfaceFeatures,
} from '../intent/surface-charts'
import { blockSurfaceHost } from '../node-behaviors/block-surfaces'
import { buildingSurfaceHost } from '../node-behaviors/building-surfaces'
import { cabinetModuleSurfaceHost } from '../node-behaviors/cabinet-module-surfaces'
import { cabinetSurfaceHost } from '../node-behaviors/cabinet-surfaces'
import { ceilingSurfaceHost } from '../node-behaviors/ceiling-surfaces'
import { columnSurfaceHost } from '../node-behaviors/column-surfaces'
import { dormerSurfaceHost } from '../node-behaviors/dormer-surfaces'
import { fenceSurfaceHost } from '../node-behaviors/fence-surfaces'
import { gutterSurfaceHost } from '../node-behaviors/gutter-surfaces'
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
import { type Frame, frame } from '../procedural-items/spatial'
import type { DoorNode, WindowNode } from '../schema'
import { isGeneralElement } from '../schema/element-classes'
import type { AnyNode } from '../schema/types'
import type { PlacementSurface } from './placement'

type Get = (id: string) => AnyNode | undefined
type SurfaceQueries = {
  surfaceFeatures: typeof surfaceFeatures
  surfaceCoordinates: typeof surfaceCoordinates
}
type SurfaceHit = { host: AnyNode; feature?: string }
type SurfaceHitContext = SurfaceQueries & {
  nodes: Readonly<Record<string, AnyNode>>
  opening: boolean
  localPoint: (id: string) => Vec3
  openingHostFeatures: typeof openingHostFeatures
  openingHostCoordinates: typeof openingHostCoordinates
  parentHit: (parent: AnyNode) => SurfaceHit
}

/**
 * One face of a roof seen from below, in the plan of the level holding the roof. `past`: no face of
 * it, but where it would go on beyond the end the roof has at `from`, straight on along its ridge.
 */
export type UndersideFace = {
  outline: [number, number][]
  at: (x: number, z: number) => number
  past?: { from: [number, number]; along: [number, number] }
}

/** Pure kind declarations available even before a UI plugin is loaded. */
export type SurfaceHost<N = AnyNode> = {
  /** Cuttable surface charts beyond the planar door/window placement charts. */
  acceptsCut?: (node: N, feature: string) => boolean
  opening?: {
    features: (node: N) => string[]
    coordinates?: (node: N, feature: string, point: Vec3) => Vec3
    evaluate?: (node: N, feature: string, u: number, v: number) => Frame | null
    fields?: (node: N, feature?: string) => Partial<DoorNode | WindowNode>
    distance?: (node: N, point: Vec3) => number
    outside?: (node: N) => 1 | -1 | null
  }
  derived?: (node: N) => boolean
  supportScope?: 'building' | 'site'
  /** The fields that make up its top: what it follows, its height, its shape. */
  topFields?: readonly string[]
  /** Those of them that are worked out while it follows something; the others are a person's. */
  topShown?: readonly string[]
  /** What the tops of walls under it can follow. */
  underside?: (node: N, get: Get) => UndersideFace[]
  lines?: (node: N) => RoofSurfaceLine[]
  category?: PlacementSurface
  /** What each surface can take; one left out is read from the way it faces. */
  offers?: (node: N, feature: string) => SurfaceOffer | undefined
  /** With no surface of its own, it is the ground itself. */
  ground?: true
  features?: (node: N, get: Get) => string[]
  evaluate?: (node: N, feature: string, u: number, v: number, get: Get) => Frame
  coordinates?: (
    node: N,
    feature: string,
    point: Vec3,
    get: Get,
    evaluate: typeof evaluateSurface,
  ) => { u: number; v: number; offset: number }
  boundary?: (
    node: N,
    feature: string,
    get: Get,
    evaluate: typeof evaluateSurface,
  ) => Vec3[] | undefined
  hit?: (node: N, context: SurfaceHitContext) => SurfaceHit
  featureAt?: (node: N, point: Vec3, queries: SurfaceQueries) => string | undefined
  members?: (node: N, get: Get) => AnyNode[]
}
// A command can enter through a host's geometry before all hosts have loaded.
const builtins = () => ({
  dormer: dormerSurfaceHost,
  fence: fenceSurfaceHost,
  wall: wallSurfaceHost,
  block: blockSurfaceHost,
  column: columnSurfaceHost,
  slab: slabSurfaceHost,
  ceiling: ceilingSurfaceHost,
  'roof-segment': roofSegmentSurfaceHost,
  gutter: gutterSurfaceHost,
  'lean-to-extension': {
    features: () => ['canopy'],
    evaluate: () => frame([0, 0, 0], [0, 0, 0]),
  },
  cabinet: cabinetSurfaceHost,
  shelf: shelfSurfaceHost,
  item: itemSurfaceHost,
  'procedural-item': proceduralItemSurfaceHost,
  'cabinet-module': cabinetModuleSurfaceHost,
  roof: roofSurfaceHost,
  zone: { topFields: ['top'] },
  site: siteSurfaceHost,
  level: levelSurfaceHost,
  building: buildingSurfaceHost,
})
let hosts: ReturnType<typeof builtins> | undefined
function surfaceHosts() {
  hosts ??= builtins()
  return hosts
}
export const isDerivedSurface = (node: AnyNode | undefined | null) =>
  !!node && !!surfaceHostOf(node)?.derived?.(node)

export function verticalSurfaceKinds() {
  const local: string[] = [],
    global: string[] = []
  for (const [kind, declaration] of Object.entries(surfaceHosts())) {
    const host = declaration as SurfaceHost
    if (host.supportScope === 'site') global.push(kind)
    else if (host.topFields?.includes('top') || host.supportScope) local.push(kind)
  }
  return { local, global }
}
export function surfaceHostOf(node: AnyNode): SurfaceHost | undefined {
  if (isGeneralElement(node)) return undefined
  const declarations = surfaceHosts()
  return Object.hasOwn(declarations, node.type)
    ? (declarations[node.type as keyof typeof declarations] as SurfaceHost)
    : undefined
}

/** Whether its top can follow something, such as a roof: `topFollowOf` says how. */
export const canFollowTop = (node: AnyNode) => !!surfaceHostOf(node)?.topFields?.includes('top')
