import type { AnyNode, CompiledGeometryScript, SlabNode, ZoneFloorScript } from '../schema'
import { isNativeSlab } from '../schema/element-base-kinds'
import { DEFAULT_SLAB_ELEVATION } from '../schema/nodes/slab'
import { hasSlabSlope } from '../systems/slab/slab-slope'
import { liftedManualSlab } from './floor-construction-lift'
import { scriptSource } from './geometry-script-node'
import { isFloorPlate, levelWallCover, plateLevelContext } from './plate-surface'
import {
  area,
  containsPoint,
  difference,
  intersection,
  type MultiPolygon,
  type Ring,
  union,
} from './polygon-boolean'
import { roomFloorPlate } from './room-floor-plate'
import { scriptInputsKey } from './script-inputs-key'

type SceneNodes = Readonly<Record<string, AnyNode>>

const own = (nodes: SceneNodes, id: string | null | undefined): AnyNode | undefined =>
  id && Object.hasOwn(nodes, id) ? nodes[id] : undefined

/**
 * What a floor script is built for, in metres: a room's walking floor (its outline inside the wall
 * faces, on its floor plate) or a standalone slab's top, as `polygon` with its `holes`, in the
 * level's plan x/z. The build's y = 0 is the floor's surface: the module lays its boards from there
 * up, Pascal stands the build on the plate's or the slab's top (`floorScriptSurface`,
 * `slabScriptSurface`) and cuts it to the polygon less its holes. A floor raised or lowered moves
 * the build without running the module again.
 */
export type FloorScriptInputs = {
  polygon: [number, number][]
  holes: [number, number][][]
}

const round = (value: number) => Math.round(value * 1e4) / 1e4
const roundRing = (ring: Ring): [number, number][] => ring.map(([x, z]) => [round(x), round(z)])

/** Inputs by wall cover (memoised per wall signature in `levelWallCover`), then by room and plate. */
const inputsByCover = new WeakMap<MultiPolygon, Map<string, FloorScriptInputs | null>>()

/** The room's floor plate with its level's walls; null for a node that is no room on a level. */
function roomPlate(nodes: SceneNodes, zoneId: string) {
  const zone = own(nodes, zoneId)
  if (zone?.type !== 'zone' || !zone.parentId) return null
  const context = plateLevelContext(own(nodes, zone.parentId) ?? null, (id) => own(nodes, id))
  const plate = roomFloorPlate(context.slabs, zone.id)
  return plate ? { zone, plate, walls: context.walls } : null
}

/** Over the floor plate's top, so the plate's own finish never shows through the boards. */
export const FLOOR_SCRIPT_LIFT = 0.001

const plateTop = (plate: SlabNode) => round(plate.elevation ?? DEFAULT_SLAB_ELEVATION)

/**
 * The height, in level coordinates, of the floor surface a room's floor script stands on (its
 * floor plate's top), where the build's y = 0 is drawn; null when the room has no floor plate.
 */
export function floorScriptSurface(nodes: SceneNodes, zoneId: string): number | null {
  const plate = roomPlate(nodes, zoneId)?.plate
  return plate ? plateTop(liftedManualSlab(nodes, plate)) : null
}

/**
 * Where a plan point standing on `slabId` finds a floor finish a script built (a room's on its
 * plate, or the slab's own surface script): the top of that build, in level coordinates, so a rug
 * or a sofa stands on the boards rather than in them. Null where no script builds on that slab
 * there. Only rooms on this plate can supply a finish.
 */
