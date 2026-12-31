import { refuse } from '../agent-tools/refusal'
import { OUTSIDE_SOURCES } from '../agent-tools/sources'
import { floorItemFit } from '../building/floor-item-fit'
import { ceilingSeatY } from '../lib/geometry-script-node'
import {
  flushMountRotation,
  geometrySurfaceAt,
  geometryUndersideAt,
  mountsFlush,
} from '../lib/geometry-surfaces'
import { roomsOf } from '../runtime/node-queries'
import { untracked } from '../runtime/reader'
import {
  type AnyNode,
  type AssetInput,
  type CeilingNode,
  ItemNode,
  type ShelfNode,
  type WallNode,
} from '../schema'
import { isNativeSlab, isNativeWall } from '../schema/element-base-kinds'
import { collectDoorKeepouts, type DoorKeepout } from '../services/door-clearance'
import { isFloorUnderlay } from '../services/furniture-kind'
import { resolveCeilingHeight } from '../services/level-height'
import {
  pointInPolygon,
  projectWorldPointToWallLocalX,
  type Vec2,
  wallLength,
} from '../services/plan-geometry'
import { shelfRowBoardDimensions } from '../services/shelf-board'
import { CEILING_DRAW_OFFSET } from '../services/storey'
import { getWallLocalFaceZ } from '../systems/wall/wall-frame'
import { type CatalogAsset, catalogItemFields } from './catalog-asset'
import { type LevelTargetInput, targetLevel } from './level-target'
import { roofLevelRefusal } from './roof-writes'
import { queryNodes } from './scene-queries'
import type { AgentOperation, SceneChanges, SceneNodes } from './types'

type Entry = {
  assetId: string
  x: number
  z: number
  y?: number
  rotation?: number
  targetNodeId?: string
}
type PlaceItemsInput = LevelTargetInput & { items: Entry[] }

type Placed =
  | {
      ok: true
      itemId: string
      assetId: string
      name: string
      x: number
      z: number
      hostId?: string
      side?: 'front' | 'back'
      /** The authored host's part it came to rest on, or hangs from; on a shelf, its board. */
      restingOn?: string
      info?: { code: 'rotation_ignored'; message: string }
    }
  | { ok: false; assetId: string; code: string; error: string }

/** Items at one point of one host: placed all the same, and said. */
type StackedWarning = { code: 'items_stacked'; itemIds: string[]; message: string }

/**
 * What belongs on the lot rather than in a room. Anything else placed outside every room of a
 * level that has rooms is refused: in production a model that had fallen back to raw place_items
 * put a bed on the lawn (2026-09-04).
 */
const OUTDOOR_ASSET =
  /tree|plant|shrub|bush|hedge|flower|palm|\bfir\b|bench|grill|bbq|barbecue|\bcar\b|vehicle|truck|bike|bicycle|pool|fence|gate|lamp ?post|street|outdoor|garden|patio|deck|swing|trampoline|planter|mailbox|umbrella|parasol/i

const isOutdoor = (asset: AssetInput) =>
  OUTDOOR_ASSET.test(`${asset.name} ${asset.category ?? ''} ${(asset.tags ?? []).join(' ')}`)

function roomsOn(nodes: SceneNodes, levelId: string): Vec2[][] {
  return roomsOf(nodes, levelId).flatMap((node) =>
    node.polygon.length >= 3 ? [node.polygon as Vec2[]] : [],
  )
}

const refused = (assetId: string, code: string, error: string): Placed => ({
  ok: false,
  assetId,
  code,
  error,
})

const round = (value: number) => Math.round(value * 100) / 100

/**
 * A floor item that does not fit where it is put (`floorItemFit`), refused with what to do:
 * one its room cannot hold in any turn points to a smaller one; one in a door's way names the door
 * and a spot in the room that clears every door, when there is one.
 */
