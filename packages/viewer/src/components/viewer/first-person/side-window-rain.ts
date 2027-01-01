import { BufferAttribute, BufferGeometry, Group, MathUtils, Mesh, Vector3, Vector4 } from 'three'
import * as TSL from 'three/tsl'
import { getActiveDaylightAtmosphere } from '../../../lib/daylight/runtime'
import { paneTintNode } from '../../../lib/daylight/sky'
import { windowGainNode } from '../../../lib/daylight/window-radiance'
import { type DoorHinge, doorTurn } from './car-door'
import type { WindshieldRainRig } from './windshield-rain'

type N = any
const { clamp, damp, smoothstep } = MathUtils
const V = (x = 0, y = 0, z = 0) => new Vector3(x, y, z)

/**
 * The canopy of a car as one surface, in the car's frame: at each `station`, metres behind the middle
 * of the car, half its width at the sill, and the heights of the sill and of the crown. Around it
 * runs `round`, 0 at the sill and 1 at the crown.
 */
export type Canopy = {
  sections: readonly (readonly [station: number, half: number, sill: number, crown: number])[]
  /** From where to where the glass goes round, at stations between which its edges are straight. */
  door: readonly (readonly [station: number, from: number, to: number])[]
  roof: readonly (readonly [station: number, from: number, to: number])[]
  /** What the driver's door turns on with its glass. Without one it is welded shut. */
  hinge?: DoorHinge
}

/** Metres that the water lies over the surface: the glass itself is 4 mm under that. */
const LIFT = 0.001
/** What the canopy is in its sections: how square, how much narrower at the crown, how bowed. */
const [SQUARE, TUMBLE, BOW] = [2.6, 0.22, 0.2] as const

/** Monotone cubics through rows that start with what they are keyed by. */
function through(rows: Canopy['sections']) {
  const steps = rows
    .slice(1)
    .map((row, i) => row.map((v, c) => (v - rows[i]![c]!) / (row[0] - rows[i]![0])))
  const slope = (i: number, c: number) => {
    const [a, b] = [(steps[i - 1] ?? steps[i])![c]!, (steps[i] ?? steps[i - 1])![c]!]
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b)
  }
  return (at: number) => {
    const next = rows.findIndex(([key]) => at <= key)
    const i = clamp(next < 0 ? rows.length : next, 1, rows.length - 1) - 1
    const [from, to] = [rows[i]!, rows[i + 1]!]
    const h = to[0] - from[0]
    const s = clamp((at - from[0]) / h, 0, 1)
    const e = s * s * (3 - 2 * s)
    return [1, 2, 3].map((c) => {
      const bent = s * (1 - s) * ((1 - s) * slope(i, c) - s * slope(i + 1, c))
      return from[c]! * (1 - e) + to[c]! * e + h * bent
    }) as [number, number, number]
  }
}

/** A point of the canopy on the driver's right. */
export function canopyPoint(canopy: Canopy) {
  const section = through(canopy.sections)
  return (station: number, round: number) => {
    const [half, sill, crown] = section(station)
    const angle = (round * Math.PI) / 2
    const [out, up] = [Math.cos(angle), Math.sin(angle)].map((v) => Math.max(0, v) ** (2 / SQUARE))
    const bow = BOW * (1 - out! * out!) * smoothstep(-station, 0.05, 0.95)
    return V(half * out! * (1 - TUMBLE * up!), sill + (crown - sill) * up!, station - bow)
  }
}

/**
 * The panes by the number that the shader knows them by. The nearer to the eye, the finer drops, but
 * for the driver's door: open, it is twice as far off, and finer ones would be lost on it.
 */
const PANES = [
  { glass: 'door', side: -1, fine: 1.2 },
  { glass: 'door', side: 1, fine: 1.3 },
  // In two halves: a bar of carbon runs down the middle of the roof.
  { glass: 'roof', side: -1, fine: 1.7 },
  { glass: 'roof', side: 1, fine: 1.5 },
] as const

/**
 * The most between two columns of a pane, in metres along the car and in turns round it: a facet that
 * is any longer cuts through the glass. And how many quads high they are.
 */
