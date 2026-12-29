import {
  type AnyNode,
  type AnyNodeId,
  getLevelElevations,
  getScaledDimensions,
  type ItemNode,
  type LevelNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { Color, type Matrix4, Vector3 } from 'three'
import {
  abs,
  dot,
  exp,
  Fn,
  float,
  If,
  int,
  Loop,
  max,
  min,
  mix,
  smoothstep,
  storage,
  vec3,
  vec4,
} from 'three/tsl'
import { type Node, type NodeBuilder, StorageBufferAttribute } from 'three/webgpu'
import { type Part, shapeOf } from './interior-parallax-shapes'
import { daylightRooms } from './rooms'

/**
 * The largest pieces that stand in each room, as boxes a far pane can look at: 36 KB in one
 * read-only storage buffer, with no texture and no sampler.
 */
const MOST_ROOMS = 1024
const MOST_BOXES = 2048
export const PIECES_PER_ROOM = 4
const HEADER = MOST_ROOMS / 4

/**
 * Metres. Roofs, glazing and other buildings-as-items are larger, rugs and panels thinner. What
 * stands taller than a sideboard reads as a slab across a window, not as furniture.
 */
const PIECE = { long: 7, tall: 1.5, low: 0.3, thin: 0.3, off: 1.2 } as const
/** Where the outline of a piece starts to melt, from its middle at 0 to its faces at 1. */
const SOFT = 0.48
/** How much of what lies behind a piece it hides at most, and how far its finish joins the room's. */
const PRESENCE = 0.92
const MUTED = 0.25

/** Fallback soft mass colour from manifest slots when a culled interior mesh is not loaded yet. */
const FALLBACK_FURNITURE_COLOR = new Color(0.22, 0.16, 0.12)
function manifestFallbackParts(item: ItemNode): Part[] {
  const slots = item.source?.manifest?.slots
  let chosen: Color | null = null
  if (Array.isArray(slots)) {
    for (const slot of slots) {
      if (slot.transparent || slot.emissive || !slot.color) continue
      const c = new Color(slot.color)
      // Prefer richer upholstery/wood/leather tones over pure white trims.
      if (!chosen || c.r + c.g + c.b < chosen.r + chosen.g + chosen.b) chosen = c
    }
  }
  const color = (chosen ?? FALLBACK_FURNITURE_COLOR).clone()
  return [{ low: new Vector3(0.06, 0, 0.06), high: new Vector3(0.94, 0.92, 0.94), color }]
}

/** World-space piece placement directly from scene graph when a culled item has no live mesh. */
function pieceFromSceneNode(
  item: ItemNode,
  sceneNodes: Record<string, AnyNode | undefined>,
  elevations: ReturnType<typeof getLevelElevations>,
): Piece | null {
  if (item.visible === false || item.asset.attachTo === 'ceiling') return null
  const size = getScaledDimensions(item)
  const [width, height, depth] = size
  const [thin, long] = [Math.min(width, depth), Math.max(width, depth)]
  if (thin < PIECE.thin || long > PIECE.long || height < PIECE.low || height > PIECE.tall)
    return null
  let levelId: AnyNodeId | null = null
  let cursor = item.parentId
  let guard = 0
  while (cursor && guard++ < 6) {
    const parent = sceneNodes[cursor]
    if (!parent) break
    if (parent.type === 'level') {
      levelId = parent.id
      break
    }
    cursor = parent.parentId
  }
  if (!levelId) return null
  const levelElev = elevations.get(levelId)
  if (!levelElev) return null
  const bld = levelElev.buildingId
    ? (sceneNodes[levelElev.buildingId] as
        | { position?: [number, number, number]; rotation?: [number, number, number] | number }
        | undefined)
    : undefined
  const bPos = bld?.position ?? [0, 0, 0]
  const bRot = Array.isArray(bld?.rotation)
    ? (bld.rotation[1] ?? 0)
    : typeof bld?.rotation === 'number'
      ? bld.rotation
      : 0
  const cos = Math.cos(bRot)
  const sin = Math.sin(bRot)
  const [lx, ly, lz] = item.position
  const foot = new Vector3(
    (bPos[0] ?? 0) + lx * cos + lz * sin,
    (bPos[1] ?? 0) + levelElev.baseY + ly,
    (bPos[2] ?? 0) - lx * sin + lz * cos,
  )
  const yaw = (item.rotation?.[1] ?? 0) + bRot
  return { foot, size, yaw, parts: [] }
}

export type Piece = {
  /** The middle of its foot. */
  foot: Vector3
  size: readonly [number, number, number]
  yaw: number
  /** None until its meshes are read. */
  parts: readonly Part[]
}

/** Where an item stands, or null for one that is no furniture. */
export function pieceOf(item: ItemNode, matrix: Matrix4): Piece | null {
  if (item.visible === false || item.asset.attachTo === 'ceiling') return null
  const e = matrix.elements
  const size = getScaledDimensions(item)
  const [width, height, depth] = size
  const [thin, long] = [Math.min(width, depth), Math.max(width, depth)]
  if (thin < PIECE.thin || long > PIECE.long || height < PIECE.low || height > PIECE.tall)
    return null
  // Lying or leaning pieces are not worth a box that stands.
  if (e[5]! < 0.9 * Math.hypot(e[4]!, e[5]!, e[6]!)) return null
  return {
    foot: new Vector3(e[12]!, e[13]!, e[14]!),
    size,
    yaw: Math.atan2(-e[2]!, e[0]!),
    parts: [],
  }
}

const volume = ({ size }: Piece) => size[0] * size[1] * size[2]

/** The pieces a room is known by: its largest. */
export const largest = (pieces: readonly Piece[]) =>
  [...pieces].sort((a, b) => volume(b) - volume(a)).slice(0, PIECES_PER_ROOM)

/** Writes the boxes of each room, largest piece first. With too many, every room gives up its last. */
export function packPieces(rooms: ReadonlyMap<number, readonly Piece[]>, data: Float32Array) {
  const kept = [...rooms]
    .filter(([room]) => room >= 0 && room < MOST_ROOMS)
    .map(([room, pieces]) => ({
      room,
      boxes: largest(pieces).flatMap((piece) => piece.parts.map((part) => ({ piece, part }))),
    }))
  const capacity = Math.min(MOST_BOXES, Math.max(0, Math.floor((data.length / 4 - HEADER) / 2)))
  let most = PIECES_PER_ROOM * 2
  const total = () => kept.reduce((sum, { boxes }) => sum + Math.min(most, boxes.length), 0)
  while (most > 1 && total() > capacity) most--
  data.fill(0)
  let next = 0
  for (const { room, boxes } of kept) {
    const count = Math.min(most, boxes.length, capacity - next)
    if (count <= 0) continue
    data[room] = next * 16 + count
    for (const { piece, part } of boxes.slice(0, count)) {
      const { foot, size, yaw } = piece
      const { low, high, color } = part
      const [x, y, z] = [0, 1, 2].map(
        (i) => ((low.getComponent(i) + high.getComponent(i)) / 2 - (i === 1 ? 0 : 0.5)) * size[i]!,
      ) as [number, number, number]
      const half = [0, 1, 2].map(
        (i) => ((high.getComponent(i) - low.getComponent(i)) / 2) * size[i]!,
      )
      const [cos, sin] = [Math.cos(yaw), Math.sin(yaw)]
      // Three 8-bit roots, which a float holds exactly.
      const byte = (value: number) => Math.round(Math.sqrt(Math.min(1, Math.max(0, value))) * 255)
      const rgb = byte(color.r) + byte(color.g) * 256 + byte(color.b) * 65536
      const middle = [foot.x + x * cos + z * sin, foot.y + y, foot.z - x * sin + z * cos]
      data.set([...middle, rgb], (HEADER + next * 2) * 4)
      data.set([...half, yaw], (HEADER + next * 2 + 1) * 4)
      next++
    }
  }
}

/**
 * Milliseconds between two looks at a scene in motion, and how long one is watched after a change.
 * Pieces still loading by then are looked for at a slower pace.
 */
const PACE = 250
const WATCH = 1500
const LOADING = 30_000
const LATE_PACE = 2000
/** Milliseconds of a frame for reading the meshes of new pieces. */
const SHAPING = 3

function furnitureTable() {
  const attribute = new StorageBufferAttribute(new Float32Array((HEADER + MOST_BOXES * 2) * 4), 4)
  attribute.name = 'roomFurniture'
  const shapes = new WeakMap<AnyNode, Part[]>()
  let nodes: unknown = null
  let rooms: unknown = null
  let changed = 0
  let looked = Number.NEGATIVE_INFINITY
  /** Pieces whose meshes are still to read. */
  let unread = 0

  function look() {
    const start = performance.now()
    const sceneNodes = useScene.getState().nodes
    const elevations = getLevelElevations(sceneNodes)
    // Map each prototype level to its linked copies so repeated tower storeys (e.g. Burj suites)
    // inherit their prototype's real furniture silhouettes at zero extra mesh-read cost.
    const linkedByProto = new Map<
      string,
      { dy: number; rad: number; mx: number; mz: number; ox: number; oz: number }[]
    >()
    for (const node of Object.values(sceneNodes)) {
      if (node.type !== 'level') continue
      const linked = (node as LevelNode).instanceOf
      if (!linked?.prototypeLevelId) continue
      const protoElev = elevations.get(linked.prototypeLevelId as AnyNodeId)
      const copyElev = elevations.get(node.id)
      if (!protoElev || !copyElev) continue
      const bld = copyElev.buildingId
        ? (sceneNodes[copyElev.buildingId] as { position?: [number, number, number] } | undefined)
        : undefined
      const list = linkedByProto.get(linked.prototypeLevelId) ?? []
      list.push({
        dy: copyElev.baseY - protoElev.baseY,
        rad: ((linked.rotationDeg ?? 0) * Math.PI) / 180,
        mx: linked.mirrorAxis === 'x' ? -1 : 1,
        mz: linked.mirrorAxis === 'z' ? -1 : 1,
        ox: bld?.position?.[0] ?? 0,
        oz: bld?.position?.[2] ?? 0,
      })
      linkedByProto.set(linked.prototypeLevelId, list)
    }

    const found = new Map<number, (Piece & { node: ItemNode })[]>()
    const middle = new Vector3()
    const addToRoom = (piece: Piece & { node: ItemNode }) => {
      const room = daylightRooms.roomAt(middle.copy(piece.foot).setY(piece.foot.y + 0.3))
      const inside = daylightRooms.rooms[room]
      if (!inside?.enclosed || Math.abs(piece.foot.y - inside.centroid.y) > PIECE.off) return
      const pieces = found.get(room)
      if (pieces) pieces.push(piece)
      else found.set(room, [piece])
    }

    for (const node of Object.values(sceneNodes)) {
      if (node.type !== 'item') continue
      const object = sceneRegistry.nodes.get(node.id)
      const piece =
        (object ? pieceOf(node, object.matrixWorld) : null) ??
        pieceFromSceneNode(node, sceneNodes, elevations)
      if (!piece) continue
      addToRoom({ ...piece, node })
      // Project prototype-level furniture onto every linked storey copy.
      let parentId = node.parentId
      let guard = 0
      while (parentId && guard++ < 6) {
        const parent = sceneNodes[parentId as AnyNodeId]
        if (!parent) break
        if (parent.type === 'level') {
          const copies = linkedByProto.get(parent.id)
          if (copies) {
            for (const copy of copies) {
              const lx = (piece.foot.x - copy.ox) * copy.mx
              const lz = (piece.foot.z - copy.oz) * copy.mz
              const cos = Math.cos(copy.rad)
              const sin = Math.sin(copy.rad)
              const foot = new Vector3(
                copy.ox + lx * cos + lz * sin,
                piece.foot.y + copy.dy,
                copy.oz - lx * sin + lz * cos,
              )
              const yaw = (copy.mx * copy.mz < 0 ? -piece.yaw : piece.yaw) - copy.rad
              addToRoom({ ...piece, foot, yaw, node })
            }
          }
          break
        }
        parentId = parent.parentId
      }
    }
    unread = 0
    for (const [room, pieces] of found) {
      const chosen = largest(pieces) as (Piece & { node: ItemNode })[]
      for (const piece of chosen) {
        let parts = shapes.get(piece.node)
        if (!parts && performance.now() - start < SHAPING) {
          const object = sceneRegistry.nodes.get(piece.node.id)
          if (object) {
            parts = shapeOf(object, object.matrixWorld, piece.size) ?? undefined
            if (parts) shapes.set(piece.node, parts)
          }
        }
        if (parts) {
          piece.parts = parts
        } else {
          // Even when culled/unloaded at > 40 m, supply real-dimension + manifest-colour fallback
          // silhouettes so distant glass interiors never render as empty rooms.
          piece.parts = manifestFallbackParts(piece.node)
          unread++
        }
      }
      found.set(room, chosen)
    }
    packPieces(found, attribute.array as Float32Array)
    attribute.needsUpdate = true
  }

  const table = storage(attribute, 'vec4', HEADER + MOST_BOXES * 2).toReadOnly()
  table.onRenderUpdate(() => {
    const now = performance.now()
    const scene = useScene.getState().nodes
    if (scene !== nodes || daylightRooms.rooms !== rooms) {
      nodes = scene
      rooms = daylightRooms.rooms
      changed = now
    }
    // Objects take their place a few frames after the document, and their finishes when loaded.
    const settled = now - changed > (unread ? LOADING : WATCH)
    if (settled && !unread) return
    if (now - looked < (settled ? LATE_PACE : PACE)) return
    looked = now
    look()
  })
  return table
}

let table: ReturnType<typeof furnitureTable> | null = null
type Entry = Node<'vec4'> & { element(index: Node<'int'>): Node<'float'> }
/** An entry of the table, or nothing at all where fragments have no storage buffers (WebGL). */
const entry = Fn(([index]: [Node<'int'>], builder: NodeBuilder) => {
  // Missing from the typings of three.
  const { isAvailable } = builder as unknown as { isAvailable(name: string): boolean }
  if (!isAvailable.call(builder, 'storageBuffer')) return vec4(0)
  table ??= furnitureTable()
  return table.element(index) as unknown as Node<'vec4'>
}) as unknown as (index: Node<'int'>) => Entry

/** Turns a direction of the world into the axes of a piece turned by `yaw`. */
const turned = (v: Node<'vec3'>, c: Node<'float'>, s: Node<'float'>) =>
  vec3(v.x.mul(c).sub(v.z.mul(s)), v.y, v.x.mul(s).add(v.z.mul(c)))

/**
 * A ray against one soft mass: how far in it enters its box, 1e6 for a miss, how high it passes the
 * middle (-1 to 1), and how much of the mass is there, 0 to 1. That goes by how near the ray comes to
 * the middle, so the outline is round and melts away: no face, edge or corner of a box shows.
 */
export function pieceHitNode(
  from: Node<'vec3'>,
  ray: Node<'vec3'>,
  extent: Node<'vec3'>,
  yaw: Node<'float'>,
) {
  const [c, s] = [yaw.cos().toVar(), yaw.sin().toVar()]
  const start = turned(from, c, s).toVar()
  const along = turned(ray, c, s).toVar()
  const slope = max(abs(along), 1e-5).mul(along.greaterThanEqual(0).select(vec3(1), vec3(-1)))
  const inverse = vec3(1).div(slope).toVar()
  const middle = start.mul(inverse).negate().toVar()
  const reach = extent.mul(abs(inverse)).toVar()
  const near = middle.sub(reach).toVar()
  const far = middle.add(reach)
  const enter = max(near.x, max(near.y, near.z)).toVar()
  const through = min(far.x, min(far.y, far.z)).sub(enter).toVar()
  const met = enter.greaterThan(0).and(through.greaterThan(0))
  const [out, step] = [start.div(extent).toVar(), along.div(extent).toVar()]
  const pass = out.sub(step.mul(dot(out, step).div(dot(step, step)))).toVar()
  // Below its middle it is wider, or it would float above the floor.
  const sunk = pass.y.lessThan(0).select(float(0.5), float(1))
  const round = vec3(pass.x, pass.y.mul(sunk), pass.z).pow(4)
  const off = round.x.add(round.y).add(round.z).pow(0.25)
  return {
    high: pass.y.clamp(-1, 1).toVar(),
    distance: met.select(enter, float(1e6)).toVar(),
    cover: met.select(smoothstep(SOFT, 1, off).oneMinus(), float(0)).toVar(),
  }
}

/**
 * What stands in `room` before `limit`, as a photograph from across a street shows it: soft masses
 * in the tone of the room, nearest in front. `light` is their finish under the lamps, times `cover`;
 * `shade` is how much of the floor or wall at `spot` they leave in the light. Inside an `Fn` only.
 */
export function roomFurnitureNode(
  room: Node<'int'>,
  origin: Node<'vec3'>,
  ray: Node<'vec3'>,
  limit: Node<'float'>,
  tone: Node<'vec3'>,
) {
  const light = vec3(0).toVar()
  const cover = float(0).toVar()
  const distance = float(limit).toVar()
  const shade = float(1).toVar()
  const word = float(0).toVar()
  If(room.greaterThanEqual(0).and(room.lessThan(MOST_ROOMS)), () => {
    word.assign(entry(room.div(4)).element(room.mod(4)))
  })
  const first = word.div(16).floor().toVar()
  const count = int(word.sub(first.mul(16))).toVar()
  const spot = origin.add(ray.mul(limit)).toVar()
  Loop({ start: int(0), end: count, type: 'int', condition: '<' }, ({ i }) => {
    const at = int(first).add(i).mul(2).add(HEADER).toVar()
    const place = entry(at).toVar()
    const shape = entry(at.add(1)).toVar()
    // Where it stands, the light goes missing softly around its foot.
    const beside = turned(spot.sub(place.xyz), shape.w.cos(), shape.w.sin())
    const gap = max(abs(beside).sub(shape.xyz), 0).length()
    shade.mulAssign(exp(gap.mul(-2.2)).mul(0.65).oneMinus())

    const hit = pieceHitNode(origin.sub(place.xyz), ray, shape.xyz, shape.w)
    const share = hit.cover
      .mul(hit.distance.lessThan(limit).select(float(PRESENCE), float(0)))
      .toVar()
    If(share.greaterThan(0), () => {
      const byte = (shift: number) => place.w.div(shift).floor().mod(256).div(255)
      const root = vec3(byte(1), byte(256), byte(65536)).toVar()
      const finish = mix(root.mul(root), tone, MUTED)
      // Lit from the ceiling, in one gradient.
      const glow = finish.mul(mix(0.35, 0.85, hit.high.mul(0.5).add(0.5))).toVar()
      const front = hit.distance.lessThan(distance)
      const behind = share.mul(cover.oneMinus())
      light.assign(
        front.select(glow.mul(share).add(light.mul(share.oneMinus())), light.add(glow.mul(behind))),
      )
      cover.addAssign(behind)
      distance.assign(min(distance, hit.distance))
    })
  })
  return { light, cover, distance, shade }
}