function floorFit(
  nodes: SceneNodes,
  levelId: string,
  entry: Entry,
  asset: AssetInput,
  doors: DoorKeepout[],
): Placed | null {
  const misfit = floorItemFit(nodes, {
    levelId,
    x: entry.x,
    z: entry.z,
    rotationDeg: entry.rotation ?? 0,
    dimensions: asset.dimensions,
    doors,
  })
  if (!misfit) return null
  const [width = 1, , depth = 1] = asset.dimensions ?? [1, 1, 1]
  if (misfit.code === 'too_large_for_room')
    return refused(
      entry.assetId,
      'too_large_for_room',
      `"${asset.name}" is ${round(width)} × ${round(depth)} m; the room it stands in is ${round(misfit.room.width)} × ${round(misfit.room.depth)} m, so it fits in no turn. Pick a smaller one (search_assets), or build one at the room's size with add_object.`,
    )
  const { candidate } = misfit
  return refused(
    entry.assetId,
    'blocks_door',
    `"${asset.name}" at (${entry.x}, ${entry.z}) stands in the space door ${misfit.doorId} needs to open and be walked through.${
      candidate
        ? ` A spot that fits: (${round(candidate.x)}, ${round(candidate.z)}), turned ${candidate.rotationDeg}°.`
        : ' No spot in this room clears its doors: pick a smaller one, or none.'
    }`,
  )
}

/** Where an item goes on its host, in the host's frame, as the editor's placement puts it there. */
type Pose = {
  parentId: string
  position: [number, number, number]
  rotation: [number, number, number]
  extra?: Partial<ItemNode>
  side?: 'front' | 'back'
  restingOn?: string
}

/**
 * On a wall: along it from its start, the height given for the item's bottom, on the side of the
 * wall the point is on (the front faces the wall's left, the back is turned round), centred in the
 * wall or, for a wall-side fixture, on its face. Kept inside the wall's span and height, as the
 * editor's wall placement keeps it.
 */
function onWall(wall: WallNode, entry: Entry, asset: AssetInput): Pose | Placed {
  const [width = 0, height = 0] = asset.dimensions ?? [1, 1, 1]
  const wallHeight = wall.height ?? 2.5
  if (entry.y === undefined)
    return refused(
      entry.assetId,
      'height_required',
      `On wall ${wall.id}, give y: the height of the item's bottom above the floor (its top, y + ${height.toFixed(2)} m, must stay under the wall's ${wallHeight.toFixed(2)} m). Art centred at eye level is 1.5 − its height / 2; a sconce about 1.5.`,
    )
  if (height > wallHeight)
    return refused(
      entry.assetId,
      'item_too_tall',
      `"${asset.name}" is ${height.toFixed(2)} m tall; wall ${wall.id} is ${wallHeight.toFixed(2)} m. Pick a shorter item or a taller wall.`,
    )
  const length = wallLength(wall)
  const along = projectWorldPointToWallLocalX(wall, [entry.x, 0, entry.z])
  const x = Math.max(width / 2, Math.min(length - width / 2, along))
  const y = Math.max(0, Math.min(wallHeight - height, entry.y))
  const [dx, dz] = [wall.end[0] - wall.start[0], wall.end[1] - wall.start[1]]
  // The wall's left (its local +z) is its front.
  const left = -dz * (entry.x - wall.start[0]) + dx * (entry.z - wall.start[1]) >= 0
  const side = left ? 'front' : 'back'
  const z = asset.attachTo === 'wall-side' ? getWallLocalFaceZ(wall, left ? 'a' : 'b') : 0
  const turn = left ? 0 : Math.PI
  return {
    parentId: wall.id,
    position: [x, y, z],
    rotation: [0, turn, 0],
    extra: { wallId: wall.id, wallT: length ? x / length : 0, side },
    side,
  }
}

/** A level point and turn in the frame of a host standing on that level, before its scale. */
function inHostFrame(host: ItemNode | ShelfNode, entry: Entry) {
  const yaw = host.rotation[1] ?? 0
  const [dx, dz] = [entry.x - host.position[0], entry.z - host.position[2]]
  return {
    x: Math.cos(yaw) * dx - Math.sin(yaw) * dz,
    z: Math.sin(yaw) * dx + Math.cos(yaw) * dz,
    turn: ((entry.rotation ?? 0) * Math.PI) / 180 - yaw,
  }
}

