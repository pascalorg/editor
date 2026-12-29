import {
  type AnyNode,
  type AnyNodeId,
  area,
  type CeilingNode,
  type DoorNode,
  getLevelAbove,
  getOpeningWallCut,
  intersection,
  isCircularOpening,
  isNativeDoor,
  isNativeWindow,
  type LevelNode,
  type MultiPolygon,
  type SlabNode,
  sceneRegistry,
  useDrawnOverrides,
  useDrawnTransforms,
  useScene,
  type WallNode,
  type WindowNode,
  wallGeometryHeights,
  wallSupportForNodes,
} from '@pascal-app/core'
import * as THREE from 'three'
import { CompilerStandIn } from '../../engine/compiler/stand-in'
import { hasWallItemCutters } from '../../lib/daylight/document-walls'
import useViewer from '../../store/use-viewer'
import { isGeometryPending } from '../wall/wall-inputs'
import { type CompiledSurface, compiledWallBody } from './compiled-surfaces'
import { completeRoomSurface, opaquePlane } from './interior-cull/floor-occlusion'
import { isNodeTreeVisible, type LevelCullMetadata } from './interior-cull/level-metadata'
import { opaqueSurface } from './portal-door-closure'

export type Nodes = Readonly<Record<string, AnyNode>>
export type Ring = [number, number][]
export type Range = { bottom: number; top: number }

/** Cubic metres. A 5 cm hole through a 20 cm wall already removes this much of it. */
const VOLUME_TOLERANCE = 5e-4

/** Something opaque that is mounted, in the frame of its storey, and whether it still is. */
export type Solid = Range & { shape: MultiPolygon; valid: () => boolean }
export type Cut = Range & { band: Ring; opening: AnyNode }
export type WallSolid = Solid & { cuts: Cut[]; glazed: boolean }
/** A storey's drawn plates, and the outlines of slabs that are authored but not wholly drawn. */
export type Plates = { solid: Solid[]; missing: MultiPolygon }

type Known = { inputs: readonly unknown[]; solid: Solid }
/** What was proven of a storey's walls and plates, kept across edits that do not touch them. */
export type SolidCache = Map<string, Known>

/** Measures again only when an input is another one, or what was measured is no longer mounted. */
function recall<T extends Solid>(
  cache: SolidCache,
  key: string,
  inputs: readonly unknown[],
  measure: () => T | undefined,
): T | undefined {
  const known = cache.get(key)
  if (
    known?.inputs.length === inputs.length &&
    known.inputs.every((input, i) => input === inputs[i]) &&
    known.solid.valid()
  )
    return known.solid as T
  const solid = measure()
  if (solid) cache.set(key, { inputs, solid })
  else cache.delete(key)
  return solid
}

export const shapeOf = (outer: Ring, holes: Ring[] = []): MultiPolygon => [{ outer, holes }]

const bounds2 = new THREE.Box2()
const point2 = new THREE.Vector2()
export function planBounds(shape: MultiPolygon) {
  bounds2.makeEmpty()
  for (const { outer } of shape) for (const [x, z] of outer) bounds2.expandByPoint(point2.set(x, z))
  return bounds2.clone()
}

/** Signed tetrahedra: exact for the closed bodies the wall builder extrudes and cuts. */
export function meshVolume({ attributes, index }: THREE.BufferGeometry): number {
  const { position } = attributes
  if (!position) return 0
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const c = new THREE.Vector3()
  const at = (i: number) => (index ? index.getX(i) : i)
  let volume = 0
  for (let i = 0; i + 2 < (index ?? position).count; i += 3) {
    a.fromBufferAttribute(position, at(i))
    b.fromBufferAttribute(position, at(i + 1))
    c.fromBufferAttribute(position, at(i + 2))
    volume += a.dot(b.cross(c))
  }
  return volume / 6
}

const isGlass = ({ userData }: THREE.Material) => !!(userData.isGlass || userData.isOpeningGlass)

/** The drawn body of a wall, in the world, and whether it is still what was measured. */
type Body = {
  pose: THREE.Matrix4
  bounds: THREE.Box3
  volume: number
  glazed: boolean
  valid: () => boolean
}

