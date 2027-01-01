import { type Color, MathUtils, type Vector3 } from 'three'
import { dot, If, int, Loop, max, min, select, smoothstep, vec2, vec3 } from 'three/tsl'
import type { Node } from 'three/webgpu'
import { lampBounce } from './lamp-flux'
import { pointInPolygon } from './polygon'
import { daylightUniforms } from './runtime'

/** Floor area in m² and height in m: an ordinary room up to the first, a hall from the last. */
const HALL_AREA = [40, 60] as const
const HALL_HEIGHT = [3.5, 4.5] as const
/**
 * Lamp light between the surfaces of a hall on an Ultra night, × what every tier draws. That is a
 * fifth of what the surfaces give back: enough in a small room, where no wall is far from a lamp.
 */
const HALL_BOUNCE = 2.5
/** How far in front of a surface its light comes from, and past an open hall it fades, in m. */
const REACH = 2
/**
 * [floor, ceiling, first wall, walls] [lowest x, lowest z, highest x, highest z] [lamp bounce.rgb],
 * then [x, z, next x, next z] per wall.
 */
const HALL_TEXELS = 3

type Space = {
  enclosed: boolean
  enclosure: { samples: number; covered: number }
  zone: { polygon: [number, number][] }
  area: number
  centroid: Vector3
  ceilingY: number
  surfaces: number
}

type HallLamp = {
  position: Vector3
  color: Color
  intensity: number
  candela?: number
  on: boolean
}

type Hall = {
  polygon: [number, number][]
  floor: number
  ceiling: number
  surfaces: number
  gain: number
  lamps: HallLamp[]
}

const spaceHeight = ({ ceilingY, centroid }: Pick<Space, 'ceilingY' | 'centroid'>) =>
  ceilingY - centroid.y

/** 0 for an ordinary room, 1 for a hall. Open-plan members count as the one space they are. */
export function hallShare(members: readonly Pick<Space, 'area' | 'ceilingY' | 'centroid'>[]) {
  const area = members.reduce((sum, room) => sum + room.area, 0)
  const height = Math.max(...members.map(spaceHeight))
  return Math.max(
    MathUtils.smoothstep(area, ...HALL_AREA),
    MathUtils.smoothstep(height, ...HALL_HEIGHT),
  )
}

export const hallGain = (share: number) => MathUtils.lerp(1, HALL_BOUNCE, share)

/**
 * The tall roofed spaces that are open to the outside: atriums, arrival courts. Their lamps count as
 * exterior ones, which bounce nothing, and the room map only knows the storey they start from. A
 * porch is no hall however wide: most of its light leaves.
 */
export function openHalls(rooms: readonly Space[], lamps: readonly HallLamp[]): Hall[] {
  const halls: Hall[] = []
  for (const room of rooms) {
    const { enclosed, enclosure, zone, centroid, ceilingY: ceiling, surfaces } = room
    const share = MathUtils.smoothstep(spaceHeight(room), ...HALL_HEIGHT)
    if (enclosed || enclosure.covered * 2 <= enclosure.samples || share <= 0) continue
    const { polygon } = zone
    const floor = centroid.y
    // A fitting recessed in the slab lights the storey below it, as in `RoomLighting`.
    const inside = lamps.filter(({ position: { x, y, z } }) => {
      return y - 0.3 >= floor && y - 0.3 <= ceiling && pointInPolygon(x, z, polygon)
    })
    if (inside.length)
      halls.push({ polygon, floor, ceiling, surfaces, gain: hallGain(share), lamps: inside })
  }
  return halls
}

export const hallTexels = (halls: readonly Hall[]) =>
  halls.reduce((sum, { polygon }) => sum + HALL_TEXELS + polygon.length, 0)