/**
 * Under a ceiling: seated as the editor seats it (`ceilingSeatY`), or, with a height given, its
 * bottom that high above the floor, never above that seat. A recessed fixture stays in its ceiling.
 */
function onCeiling(
  nodes: SceneNodes,
  ceiling: CeilingNode,
  entry: Entry,
  asset: CatalogAsset,
): Pose {
  const seat = ceilingSeatY({ asset, source: asset.script }, asset.dimensions?.[1] ?? 0)
  const lowered = entry.y !== undefined && entry.y > 0 && !asset.recessed
  const plane = lowered ? resolveCeilingHeight(ceiling, nodes) - CEILING_DRAW_OFFSET : 0
  const bottom = asset.script?.manifest.bounds.min[1] ?? 0
  return {
    parentId: ceiling.id,
    position: [entry.x, lowered ? Math.min(seat, entry.y! - plane - bottom) : seat, entry.z],
    rotation: [0, ((entry.rotation ?? 0) * Math.PI) / 180, 0],
  }
}

/** The tops of a shelf's boards, lowest first, as `shelfRowSurfaceYs` builds them in the nodes package. */
export function shelfBoardTops(shelf: ShelfNode): number[] {
  const step = shelf.height / shelf.rows
  const tops = Array.from({ length: shelf.rows }, (_, row) => (row + 1) * step + shelf.thickness)
  const closed = shelf.withBottom && (shelf.style === 'cubby' || shelf.style === 'bookshelf')
  return closed ? [shelf.thickness, ...tops] : tops
}

/** On a shelf: on the board nearest the height given, else the top one, where the point is over it. */
function onShelf(shelf: ShelfNode, entry: Entry, asset: AssetInput): Pose | Placed {
  const { x, z, turn } = inHostFrame(shelf, entry)
  const tops = shelfBoardTops(shelf)
  const wanted =
    entry.y !== undefined && entry.y > 0 ? entry.y - shelf.position[1] : Number.POSITIVE_INFINITY
  const row = tops.reduce(
    (best, top, index) =>
      wanted === Number.POSITIVE_INFINITY || Math.abs(top - wanted) < Math.abs(tops[best]! - wanted)
        ? index
        : best,
    0,
  )
  const [width, , depth] = shelfRowBoardDimensions(shelf, tops[row]!)
  if (Math.abs(x) > width / 2 + 1e-6 || Math.abs(z) > depth / 2 + 1e-6)
    return refused(
      entry.assetId,
      'outside_host',
      `"${asset.name}" at (${entry.x}, ${entry.z}) is not over shelf ${shelf.id}: its boards are ${round(width)} × ${round(depth)} m, centred at (${round(shelf.position[0])}, ${round(shelf.position[2])}) and turned ${round(((shelf.rotation[1] ?? 0) * 180) / Math.PI)}°.`,
    )
  return {
    parentId: shelf.id,
    position: [x, tops[row]!, z],
    rotation: [0, turn, 0],
    restingOn: `board ${row + 1} of ${tops.length}`,
  }
}

/**
 * On an item standing on the floor: in its frame (translation, turn, scale). An object built with
 * add_object takes the item on its real surface under the point, or hangs a ceiling item from its
 * underside above it; a catalog item, on its top. A height given (y above 0) is kept.
 */