/** Faces are drawn from the front only, so one of glass opens the whole wall. */
const closes = (materials: readonly THREE.Material[], glazed: boolean) =>
  materials.every((material) => opaqueSurface(material) || (glazed && isGlass(material)))

/** The parts of a body are cut from one closed shape, so their signed volumes add up to its own. */
function compiledBody(frame: CompilerStandIn): Body | undefined {
  const parts = compiledWallBody(frame)
  const pose = parts[0]?.matrix
  if (!pose || !parts.every(({ matrix }) => matrix.equals(pose))) return
  const bounds = new THREE.Box3()
  let volume = 0
  for (const { geometry } of parts) {
    bounds.union(geometry.boundingBox!)
    volume += meshVolume(geometry)
  }
  const glazed = parts.some(({ materials }) => materials.some(isGlass))
  const same = ({ geometry, matrix, materials }: CompiledSurface, i: number) =>
    geometry === parts[i]!.geometry && matrix.equals(pose) && closes(materials, glazed)
  return {
    pose,
    bounds,
    volume,
    glazed,
    valid() {
      if (frame.userData.wallHidden || useViewer.getState().wallMode === 'translucent') return false
      const now = compiledWallBody(frame)
      return now.length === parts.length && now.every(same)
    },
  }
}

/**
 * A wall proven solid by what is drawn. Its body must have the volume of its footprint less the
 * openings the document knows of: anything else that cuts it, or a stale mesh, comes up short.
 */
export function wallSolid(
  wall: WallNode,
  footprint: MultiPolygon,
  nodes: Nodes,
  toLevel: THREE.Matrix4,
  cache: SolidCache,
): WallSolid | undefined {
  const frame = sceneRegistry.nodes.get(wall.id)
  if (!(frame instanceof CompilerStandIn) || !isNodeTreeVisible(wall, nodes)) return
  const { overrides } = useDrawnOverrides.getState()
  const { transforms } = useDrawnTransforms.getState()
  const { dirtyNodes } = useScene.getState()
  const ids = [wall.id, ...(wall.children ?? [])]
  if (
    ids.some((id) => overrides.has(id) || transforms.has(id) || dirtyNodes.has(id as AnyNodeId)) ||
    isGeometryPending(wall.id)
  )
    return
  if (!isPlainBody(wall, nodes) || hasWallItemCutters(wall, nodes)) return
  const children = (wall.children ?? []).map((id) => nodes[id])
  return recall(cache, wall.id, [frame, wall, footprint, ...children], () => {
    const body = compiledBody(frame)
    return body && measureWall(body, wall, footprint, nodes, toLevel)
  })
}

/**
 * Extruded straight up from its footprint, with cuts the document describes. Trims and face scripts
 * are parts of their own in front of the body, so they are not asked about.
 */
function isPlainBody(wall: WallNode, nodes: Nodes) {
  return (
    (wall.wallType ?? 'standard') === 'standard' &&
    !wall.curveOffset &&
    !wall.endHeightOffset &&
    !wall.fillToTerrain &&
    !wall.underpinning &&
    (wall.children ?? []).every((id) => {
      const child = nodes[id]
      if (child?.type === 'item') {
        const manifest = child.source?.manifest
        return !manifest?.cutout && !manifest?.cutters?.length
      }
      if (!isNativeDoor(child) && !isNativeWindow(child)) return !!child
      return (
        !child.source &&
        !child.roofSegmentId &&
        ((child.openingShape ?? 'rectangle') === 'rectangle' || isCircularOpening(child)) &&
        !(isNativeWindow(child) && child.corner)
      )
    })
  )
}