const [COLUMN, ROWS] = [0.02, 20] as const
/** Lays all the panes of a canopy in one geometry, in the attributes that the windshield has. */
export function layWindows(canopy: Canopy) {
  const point = canopyPoint(canopy)
  const data: Record<string, [size: number, values: number[]]> = {
    position: [3, []],
    normal: [3, []],
    uv: [2, []],
    tangent: [4, []],
    foot: [4, []],
    head: [4, []],
  }
  const put = (name: string, ...values: number[]) => data[name]![1].push(...values)
  const index: number[] = []
  const facing = { door: V(), roof: V() }
  for (const [pane, { glass, side, fine }] of PANES.entries()) {
    const edges = canopy[glass]
    const first = edges[0]![0]
    const outline = edges.slice(1).flatMap((next, i) => {
      const gaps = next.map((v, c) => Math.abs(v - edges[i]![c]!) / COLUMN)
      const steps = Math.ceil(Math.max(...gaps))
      const step = (k: number) => edges[i]!.map((v, c) => MathUtils.lerp(v, next[c]!, k / steps))
      return Array.from({ length: steps }, (_, k) => step(k) as [number, number, number])
    })
    outline.push([...edges.at(-1)!])
    const start = data.position![1].length / 3
    for (const [i, [station, from, to]] of outline.entries()) {
      const at = (round: number) => {
        const p = point(station, round)
        const back = point(station + 1e-3, round)
          .sub(point(station - 1e-3, round))
          .normalize()
        const up = point(station, round + 1e-3).sub(point(station, round - 1e-3))
        const normal = V().crossVectors(up, back).normalize()
        for (const v of [p, back, up, normal]) v.x *= side
        return { p: p.addScaledVector(normal, LIFT), back, up, normal }
      }
      const [foot, head] = [at(from).p, at(to).p]
      // Metres round the canopy from a line that all the columns share, for the water to be even.
      let high = 0
      for (let j = 0, r = edges[0]![1]; r < from - 1e-6; j++) {
        const next = Math.min(from, r + 0.01)
        high += point(station, next).distanceTo(point(station, r))
        r = next
      }
      let before = foot
      for (let j = 0; j <= ROWS; j++) {
        const { p, back, up, normal } = at(MathUtils.lerp(from, to, j / ROWS))
        high += p.distanceTo(before)
        before = p
        const hand = Math.sign(V().crossVectors(normal, back).dot(up))
        put('position', ...p.toArray())
        put('normal', ...normal.toArray())
        put('tangent', ...back.toArray(), hand)
        // From the top of the glass at its front: the water turns with the wind about that point.
        put('uv', (station - first) * fine, (high - 0.3) * fine)
        put('foot', ...foot.toArray(), pane + 1)
        put('head', ...head.toArray(), pane + 1)
        facing[glass].add(V(Math.abs(normal.x) * (glass === 'door' ? 1 : side), normal.y, normal.z))
        if (i === outline.length - 1 || j === ROWS) continue
        const corner = start + i * (ROWS + 1) + j
        const [across, over] = [corner + ROWS + 1, corner + 1]
        const quad = [corner, over, across, across, over, across + 1]
        index.push(...(side > 0 ? quad : quad.reverse()))
      }
    }
  }
  const geometry = new BufferGeometry().setIndex(index)
  for (const [name, [size, values]] of Object.entries(data))
    geometry.setAttribute(name, new BufferAttribute(new Float32Array(values), size))
  geometry.computeBoundingSphere()
  /** How steep the glass is, 0 lying flat to 1 upright, from the way it faces on the whole. */
  const steep = (normal: Vector3) => Math.sqrt(1 - normal.normalize().y ** 2)
  return { geometry, steep: { door: steep(facing.door), roof: steep(facing.roof) } }
}

/** Slope that a drop holds on to without running down it. */
const HOLD = 0.12
/**
 * How water goes over glass this `steep`, at a speed in m/s. Its weight pulls it down the slope, the
 * wind pulls it back along the car, and it follows the two together: `turn` is 0 straight down and a
 * quarter turn straight back, and `strength` is 0 while neither moves it.
 */
export function windowFlow(steep: number, speed: number) {
  const [fall, wind] = [Math.max(0, steep - HOLD), (Math.max(0, speed) / 10.5) ** 2]
  const pull = Math.hypot(fall, wind)
  return {
    turn: Math.atan2(wind + 1e-6, fall),
    /** Metres a second. */
    rate: 0.12 * pull * smoothstep(pull, 0.05, 0.3),
    strength: smoothstep(pull, 0.05, 0.3),
  }
}