function onItem(host: ItemNode, entry: Entry, asset: CatalogAsset): Pose {
  const { x, z, turn } = inHostFrame(host, entry)
  const [lx, lz] = [x / host.scale[0], z / host.scale[2]]
  const hanging = asset.attachTo === 'ceiling' && !!host.source
  const surface = host.source
    ? hanging
      ? geometryUndersideAt(host.source.manifest, lx, lz)
      : geometrySurfaceAt(host.source.manifest, lx, lz)
    : null
  const explicit = !hanging && entry.y !== undefined && entry.y > 0
  const flush = hanging && mountsFlush(asset)
  // A scripted fixture is origined at its top, so it hangs from there whatever its height.
  const seat = asset.script
    ? -ceilingSeatY({ asset, source: asset.script }, 0)
    : flush
      ? 0.02
      : (asset.dimensions?.[1] ?? 0)
  const drop = hanging ? seat : 0
  const y = explicit
    ? entry.y! - host.position[1]
    : surface
      ? surface.y * host.scale[1] - drop
      : (host.asset.surface?.height ?? host.asset.dimensions[1]) * host.scale[1]
  return {
    parentId: host.id,
    position: [lx * host.scale[0], y, lz * host.scale[2]],
    // A flush fixture tilts with a sloped underside (a can in a vault plane).
    rotation:
      flush && surface && 'normal' in surface
        ? flushMountRotation(surface.normal, turn)
        : [0, turn, 0],
    ...(!explicit && surface?.part ? { restingOn: surface.part } : {}),
  }
}

/** Two items nearer than this, in the frame of one host, are at one point (m). */
const SAME_POINT_M = 0.02

/**
 * The points of a host where a placed item lands on another, placed with it or there before: one
 * warning a point. Items back to back on the two sides of a wall share a point and are not stacked,
 * nor is a piece on the rug it is centred on.
 */
function stackedWarnings(nodes: SceneNodes, made: readonly ItemNode[]): StackedWarning[] {
  const points = new Map<string, ItemNode[][]>()
  for (const parentId of new Set(made.map((node) => node.parentId!)))
    points.set(
      parentId,
      queryNodes<ItemNode>(nodes, { type: 'item', parentId })
        .filter((node) => !isFloorUnderlay(node))
        .map((node) => [node]),
    )
  const landed = new Set<ItemNode[]>()
  for (const node of made) {
    if (isFloorUnderlay(node)) continue
    const here = points.get(node.parentId!)!
    const at = here.find(
      ([first]) =>
        first!.side === node.side &&
        Math.hypot(...node.position.map((value, i) => value - first!.position[i]!)) <= SAME_POINT_M,
    )
    if (at) {
      at.push(node)
      landed.add(at)
    } else here.push([node])
  }
  return [...landed].map((items) => {
    const names = [...new Set(items.map((item) => item.name ?? item.id))]
    const host = nodes[items[0]!.parentId!]
    return {
      code: 'items_stacked',
      itemIds: items.map((item) => item.id),
      message: `${items.length} items are at the same point of ${host?.name ?? items[0]!.parentId}, inside one another: ${names.slice(0, 6).join(', ')}${names.length > 6 ? ` and ${names.length - 6} more` : ''}. Move them apart with move_node, unless this is meant.`,
    }
  })
}

/**
 * `place_items`: catalog items on a level's floor, or on the host each names (a wall, a ceiling,
 * a shelf, an item standing on the floor), each placed or refused on its own.
 */
