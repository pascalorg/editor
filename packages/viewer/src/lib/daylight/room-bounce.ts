import { Color, Vector3 } from 'three'
import { dot, vec3 } from 'three/tsl'
import type { Node } from 'three/webgpu'
import { luminance } from './lamp-flux'
import type { SdfBox } from './ultra-sdf-scene'

/** The walls and floors no finish is known for: white plaster over wood and textiles. */
const PLAIN = new Color(1.0, 0.93, 0.84)
/** Share of a lamp's own light that stands in for the bounces the room table leaves out. */
export const LAMP_BOUNCED = 0.35

type Rooms = {
  rooms: readonly { enclosed: boolean; ceilingY: number; zone: { id: string; group?: string } }[]
  roomAt(point: Vector3): number
}
type Box = Pick<SdfBox, 'center' | 'extent' | 'cos' | 'sin' | 'color'>

/** Metres between the points that look for the room of a face, and how many there are at most. */
const STEP = 0.5
const MOST = 6
/** Metres along a square of the plan. */
const SQUARE = 2
/** Metres off a face that its room must hold. */
const INSIDE = 0.1
/** The same for a box that hides it: next to none, a finish is 1 mm to 1 cm in front of its core. */
const BURIED = 5e-4
const _color = new Color()

function holds({ center, extent, cos, sin }: Box, { x, y, z }: Vector3) {
  if (Math.abs(y - center.y) > extent.y) return false
  const [dx, dz] = [x - center.x, z - center.z]
  return Math.abs(dx * cos + dz * sin) <= extent.x && Math.abs(dz * cos - dx * sin) <= extent.z
}

/** The boxes over each square of the plan, for looking up those that hold a point. */
function overPlan(boxes: readonly Box[]) {
  const squares = new Map<string, Box[]>()
  const at = (v: number) => Math.floor(v / SQUARE)
  for (const box of boxes) {
    const { center, extent, cos, sin } = box
    const [c, s] = [Math.abs(cos), Math.abs(sin)]
    const [w, d] = [c * extent.x + s * extent.z, s * extent.x + c * extent.z]
    for (let x = at(center.x - w); x <= at(center.x + w); x++)
      for (let z = at(center.z - d); z <= at(center.z + d); z++) {
        const square = squares.get(`${x},${z}`)
        if (square) square.push(box)
        else squares.set(`${x},${z}`, [box])
      }
  }
  return ({ x, z }: Vector3) => squares.get(`${at(x)},${at(z)}`) ?? []
}

/**
 * Hue of the light each room bounces, by open-plan group or zone, from the boxes that stand for its
 * surfaces. In a closed room it is that of the light let in times r / (1 - r), with r the mean
 * reflectance of the surfaces: a white room keeps the light as it is, tiles colour all of it.
 */
export function roomBounceHues(lighting: Rooms, boxes: readonly Box[]): Map<string, Color> {
  const surfaces = new Map<string, { sum: Color; area: number }>()
  const [face, point] = [new Vector3(), new Vector3()]
  const along = [new Vector3(), new Vector3(0, 1, 0), new Vector3()] as const
  const over = overPlan(boxes)
  for (const box of boxes) {
    const { center, extent, cos, sin, color } = box
    along[0].set(cos, 0, sin)
    along[2].set(-sin, 0, cos)
    const half = extent.toArray()
    for (let axis = 0; axis < 3; axis++) {
      const [u, v] = [(axis + 1) % 3, (axis + 2) % 3] as [number, number]
      const count = (i: number) => Math.min(MOST, Math.max(1, Math.ceil((2 * half[i]!) / STEP)))
      const [nu, nv] = [count(u), count(v)]
      const area = (4 * half[u]! * half[v]!) / (nu * nv)
      for (const side of [-1, 1]) {
        for (let i = 0; i < nu * nv; i++) {
          face
            .copy(center)
            .addScaledVector(along[axis]!, side * half[axis]!)
            .addScaledVector(along[u]!, half[u]! * (((i % nu) * 2 + 1) / nu - 1))
            .addScaledVector(along[v]!, half[v]! * ((Math.floor(i / nu) * 2 + 1) / nv - 1))
          point.copy(face).addScaledVector(along[axis]!, side * INSIDE)
          const room = lighting.rooms[lighting.roomAt(point)]
          if (!room?.enclosed || point.y > room.ceilingY) continue
          face.addScaledVector(along[axis]!, side * BURIED)
          if (over(face).some((other) => other !== box && holds(other, face))) continue
          const key = room.zone.group ?? room.zone.id
          const found = surfaces.get(key) ?? { sum: new Color(0, 0, 0), area: 0 }
          surfaces.set(key, found)
          found.area += area
          found.sum.add(_color.copy(color).multiplyScalar(area))
        }
      }
    }
  }
  const hues = new Map<string, Color>()
  for (const [key, { sum, area }] of surfaces) {
    const hue = sum.multiplyScalar(1 / area)
    for (const c of ['r', 'g', 'b'] as const) hue[c] /= 1 - Math.min(hue[c], 0.95)
    const level = luminance(hue)
    if (level > 1e-4) hues.set(key, hue.multiplyScalar(1 / level))
  }
  return hues
}