/**
 * The way that the water goes on one kind of glass: `turn` now, for the still beads, and for each of
 * the two sheets of lanes the turn it has, its travel, its strength and how much of it is there.
 */
const createFlow = () => ({
  turn: TSL.uniform(0),
  lanes: [0, 1].map(() => TSL.uniform(new Vector4(0, 0, 0, 1))) as N[],
})
type Flow = ReturnType<typeof createFlow>
export const createWindowFlows = () => ({ door: createFlow(), roof: createFlow() })

type Turn = { cos: N; sin: N }
const turnBy = (angle: N): Turn => ({ cos: TSL.cos(angle).toVar(), sin: TSL.sin(angle).toVar() })
/** `v` in axes that are turned from those of the glass, or back out of them by -1. */
export const turned = (v: N, { cos: c, sin: s }: Turn, way = 1): N =>
  TSL.vec2(v.x.mul(c).add(v.y.mul(s).mul(way)), v.y.mul(c).sub(v.x.mul(s).mul(way)))

/**
 * The sky at a point of the screen. The viewer lays it behind the finished scene, so a picture of the
 * scene that a drop bends has none: this is what goes where that is empty.
 */
export function skyBehind(screen: N): N {
  const atmosphere = getActiveDaylightAtmosphere() as N
  if (!atmosphere?.reflectionRadiance) return TSL.vec3(0)
  const [across, up] = [0, 1].map((i) => (TSL.cameraProjectionMatrix as N).element(i))
  const at = screen.mul(TSL.vec2(2, -2)).add(TSL.vec2(-1, 1))
  const view = TSL.vec4(at.x.div(across.x), at.y.div(up.y), -1, 0)
  const way = (TSL.cameraWorldMatrix as N).mul(view).xyz.normalize()
  // Its haze along the horizon, and its clouds higher up.
  const high = TSL.smoothstep(0.02, 0.3, way.y)
  const sky = TSL.mix(atmosphere.fogRadiance(way), atmosphere.reflectionRadiance(way), high) as N
  return sky.mul(windowGainNode()).mul(paneTintNode())
}

/**
 * What the shader has on these panes in place of the flow of the windshield. `on` runs back along the
 * car and up the glass. The lanes are turned until down is the way that the water goes.
 */
export function windowWater(on: N, pane: N, { door, roof }: ReturnType<typeof createWindowFlows>) {
  const [is, over] = [pane.greaterThan(0.5).toVar(), pane.greaterThan(2.5).toVar()]
  // Far from each other's, and out of reach of the blade.
  const away = TSL.vec2(pane.mul(5.17), 0).toVar()
  const lanes = door.lanes.map((lane, i) => {
    const own: N = TSL.select(over, roof.lanes[i], lane).toVar()
    const turn = turnBy(own.x)
    const back = (slope: N) => turned(slope, turn, -1)
    return { at: turned(on, turn).add(away), back, travel: own.y, flow: own.z.negate(), wet: own.w }
  })
  // Not turned at all on the windshield.
  const turn = turnBy(TSL.select(is, TSL.select(over, roof.turn, door.turn), 0))
  return { is, beads: on.add(away), turn, lanes }
}

/**
 * Lanes never swing round with the wind: water would slide sideways, and forwards under the brakes.
 * A sheet that is out of line dries up, one at a time, and comes back the way that the water goes now.
 */
export function followWind({ turn: now, lanes }: Flow, turn: number, dt: number) {
  now.value = damp(now.value, turn, 3, dt)
  const sheets = lanes.map(({ value }) => value as Vector4)
  const off = (sheet: Vector4) => Math.abs(turn - sheet.x)
  const next = sheets.find(({ w }) => w < 1) ?? sheets.reduce((a, b) => (off(b) > off(a) ? b : a))
  for (const sheet of sheets) {
    const drying = sheet === next && off(sheet) > 0.1
    sheet.w = clamp(sheet.w + (drying ? -dt / 0.3 : dt / 0.5), 0, 1)
    if (drying && sheet.w === 0) sheet.x = turn
  }
}