export const placeItems: AgentOperation<PlaceItemsInput> = (nodes, input, context) => {
  const catalog = context.catalog
  if (!catalog)
    refuse('no_catalog', 'This host has no item library to place from; build it with add_object.')
  const level = targetLevel(nodes, input, context)
  const create: NonNullable<SceneChanges['create']> = []
  const made: ItemNode[] = []
  const doorsOn: Record<string, DoorKeepout[]> = {}
  const make = (asset: CatalogAsset, pose: Pose) => {
    const node = ItemNode.parse({
      name: asset.name,
      parentId: pose.parentId,
      position: pose.position,
      rotation: pose.rotation,
      ...catalogItemFields(asset),
      ...pose.extra,
    })
    create.push({ node, parentId: pose.parentId })
    made.push(node)
    return node
  }

  const items = input.items.map((entry): Placed => {
    const { assetId, x, z, rotation = 0, targetNodeId } = entry
    const asset = catalog.find((candidate) => candidate.id === assetId)
    if (!asset)
      return refused(
        assetId,
        'asset_not_found',
        `Asset "${assetId}" is not in the library. Find a valid id with search_assets.`,
      )
    const host = targetNodeId ? (nodes[targetNodeId] as AnyNode | undefined) : undefined
    if (targetNodeId && !host)
      return refused(assetId, 'host_not_found', `Host not found: ${targetNodeId}.`)

    if (
      isNativeWall(host) ||
      host?.type === 'ceiling' ||
      host?.type === 'shelf' ||
      host?.type === 'item'
    ) {
      let pose: Pose | Placed
      if (isNativeWall(host)) pose = onWall(host, entry, asset)
      else if (host.type === 'ceiling') pose = onCeiling(nodes, host, entry, asset)
      else {
        if (nodes[host.parentId ?? '']?.type !== 'level')
          return refused(
            assetId,
            'host_not_on_level',
            `${host.name ?? host.id} rests on ${host.parentId}: only an item or a shelf standing on a floor hosts another here.`,
          )
        pose = host.type === 'shelf' ? onShelf(host, entry, asset) : onItem(host, entry, asset)
      }
      if ('ok' in pose) return pose
      const node = make(asset, pose)
      return {
        ok: true,
        itemId: node.id,
        assetId,
        name: asset.name,
        x,
        z,
        hostId: host.id,
        ...(pose.side ? { side: pose.side } : {}),
        ...(pose.restingOn ? { restingOn: pose.restingOn } : {}),
        ...(isNativeWall(host) && entry.rotation !== undefined
          ? {
              info: {
                code: 'rotation_ignored' as const,
                message:
                  'Rotation is ignored on a wall host: the item faces its selected wall side in the wall’s local frame.',
              },
            }
          : {}),
      }
    }

    // A floor: the level named, or the level holding the room or slab named.
    const floorId = !host
      ? level.id
      : host.type === 'level'
        ? host.id
        : host.type === 'zone' || isNativeSlab(host)
          ? (host.parentId ?? '')
          : null
    if (!floorId || nodes[floorId]?.type !== 'level')
      return refused(
        assetId,
        'unsupported_host',
        `A ${host?.type} hosts no item: name a wall, a ceiling, a shelf, an item standing on the floor, or a room, slab or level for its floor.`,
      )
    const onRoofLevel = roofLevelRefusal(nodes, floorId, `"${asset.name}"`)
    if (onRoofLevel) return refused(assetId, onRoofLevel.code, onRoofLevel.message)
    const rooms = roomsOn(nodes, floorId)
    const room = rooms.find((polygon) => pointInPolygon([x, z], polygon))
    if (rooms.length && !isOutdoor(asset) && !room)
      return refused(
        assetId,
        'outside_rooms',
        `"${asset.name}" at (${x}, ${z}) is outside every room on this level: indoor items go inside a room (read the rooms with get_zones); trees and garden items may stand outside. Outside a room, ${OUTSIDE_SOURCES}`,
      )
    doorsOn[floorId] ??= collectDoorKeepouts(
      queryNodes(nodes, { type: ['door', 'wall', 'level'] }),
      { levelId: floorId },
    )
    const misfit = floorFit(nodes, floorId, entry, asset, doorsOn[floorId])
    if (misfit) return misfit
    const node = make(asset, {
      parentId: floorId,
      position: [x, 0, z],
      rotation: [0, (rotation * Math.PI) / 180, 0],
    })
    return {
      ok: true,
      itemId: node.id,
      assetId,
      name: asset.name,
      x,
      z,
      ...(host ? { hostId: floorId } : {}),
    }
  })
  const failed = items.length - create.length
  // Only said, never written: read untracked, so what others place here meanwhile is no conflict.
  const warnings = stackedWarnings(untracked(nodes), made)
  return {
    result: {
      ok: failed === 0,
      levelId: level.id,
      items,
      ...(warnings.length ? { warnings } : {}),
      message: `${
        failed
          ? `Placed ${create.length} of ${items.length} items (${failed} refused).`
          : `Placed ${create.length} item${create.length === 1 ? '' : 's'}.`
      }${warnings.length ? ' Some are at the same point as another: see warnings.' : ''}`,
    },
    ...(create.length ? { changes: { create } } : {}),
  }
}