function measureWall(
  { bounds, glazed, pose, valid, volume }: Body,
  wall: WallNode,
  footprint: MultiPolygon,
  nodes: Nodes,
  toLevel: THREE.Matrix4,
): WallSolid | undefined {
  const { min, max } = bounds
    .clone()
    .applyMatrix4(new THREE.Matrix4().multiplyMatrices(toLevel, pose))
  const support = wallSupportForNodes(wall, nodes)
  const cuts: Cut[] = []
  let expected = area(footprint) * (max.y - min.y)
  for (const id of wall.children ?? []) {
    const opening = nodes[id]
    if (!isNativeDoor(opening) && !isNativeWindow(opening)) continue
    const cut = openingCut(wall, opening, nodes, support)
    const height = Math.min(cut.top, max.y) - Math.max(cut.bottom, min.y)
    if (height > 0) expected -= area(intersection(footprint, shapeOf(cut.band))) * height
    cuts.push(cut)
  }
  if (!(volume >= expected - VOLUME_TOLERANCE)) return
  const shape = intersection(
    footprint,
    shapeOf([
      [min.x, min.z],
      [min.x, max.z],
      [max.x, max.z],
      [max.x, min.z],
    ]),
  )
  if (shape.length && valid()) return { shape, bottom: min.y, top: max.y, cuts, glazed, valid }
}

function openingCut(
  wall: WallNode,
  opening: DoorNode | WindowNode,
  nodes: Nodes,
  support: ReturnType<typeof wallSupportForNodes>,
): Cut {
  const { band, datum, bottom, top } = getOpeningWallCut(wall, opening, nodes, support)
  const heights = wallGeometryHeights(
    { kind: 'opening', opening, datum, bottom, top },
    support.elevation,
  )
  return {
    opening,
    band,
    bottom: support.elevation + heights.bottom,
    top: support.elevation + heights.top,
  }
}

/** The underside of a plate that is drawn whole. */
function drawnUnderside(plate: SlabNode | CeilingNode) {
  let whole = true
  const root = sceneRegistry.nodes.get(plate.id)
  // The compiler publishes a node whole, and traversing its stand-in would build picking proxies.
  if (!(root instanceof CompilerStandIn))
    root?.traverseVisible((part) => {
      if (part instanceof THREE.Mesh) whole &&= completeRoomSurface(part)
    })
  return whole ? opaquePlane(plate, opaqueSurface) : undefined
}

/** The slabs and ceiling caps of a storey, `lift` above the one that asks. */
export function levelPlates(
  meta: LevelCullMetadata,
  levelId: string,
  cache: SolidCache,
  lift = 0,
  mounted: () => boolean = () => true,
): Plates {
  const plates: Plates = { solid: [], missing: [] }
  for (const plate of meta.floorPlates.get(levelId) ?? []) {
    const slab = plate.type === 'slab'
    // The plates are cut anew on every edit, so they are known by their outline.
    const outline = JSON.stringify([plate.polygon, plate.holes, slab && plate.elevation, lift])
    const solid = recall(cache, plate.id, [outline], () => {
      const underside = drawnUnderside(plate)
      if (underside === undefined) return
      return {
        shape: shapeOf(plate.polygon, plate.holes),
        bottom: lift + underside,
        top: lift + (slab ? plate.elevation : underside),
        valid: () => mounted() && drawnUnderside(plate) === underside,
      }
    })
    if (solid) plates.solid.push(solid)
    else if (slab) plates.missing.push(...shapeOf(plate.polygon, plate.holes))
  }
  return plates
}

/** The slabs of the storey above, which roof this one wherever they are drawn. */
export function platesAbove(
  level: LevelNode,
  nodes: Nodes,
  meta: LevelCullMetadata,
  toLevel: THREE.Matrix4,
  cache: SolidCache,
): Solid[] {
  const above = getLevelAbove(level.id, nodes as Record<AnyNodeId, AnyNode>)
  const root = above && !above.instanceOf && sceneRegistry.nodes.get(above.id)
  if (!root) return []
  root.updateWorldMatrix(true, false)
  const pose = root.matrixWorld.clone()
  const { elements } = new THREE.Matrix4().multiplyMatrices(toLevel, pose)
  if (elements.some((n, i) => i !== 13 && Math.abs(n - (i % 5 ? 0 : 1)) > 1e-6)) return []
  return levelPlates(meta, above.id, cache, elements[13], () => {
    root.updateWorldMatrix(true, false)
    return root.visible && pose.equals(root.matrixWorld)
  }).solid
}