export function writeHalls(halls: readonly Hall[], data: Float32Array, start: number) {
  let wall = halls.length * HALL_TEXELS
  halls.forEach(({ polygon, floor, ceiling, surfaces, gain, lamps }, i) => {
    const slot = (start + i * HALL_TEXELS) * 4
    const [xs, zs] = [0, 1].map((axis) => polygon.map((corner) => corner[axis]!)) as number[][]
    const least = [Math.min(...xs!), Math.min(...zs!)]
    const most = [Math.max(...xs!), Math.max(...zs!)]
    data.set([floor, ceiling, wall, polygon.length, ...least, ...most], slot)
    lampBounce(lamps, surfaces, exteriorCandela)
      .multiplyScalar(gain)
      .toArray(data, slot + 8)
    polygon.forEach((corner, k) => {
      const next = polygon[(k + 1) % polygon.length]!
      data.set([...corner, ...next], (start + wall + k) * 4)
    })
    wall += polygon.length
  })
}

/** Outside, a lamp shines at its authored level where that is lower. */
export const exteriorCandela = ({ candela, intensity }: Pick<HallLamp, 'candela' | 'intensity'>) =>
  Math.min(candela ?? Infinity, intensity)

/** Lamp light a room's surfaces return, by facing: ceilings catch more of it than floors. */
export const bounceFacing = (normal: Node<'vec3'>) => normal.y.mul(-0.35).add(0.85)

/** Gain on the lamp light between the surfaces of an enclosed room, from its `hallGain`. */
export const hallGainNode = (gain: Node<'float'>) =>
  gain.max(1).sub(1).mul(daylightUniforms.ultraHallBounce).add(1)

type Texel = (index: Node<'int'>) => Node<'vec4'>

/** Distance in plan from `p` to the outline of a hall, negative inside. */
function pastWalls(p: Node<'vec2'>, texel: Texel, first: Node<'int'>, count: Node<'int'>) {
  const nearest = vec2(1e9, 1).toVar()
  Loop({ start: int(0), end: count, type: 'int', condition: '<' }, ({ i }) => {
    const wall = texel(first.add(i as Node<'int'>)).toVar()
    const along = wall.zw.sub(wall.xy).toVar()
    const from = p.sub(wall.xy).toVar()
    const share = dot(from, along).div(dot(along, along).max(1e-6)).clamp(0, 1)
    const away = from.sub(along.mul(share)).toVar()
    // An even-odd test, as `pointInPolygon`: each wall crossed on the way out flips the side.
    const [here, there] = [wall.y, wall.w].map((z) => select(z.greaterThan(p.y), 1, 0))
    const side = from.x.mul(along.y).sub(from.y.mul(along.x)).mul(along.y)
    const crossed = here!.notEqual(there!).and(side.lessThan(0))
    nearest.assign(
      vec2(min(nearest.x, dot(away, away)), select(crossed, nearest.y.negate(), nearest.y)),
    )
  })
  return nearest.x.sqrt().mul(nearest.y)
}

/**
 * Lamp light between the surfaces of the open halls. Sampled in front of the surface, so the outer
 * face of a wall and the slab below stay dark.
 */
export function addHallLight(
  light: Node<'vec3'>,
  texel: Texel,
  start: Node<'int'>,
  count: Node<'int'>,
  position: Node<'vec3'>,
  normal: Node<'vec3'>,
) {
  const { ultraHallBounce } = daylightUniforms
  If(ultraHallBounce.greaterThan(0), () => {
    const front = position.add(normal.mul(REACH)).toVar()
    const held = vec3(0).toVar()
    Loop({ start: int(0), end: count, type: 'int', condition: '<' }, ({ i }) => {
      const index = start.add((i as Node<'int'>).mul(HALL_TEXELS)).toVar()
      const hall = texel(index).toVar()
      const box = texel(index.add(1)).toVar()
      const beside = max(box.xy.sub(front.xz), front.xz.sub(box.zw)).toVar()
      const past = max(beside.x, beside.y, hall.x.sub(front.y), front.y.sub(hall.y)).toVar()
      If(past.lessThan(REACH), () => {
        past.assign(max(past, pastWalls(front.xz, texel, start.add(int(hall.z)), int(hall.w))))
        const fade = smoothstep(0, REACH, past).oneMinus()
        held.assign(max(held, texel(index.add(2)).xyz.mul(fade)))
      })
    })
    light.addAssign(held.mul(bounceFacing(normal)).mul(ultraHallBounce))
  })
}