export function floorFinishTopAt(
  nodes: SceneNodes,
  levelId: string,
  slabId: string,
  x: number,
  z: number,
): number | null {
  const slab = own(nodes, slabId)
  if (!isNativeSlab(slab)) return null
  if (slab.surfaceScript) {
    const top = slabScriptSurface(nodes, slab.id)
    const rawHeight = slab.surfaceScript.manifest?.bounds?.max?.[1]
    if (
      top === null ||
      typeof rawHeight !== 'number' ||
      !Number.isFinite(rawHeight) ||
      !containsPoint([{ outer: slab.polygon, holes: slab.holes ?? [] }], [x, z])
    )
      return null
    return top + FLOOR_SCRIPT_LIFT + Math.max(0, rawHeight)
  }
  // roomFloorPlate only elects slabs listing the room. Most placement probes can stop
  // here, before reading the level's children. Keep level order for overlapping scripts.
  const room = (id: string) => {
    const node = own(nodes, id)
    return node?.type === 'zone' ? node : undefined
  }
  if (!slab.zoneIds?.some((id) => room(id)?.floor?.script)) return null
  const level = own(nodes, levelId)
  if (level?.type !== 'level') return null
  let slabs: SlabNode[] | undefined
  for (const id of level.children) {
    const zone = room(id)
    if (!zone?.floor?.script) continue
    const rawHeight = zone.floor.script.manifest?.bounds?.max?.[1]
    if (typeof rawHeight !== 'number' || !Number.isFinite(rawHeight)) continue
    if (!containsPoint([{ outer: zone.polygon, holes: zone.holes ?? [] }], [x, z])) continue
    slabs ??= level.children.flatMap((child) => {
      const node = own(nodes, child)
      return isNativeSlab(node) ? [node] : []
    })
    const plate = roomFloorPlate(slabs, zone.id)
    if (plate?.id !== slabId) continue
    const height = Math.max(0, rawHeight)
    return plateTop(liftedManualSlab(nodes, plate)) + FLOOR_SCRIPT_LIFT + height
  }
  return null
}

/**
 * The floor a room's script builds on, or null when the room has none (no floor plate: `hasFloor`
 * false, or not enclosed yet). Several pieces (a floor cut through by a wall) give the largest.
 */
export function floorScriptInputs(nodes: SceneNodes, zoneId: string): FloorScriptInputs | null {
  const room = roomPlate(nodes, zoneId)
  if (!room || room.zone.polygon.length < 3 || room.plate.polygon.length < 3) return null
  const { zone, plate } = room
  const cover = levelWallCover(room.walls)
  const cache = inputsByCover.get(cover) ?? new Map<string, FloorScriptInputs | null>()
  inputsByCover.set(cover, cache)
  const key = JSON.stringify([zone.polygon, zone.holes, plate.polygon, plate.holes])
  if (cache.has(key)) return cache.get(key)!

  const outline = union([{ outer: zone.polygon, holes: zone.holes ?? [] }])
  const floor = intersection(
    cover.length ? difference(outline, cover) : outline,
    union([{ outer: plate.polygon, holes: plate.holes ?? [] }]),
  )
  let largest: MultiPolygon[number] | undefined
  for (const piece of floor) if (!largest || area([piece]) > area([largest])) largest = piece
  const inputs = largest
    ? { polygon: roundRing(largest.outer), holes: largest.holes.map(roundRing) }
    : null
  if (cache.size > 64) cache.delete(cache.keys().next().value!)
  cache.set(key, inputs)
  return inputs
}

/**
 * A floor plate Pascal builds from rooms has no surface script of its own: each room's floor script
 * builds there. Any other slab (a terrace, a platform, a plinth) is built for its own outline.
 */
export function slabSurfaceScriptInputs(
  nodes: SceneNodes,
  slabId: string,
): FloorScriptInputs | null {
  const slab = own(nodes, slabId)
  if (!isNativeSlab(slab) || isFloorPlate(slab) || hasSlabSlope(slab) || slab.polygon.length < 3)
    return null
  return {
    polygon: roundRing(slab.polygon),
    holes: (slab.holes ?? []).filter((hole) => hole.length >= 3).map(roundRing),
  }
}

/**
 * The height, in level coordinates, of the top a slab's surface script stands on (the slab's top,
 * lifted with the footprint it stands in as its geometry is), where the build's y = 0 is drawn;
 * null when the slab has no surface a script builds on.
 */
export function slabScriptSurface(nodes: SceneNodes, slabId: string): number | null {
  const slab = own(nodes, slabId)
  if (!isNativeSlab(slab) || !slabSurfaceScriptInputs(nodes, slabId)) return null
  return liftedManualSlab(nodes, slab).elevation ?? DEFAULT_SLAB_ELEVATION
}

/** The key a floor script keeps of the floor it was built for (`ZoneFloorScript.inputs`). */
export function floorScriptInputsKey(inputs: FloorScriptInputs): string {
  return scriptInputsKey(JSON.stringify([inputs.polygon, inputs.holes]))
}

/**
 * A compile as the zone (or the slab) keeps it: its script source and the key of the floor it was
 * built for.
 */
export function floorScriptRecord(
  compiled: CompiledGeometryScript,
  inputs: FloorScriptInputs,
  previous?: ZoneFloorScript,
): ZoneFloorScript {
  return { ...scriptSource(compiled, {}, previous), inputs: floorScriptInputsKey(inputs) }
}