type TintedRooms = Rooms & {
  readonly bounceHues: ReadonlyMap<string, Color>
  setBounceHues(hues: ReadonlyMap<string, Color>): void
}

/** A change of hue too small to see: the light is not worked out again for a chair that moved. */
const SAME_HUE = 0.01
function sameHues(a: ReadonlyMap<string, Color>, b: ReadonlyMap<string, Color>) {
  if (a.size !== b.size) return false
  for (const [key, { r, g, b: blue }] of a) {
    const other = b.get(key)
    if (!other) return false
    const apart = Math.max(Math.abs(r - other.r), Math.abs(g - other.g), Math.abs(blue - other.b))
    if (apart > SAME_HUE) return false
  }
  return true
}

/** The boxes are built again for every geometry the scene loads, mostly into the same ones. */
function sameBoxes(a: readonly Box[], b: readonly Box[]) {
  return (
    a.length === b.length &&
    a.every((box, i) => {
      const { center, extent, cos, sin, color } = b[i]!
      return (
        box.cos === cos &&
        box.sin === sin &&
        box.center.equals(center) &&
        box.extent.equals(extent) &&
        box.color.equals(color)
      )
    })
  )
}

/** Gives the rooms the hues of the boxes that stand for them, until it is disposed of. */
export function createBounceTint(lighting: TintedRooms, getBoxes: () => readonly Box[] | null) {
  let boxes: readonly Box[] | null = null
  let rooms: Rooms['rooms'] | null = null
  let given: ReadonlyMap<string, Color> | null = null
  return {
    /** Whether the light of the rooms changed. */
    update(): boolean {
      const next = getBoxes()
      if (!next) return false
      if (boxes && rooms === lighting.rooms && (next === boxes || sameBoxes(next, boxes)))
        return false
      boxes = next
      rooms = lighting.rooms
      const hues = roomBounceHues(lighting, next)
      if (sameHues(hues, lighting.bounceHues)) return false
      given = hues
      lighting.setBounceHues(hues)
      return true
    },
    dispose() {
      if (given && lighting.bounceHues === given) lighting.setBounceHues(new Map())
    },
  }
}

/** `light` after it has bounced about a room, `share` of it, as bright as it was. */
export function tintBounced(light: Color, hue: Color | undefined, share = 1): Color {
  if (!hue) return light
  const before = luminance(light)
  light.r *= 1 + share * (hue.r - 1)
  light.g *= 1 + share * (hue.g - 1)
  light.b *= 1 + share * (hue.b - 1)
  const after = luminance(light)
  return after > 0 ? light.multiplyScalar(before / after) : light
}

/** What a room makes of the daylight its surfaces bounce. */
export function bouncedDaylight(light: Color, hue: Color | undefined): Color {
  const plain = luminance(_color.copy(light).multiply(PLAIN))
  if (!hue) return light.multiply(PLAIN)
  const own = luminance(light)
  return tintBounced(light, hue).multiplyScalar(own > 0 ? plain / own : 1)
}

const LUMA = vec3(0.2126, 0.7152, 0.0722)
/**
 * Change to the indirect light `lit` of a surface in a crease, by day. What hides a part of the room
 * from it hides the window as well, and sends the light of the room instead: as bright as the shading
 * leaves it, but in the hue of `bounce` and not in that of the sky.
 */
export function creaseHue(
  lit: Node<'vec3'>,
  albedo: Node<'vec3'>,
  visibility: Node<'float'>,
  bounce: Node<'vec3'>,
): Node<'vec3'> {
  const level = dot(bounce, LUMA).toVar()
  const light = dot(lit.div(albedo.max(1e-3)), LUMA)
  const inside = albedo.mul(bounce).mul(light.div(level.max(1e-5)))
  const hidden = level.greaterThan(1e-5).select(visibility.oneMinus(), 0)
  return inside.sub(lit).mul(hidden)
}