/** The panes are laid one after another, and the first is the glass of the driver's door. */
const countDoor = ({ index, attributes }: BufferGeometry) =>
  index!.array.findIndex((corner) => attributes.foot!.getW(corner) > 1)

/**
 * The rain on the windows of the doors and on the roof, in the windshield's material: a draw for the
 * driver's door, which swings on its hinge with its water on, and one for all the others.
 */
export function createWindowRain(
  rig: Pick<WindshieldRainRig, 'material' | 'uniforms' | 'windows' | 'travelled'>,
) {
  const drawn = (name: string) => {
    const pane = new Mesh(new BufferGeometry(), rig.material)
    pane.name = name
    pane.raycast = () => {}
    pane.renderOrder = 10
    pane.visible = false
    return pane
  }
  const [mesh, doorMesh] = [drawn('window-rain'), drawn('door-window-rain')]
  const doorPivot = new Group()
  doorPivot.name = 'door-window-pivot'
  doorPivot.add(doorMesh)
  let laid: { canopy: Canopy; steep: { door: number; roof: number } } | null = null
  let fresh = true
  let opened = 0
  function swing() {
    const hinge = laid?.canopy.hinge
    if (hinge) doorTurn(doorPivot.quaternion, hinge.axis, opened)
    else doorPivot.quaternion.identity()
  }
  function lay(canopy?: Canopy) {
    laid?.canopy.hinge?.clearGlass?.(false)
    for (const { geometry } of [mesh, doorMesh]) geometry.dispose()
    const windows = canopy && layWindows(canopy)
    laid = windows ? { canopy, steep: windows.steep } : null
    mesh.geometry = windows?.geometry ?? new BufferGeometry()
    doorMesh.geometry = new BufferGeometry()
    if (!windows) return
    // Of the very same vertices, which stay in the frame of the car: the pivot is what moves.
    const { index, attributes } = mesh.geometry
    doorMesh.geometry.setIndex(index)
    for (const [name, attribute] of Object.entries(attributes))
      doorMesh.geometry.setAttribute(name, attribute)
    const corners = countDoor(mesh.geometry)
    doorMesh.geometry.setDrawRange(0, corners)
    mesh.geometry.setDrawRange(corners, Number.POSITIVE_INFINITY)
    doorPivot.position.copy(canopy.hinge?.at ?? V())
    doorMesh.position.copy(doorPivot.position).negate()
  }
  const { uCarSpeed, uRainIntensity } = rig.uniforms
  return {
    mesh,
    doorMesh,
    /** In the frame of the car, like `mesh`. */
    doorPivot,
    /** A car whose canopy is not known has no rain on it. */
    fit(canopy?: Canopy) {
      if (canopy === laid?.canopy) return
      lay(canopy)
      swing()
      fresh = true
    },
    /** As far as the door itself: 0 shut to 1 wide open. */
    openDoor(amount: number) {
      if (amount === opened) return
      opened = amount
      swing()
    },
    /**
     * After the windshield's own, which follows the weather and the speed of the car. `shown` is
     * whether what holds the panes is there to be seen.
     */
    update(delta: number, shown = true) {
      mesh.visible = doorMesh.visible = !!laid && uRainIntensity.value > 0.005
      laid?.canopy.hinge?.clearGlass?.(shown && doorMesh.visible)
      fresh ||= !mesh.visible
      if (!laid || !mesh.visible) return
      const dt = clamp(delta || 0, 0, 0.1)
      for (const glass of ['door', 'roof'] as const) {
        const { turn, rate, strength } = windowFlow(laid.steep[glass], uCarSpeed.value)
        const flow = rig.windows[glass]
        // The first drops of a shower have nothing to turn from.
        if (fresh) flow.turn.value = turn
        followWind(flow, turn, dt)
        for (const { value: lane } of flow.lanes) {
          if (fresh) lane.set(turn, lane.y, strength, 1)
          lane.y = rig.travelled(lane.y, -rate * 1.5, dt)
          lane.z = damp(lane.z, strength, 3, dt)
        }
      }
      fresh = false
    },
    dispose() {
      laid?.canopy.hinge?.clearGlass?.(false)
      for (const part of [mesh, doorPivot]) part.removeFromParent()
      for (const { geometry } of [mesh, doorMesh]) geometry.dispose()
    },
  }
}
