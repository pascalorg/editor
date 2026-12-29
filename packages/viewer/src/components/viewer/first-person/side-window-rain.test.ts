import { afterEach, describe, expect, test } from 'bun:test'
import {
  type BufferAttribute,
  Group,
  type Mesh,
  Quaternion,
  Raycaster,
  Vector3,
  Vector4,
} from 'three'
import { Fn, float, uniform, vec3, vec4 } from 'three/tsl'
import { buildFragment } from '../../../lib/daylight/__tests__/node-cpu'
import { shaders } from '../../../lib/daylight/__tests__/rain-shaders'
import { compileWgsl } from '../../../lib/daylight/__tests__/wgsl-cpu'
import { setActiveDaylightAtmosphere } from '../../../lib/daylight/runtime'
import { findCarDoor } from './car-door'
import { ROADSTER } from './car-interior'
import {
  canopyPoint,
  createWindowFlows,
  createWindowRain,
  followWind,
  layWindows,
  windowFlow,
} from './side-window-rain'
import { createWindshieldRainRig, windshieldWater } from './windshield-rain'

type N = any
// The CPU runner calls a function it does not know by this name.
Object.assign(globalThis, { _acos: Math.acos })

const { canopy } = ROADSTER.windshield
const { geometry, steep } = layWindows(canopy)
const read = (name: string, i: number) => {
  const { array, itemSize } = geometry.getAttribute(name) as BufferAttribute
  return Array.from(array.slice(i * itemSize, (i + 1) * itemSize))
}
const vector = (name: string, i: number) => new Vector3().fromArray(read(name, i))
const all = Array.from({ length: geometry.getAttribute('position').count }, (_, i) => i)
const paneOf = (i: number) => read('foot', i)[3]!
const of = (...panes: number[]) => all.filter((i) => panes.includes(paneOf(i)))
const [LEFT, RIGHT, ROOF_LEFT, ROOF_RIGHT] = [1, 2, 3, 4] as const

describe('the panes', () => {
  /** What the glass of the model itself spans, read from its file. The seals and spine are inside. */
  test.each([
    ['left door', [LEFT], [-0.737, 0.772, -0.809], [-0.485, 1.082, 0.373]],
    ['right door', [RIGHT], [0.485, 0.772, -0.809], [0.737, 1.082, 0.373]],
    ['roof', [ROOF_LEFT, ROOF_RIGHT], [-0.423, 1.074, -0.172], [0.423, 1.17, 0.257]],
  ] as const)('of the %s cover its glass, and stay inside of its frame', (_, panes, low, high) => {
    const points = of(...panes).map((i) => vector('position', i).toArray())
    for (const [axis, from] of low.entries()) {
      const values = points.map((point) => point[axis]!)
      // Water lies up to 5 mm over the glass, and ends a finger's breadth from its edge at most.
      for (const [end, edge] of [
        [Math.min(...values), from],
        [Math.max(...values), high[axis]!],
      ] as const) {
        expect(Math.abs(end - edge)).toBeLessThan(0.021)
      }
      expect(Math.min(...values)).toBeGreaterThan(from - 0.0065)
      expect(Math.max(...values)).toBeLessThan(high[axis]! + 0.0065)
    }
  })

  test('are 5 mm over the glass all over, which the model has 4 mm under this surface', () => {
    const point = canopyPoint(canopy)
    for (const i of all.filter((n) => n % 7 === 0)) {
      const [at, normal] = [vector('position', i), vector('normal', i)]
      const under = at.clone().addScaledVector(normal, -0.001)
      under.x = Math.abs(under.x)
      // On the surface: from the station and the turn that it was laid at, found again.
      let best = [0, 0.5, Number.POSITIVE_INFINITY]
      for (let step = 0.2; step > 1e-7; step *= 0.6) {
        for (let a = -2; a <= 2; a++) {
          for (let b = -2; b <= 2; b++) {
            const [station, round] = [best[0]! + a * step, best[1]! + b * step]
            if (round < 0 || round > 1) continue
            const gap = point(station, round).distanceTo(under)
            if (gap < best[2]!) best = [station, round, gap]
          }
        }
      }
      expect(best[2]!).toBeLessThan(1e-4)
    }
  })

  test('are mirrored, but not their water', () => {
    const [left, right] = [of(LEFT), of(RIGHT)]
    expect(left).toHaveLength(right.length)
    for (const [n, i] of left.entries()) {
      const [a, b] = [vector('position', i), vector('position', right[n]!)]
      expect(a.x).toBeCloseTo(-b.x, 6)
      expect(a.setX(0).distanceTo(b.setX(0))).toBeLessThan(1e-6)
    }
    expect(read('uv', left.at(-1)!)).not.toEqual(read('uv', right.at(-1)!))
  })

  test('face out of the car, with a frame that runs back along it and up the glass', () => {
    const corners = Array.from(geometry.index!.array)
    const facing = new Map<number, Vector3>()
    for (let i = 0; i < corners.length; i += 3) {
      const [a, b, c] = corners.slice(i, i + 3).map((k) => vector('position', k)) as [N, N, N]
      facing.set(corners[i]!, b.sub(a).cross(c.sub(a)).normalize())
    }
    for (const i of all) {
      const [normal, back] = [vector('normal', i), vector('tangent', i)]
      const pane = paneOf(i)
      const side = pane === LEFT || pane === ROOF_LEFT ? -1 : 1
      expect(normal.length()).toBeCloseTo(1, 5)
      expect(normal.x * side).toBeGreaterThan(0)
      expect(normal.y).toBeGreaterThan(pane > RIGHT ? 0.8 : 0)
      expect(back.z).toBeGreaterThan(0.85)
      expect(normal.dot(back)).toBeCloseTo(0, 4)
      const up = normal.clone().cross(back).multiplyScalar(read('tangent', i)[3]!)
      // Over the roof that is towards its middle.
      expect(pane > RIGHT ? -up.x * side : up.y).toBeGreaterThan(0.4)
      const front = facing.get(i)
      if (front) expect(front.dot(normal)).toBeGreaterThan(0.97)
    }
    expect(steep.door).toBeGreaterThan(0.6)
    expect(steep.roof).toBeLessThan(0.12)
  })

  test('have metres for coordinates, and the same attributes as the windshield', () => {
    const rig = createWindshieldRainRig()
    for (const [name, { itemSize }] of Object.entries(rig.mesh.geometry.attributes))
      expect(geometry.getAttribute(name).itemSize).toBe(itemSize)
    expect(Object.keys(geometry.attributes).sort()).toEqual(
      Object.keys(rig.mesh.geometry.attributes).sort(),
    )
    const windshield = rig.mesh.geometry.getAttribute('foot')
    for (let i = 0; i < windshield.count; i++) expect(windshield.getW(i)).toBe(0)
    // One row of a pane up from the other: the finer its water, the more of its metres in one of ours.
    for (const [pane, fine] of [
      [LEFT, 1.2],
      [RIGHT, 1.3],
    ] as const) {
      const [a, b] = of(pane).slice(200, 202) as [number, number]
      const metres = vector('position', a).distanceTo(vector('position', b))
      expect(read('uv', b)[1]! - read('uv', a)[1]!).toBeCloseTo(metres * fine, 4)
    }
    rig.dispose()
  })
})

describe('the way of the water', () => {
  /** In the car's frame: the way that water goes on a pane, from how far its lanes are turned. */
  const heading = (pane: number, speed: number) => {
    const { turn } = windowFlow(pane > RIGHT ? steep.roof : steep.door, speed)
    const middle = of(pane)[of(pane).length >> 1]!
    const [normal, back] = [vector('normal', middle), vector('tangent', middle)]
    const up = normal.clone().cross(back).multiplyScalar(read('tangent', middle)[3]!)
    return back.multiplyScalar(Math.sin(turn)).addScaledVector(up, -Math.cos(turn))
  }

  test.each([LEFT, RIGHT])(
    'on door %p it falls down a parked car, slants back in town, and streams back on the road',
    (pane) => {
      // As steeply as the glass leans, and in profile straight down.
      for (const [speed, slant] of [
        [0, 0.1],
        [2.9, 0.3],
      ] as const) {
        expect(heading(pane, speed).y).toBeLessThan(-0.6)
        expect(Math.abs(heading(pane, speed).z)).toBeLessThan(slant)
      }
      const town = heading(pane, 8.3)
      expect(town.z).toBeGreaterThan(0.5)
      expect(town.y).toBeLessThan(-0.25)
      const road = heading(pane, 25)
      expect(road.z).toBeGreaterThan(0.95)
      let last = -1
      for (let speed = 0; speed < 40; speed += 0.5) {
        const { turn } = windowFlow(steep.door, speed)
        expect(turn).toBeGreaterThan(last)
        last = turn
      }
    },
  )

  test('on the roof it stands in beads until the car moves, and then streams back', () => {
    expect(windowFlow(steep.roof, 0)).toMatchObject({ rate: 0, strength: 0 })
    for (const speed of [5, 15, 30]) {
      const { rate, strength } = windowFlow(steep.roof, speed)
      expect(strength).toBeGreaterThan(0.7)
      expect(rate).toBeGreaterThan(0.01)
      expect(heading(ROOF_LEFT, speed).z).toBeGreaterThan(0.95)
      expect(heading(ROOF_RIGHT, speed).z).toBeGreaterThan(0.95)
    }
  })

  test('is weight on steep glass and wind on flat glass, and nothing on neither', () => {
    expect(windowFlow(1, 0).rate).toBeGreaterThan(windowFlow(0.6, 0).rate)
    expect(windowFlow(1, 0).turn).toBeCloseTo(0, 5)
    expect(windowFlow(0, 9).turn).toBeCloseTo(Math.PI / 2, 5)
    expect(windowFlow(0, -9)).toEqual(windowFlow(0, 0))
  })

  test('turns by drying up a sheet at a time: water that is there never swings round', () => {
    const { door } = createWindowFlows()
    const lanes = door.lanes.map(({ value }: N) => value as Vector4)
    for (const turn of [1.2, 0]) {
      let before = lanes.map((lane) => lane.clone())
      for (let i = 0; i < 180; i++) {
        followWind(door, turn, 1 / 60)
        for (const [k, lane] of lanes.entries()) if (lane.x !== before[k]!.x) expect(lane.w).toBe(0)
        expect(Math.max(...lanes.map(({ w }) => w))).toBe(1)
        before = lanes.map((lane) => lane.clone())
      }
      for (const lane of lanes) expect(lane.toArray()).toMatchObject([turn, 0, 0, 1])
    }
  })
})

describe('the shader', () => {
  const rig = createWindshieldRainRig()
  const u = {
    ...rig.uniforms,
    travel: uniform(3.3),
    stroke: uniform(1.35),
    rest: uniform(0),
    lastCycle: uniform(1000),
    windows: createWindowFlows(),
  }
  /** The water of the shipped WGSL on the CPU, compiled once for all that the same uniforms draw. */
  const probe = (pick: (water: N) => N) => {
    const node = (Fn as N)(([at, pane]: N[]) =>
      pick(windshieldWater(at.xy, float(5e-5), u, pane)),
    ).setLayout({
      name: 'probe',
      type: 'vec3',
      inputs: [
        { name: 'at', type: 'vec3' },
        { name: 'pane', type: 'float' },
      ],
    })
    const { fragmentShader, uniforms } = buildFragment(vec4(node(vec3(0), float(0)), 1) as N)
    const [from, to] = ['// codes', '@fragment'].map((mark) => fragmentShader.indexOf(mark))
    const code = fragmentShader
      .slice(from, to)
      .replace(/(vec[234])<([fi])32>/g, '$1$2')
      .split(/^(?=fn )/m)
      .filter((part) => part.startsWith('fn '))
      .join('\n')
    let last = ''
    let run: (at: number[], pane: number) => number[]
    return ({ at, pane }: { at: number[]; pane: number }) => {
      const bound = code.replace(/\b(?:object|render)\.(\w+)/g, (_, name) => {
        const { value } = uniforms.fragment.find((one) => one.name === name)!.node as N
        return value instanceof Vector4 ? `vec4f(${value.toArray()})` : `(${value})`
      })
      if (bound !== last) run = compileWgsl(bound, {}).probe as typeof run
      last = bound
      return run(at, pane)
    }
  }
  const relief = probe(({ height, slope }) => vec3(height, slope.x, slope.y))
  const film = probe(({ cover, mist, blade }) => vec3(cover, mist, blade))
  const flow = (speed: number) => {
    for (const glass of ['door', 'roof'] as const) {
      const { turn, strength } = windowFlow(steep[glass], speed)
      u.windows[glass].turn.value = turn
      for (const lane of u.windows[glass].lanes) (lane.value as Vector4).set(turn, 7.3, strength, 1)
    }
    u.uCarSpeed.value = speed
  }
  const points = Array.from({ length: 1200 }, (_, i) => [
    ((i * 0.754877666) % 1) * 1.5,
    ((i * 0.569840291) % 1) * 0.6 - 0.5,
    0,
  ])
  afterEach(() => {
    for (const node of Object.values(rig.uniforms)) node.value = 0
    u.uTime.value = 40
    u.uRainIntensity.value = 1
    flow(0)
  })
  u.uTime.value = 40
  u.uRainIntensity.value = 1
  flow(0)

  test.each([
    [LEFT, 8.3],
    [ROOF_RIGHT, 15],
  ])('slopes as its height does on pane %p at %p m/s, turned as its lanes are', (pane, speed) => {
    flow(speed)
    const e = 2e-7
    let [wet, close] = [0, 0]
    for (const at of points) {
      const [, sx, sy] = relief({ at, pane }) as [number, number, number]
      if (film({ at, pane })[0]! < 0.999) continue
      wet++
      const rise = (dx: number, dy: number) =>
        relief({ at: [at[0]! + dx, at[1]! + dy, 0], pane })[0]! / (2 * e)
      const [dx, dy] = [rise(e, 0) - rise(-e, 0), rise(0, e) - rise(0, -e)]
      if (Math.hypot(dx - sx, dy - sy) < 0.03) close++
    }
    expect(wet).toBeGreaterThan(100)
    expect(close / wet).toBeGreaterThan(0.9)
  })

  // `way` runs back along the car, then up the glass.
  test.each([
    ['down the left window of a parked car', LEFT, 0, [0, -1]],
    ['down the right window of a parked car', RIGHT, 0, [0, -1]],
    ['back along the left window at 25 m/s', LEFT, 25, [1, 0]],
    ['back along the right window at 25 m/s', RIGHT, 25, [1, 0]],
    ['back over the roof at 15 m/s', ROOF_LEFT, 15, [1, 0]],
  ] as const)('moves the water %s', (_, pane, speed, way) => {
    flow(speed)
    const before = points.map((at) => relief({ at, pane }) as [number, number, number])
    for (const glass of ['door', 'roof'] as const)
      for (const lane of u.windows[glass].lanes) (lane.value as Vector4).y -= 0.001
    // What each running point moves by along the way, for that small step of the travel.
    const moves = points.flatMap((at, i) => {
      const [height, sx, sy] = before[i]!
      const change = relief({ at, pane })[0]! - height
      const slope = sx * way[0] + sy * way[1]
      return Math.abs(slope) > 0.05 && Math.abs(change) > 3e-6 ? [-change / slope] : []
    })
    expect(moves.length).toBeGreaterThan(5)
    expect(moves.sort((a, b) => a - b)[moves.length >> 1]!).toBeGreaterThan(3e-5)
  })

  test('has no blade, no mist and no lean of a bend on the windows', () => {
    const pane = LEFT
    const still = points.map((at) => [relief({ at, pane }), film({ at, pane })])
    u.uWiperActive.value = 1
    u.uLateralG.value = 1
    for (const phase of [0.1, 0.25, 0.5, 0.8]) {
      u.uWiperSweep.value = phase
      for (const [i, at] of points.entries())
        if (i % 4 === 0) expect([relief({ at, pane }), film({ at, pane })]).toEqual(still[i]!)
    }
    for (const [, [, mist, blade]] of still as [N, number[]][])
      expect([mist, blade]).toEqual([0, 0])
  })

  test('stands in beads on a parked roof, and each pane has its own', () => {
    const cover = (pane: number) => points.map((at) => film({ at, pane })[0]!)
    const share = cover(ROOF_LEFT).filter((value) => value > 0.999).length / points.length
    expect(share).toBeGreaterThan(0.08)
    expect(share).toBeLessThan(0.5)
    expect(cover(ROOF_LEFT)).not.toEqual(cover(ROOF_RIGHT))
  })
})

describe('the rain on the windows', () => {
  const rig = createWindshieldRainRig()
  const windows = createWindowRain(rig)
  const run = (seconds: number, weather: 'clear' | 'storm', speedMs = 0) => {
    for (let i = 0; i < seconds * 60; i++) {
      rig.update({ dt: 1 / 60, weather, speedMs })
      windows.update(1 / 60)
    }
  }

  test('is not drawn when dry, nor on a car whose glass is not known', () => {
    run(1, 'clear')
    expect(windows.mesh.visible).toBe(false)
    run(3, 'storm')
    expect(windows.mesh.visible).toBe(false)
    windows.fit(canopy)
    run(0.1, 'storm')
    expect(windows.mesh.visible).toBe(true)
    run(8, 'clear')
    expect(rig.uniforms.uRainIntensity.value).toBeLessThanOrEqual(0.005)
    expect(windows.mesh.visible).toBe(false)
    windows.fit()
    run(3, 'storm')
    expect(windows.mesh.visible).toBe(false)
    windows.fit(canopy)
  })

  test('starts the way the car already goes, and survives a frame of any length', () => {
    run(8, 'clear', 20)
    run(0.2, 'storm', 20)
    const { turn } = windowFlow(steep.door, 20)
    for (const { value } of rig.windows.door.lanes) expect(value.x).toBeCloseTo(turn, 2)
    for (const dt of [0, Number.NaN, 60, -1]) windows.update(dt)
    for (const { lanes } of Object.values(rig.windows))
      for (const { value } of lanes) for (const part of value.toArray()) expect(part).toBeFinite()
  })

  test('is one more draw of the very same program as the windshield', () => {
    expect(windows.mesh.material).toBe(rig.material)
    const [glass, side] = [rig.mesh, windows.mesh].map((mesh) => shaders(mesh as never, 48, false))
    expect(side!.fragmentShader).toBe(glass!.fragmentShader)
    expect(side!.vertexShader).toBe(glass!.vertexShader)
  })

  test('shows the sky in its drops, which the picture of the scene has not', () => {
    // Three compiles the haze of the horizon and the clouds overhead into the drops, or neither.
    const compiled = () => {
      const own = createWindshieldRainRig()
      const { fragmentShader } = shaders(own.mesh as never, 48, false)
      own.dispose()
      return [0.12345, 0.54321].map((mark) => fragmentShader.includes(String(mark)))
    }
    expect(compiled()).toEqual([false, false])
    const sky = { skyRadiance: () => vec3(9), fogRadiance: () => vec3(0.12345, 0, 0) }
    setActiveDaylightAtmosphere({ ...sky, reflectionRadiance: () => vec3(0.54321, 0, 0) } as N)
    try {
      expect(compiled()).toEqual([true, true])
    } finally {
      setActiveDaylightAtmosphere(null)
    }
  })

  test('is in the way of no ray, and frees its geometry and not the material it borrows', () => {
    const own = createWindowRain(rig)
    own.fit(canopy)
    const ray = new Raycaster(new Vector3(-3, 0.95, 0), new Vector3(1, 0, 0))
    expect(ray.intersectObject(own.mesh)).toEqual([])
    const freed: string[] = []
    const first = own.mesh.geometry
    first.addEventListener('dispose', () => freed.push('first'))
    own.fit(canopy)
    expect(own.mesh.geometry).toBe(first)
    own.fit({ ...canopy })
    expect(freed).toEqual(['first'])
    own.mesh.geometry.addEventListener('dispose', () => freed.push('geometry'))
    rig.material.addEventListener('dispose', () => freed.push('material'))
    own.dispose()
    expect(freed).toEqual(['first', 'geometry'])
  })
})

describe('the pane of the driver’s door', () => {
  const [at, axis] = [new Vector3(-0.948, 0.6, -0.804), new Vector3(0.17365, 0.98481, 0)]
  const rain = createWindowRain(createWindshieldRainRig())
  const hinged = { ...canopy, hinge: { at, axis: axis.clone().normalize() } }
  const cornersOf = ({ geometry: { index, drawRange } }: Mesh) =>
    Array.from(index!.array.slice(drawRange.start, drawRange.start + drawRange.count))
  /** Where the vertices of the door are now, in the frame of the car. */
  const water = () => {
    rain.doorPivot.updateMatrixWorld(true)
    const { position } = rain.doorMesh.geometry.attributes as Record<string, BufferAttribute>
    return [...new Set(cornersOf(rain.doorMesh))].map((i) =>
      rain.doorMesh.localToWorld(new Vector3().fromBufferAttribute(position!, i)),
    )
  }
  const closed = of(LEFT).map((i) => vector('position', i))
  const furthest = (from: Vector3[], to: Vector3[]) => {
    expect(from).toHaveLength(to.length)
    return Math.max(...from.map((point, i) => point.distanceTo(to[i]!)))
  }
  const inOrder = (points: Vector3[]) => points.sort((a, b) => a.z - b.z || a.y - b.y)

  test('is a mesh of its own, of the same material, and the other draw has the rest', () => {
    rain.fit(hinged)
    const panes = (mesh: Mesh) => [
      ...new Set(cornersOf(mesh).map((i) => mesh.geometry.attributes.foot!.getW(i))),
    ]
    expect(panes(rain.doorMesh)).toEqual([LEFT])
    expect(panes(rain.mesh)).toEqual([RIGHT, ROOF_LEFT, ROOF_RIGHT])
    expect(rain.doorMesh.material).toBe(rain.mesh.material)
    expect(cornersOf(rain.doorMesh).length + cornersOf(rain.mesh).length).toBe(
      geometry.index!.count,
    )
  })

  test('lies where it always did on a door that is shut', () => {
    rain.openDoor(0)
    expect(furthest(inOrder(water()), inOrder([...closed]))).toBeLessThan(1e-5)
  })

  test.each([0.5, 1])('turns on the hinge as far as the door does, %p open', (open) => {
    rain.openDoor(0)
    const shut = water()
    rain.openDoor(open)
    const turned = shut.map((point) =>
      point
        .clone()
        .sub(at)
        .applyAxisAngle(axis.clone().normalize(), -1.0123 * open)
        .add(at),
    )
    expect(furthest(water(), turned)).toBeLessThan(1e-5)
    // Out to the driver's left, and up.
    const rear = shut.reduce((best, { z }, i) => (z > shut[best]!.z ? i : best), 0)
    expect(water()[rear]!.x).toBeLessThan(shut[rear]!.x - 0.5 * open)
    expect(water()[rear]!.y).toBeGreaterThan(shut[rear]!.y)
    rain.openDoor(0)
    expect(furthest(water(), shut)).toBeLessThan(1e-9)
  })

  test.each([0, 0.0042])('stays on the glass of the model, whose root is %p m off', (off) => {
    const [frame, model, scene, door] = [new Group(), new Group(), new Group(), new Group()]
    frame.position.set(12, 3, -7)
    frame.rotation.set(0.05, 1.1, 0.02, 'YXZ')
    model.position.copy(frame.position)
    model.quaternion.copy(frame.quaternion).multiply(new Quaternion(0, 1, 0, 0))
    scene.position.z = off
    door.position.set(0.948, 0.6, 0.804)
    door.userData.pascal = { part: 'door_left' }
    model.add(scene.add(door))
    for (const root of [frame, model]) root.updateMatrixWorld(true)
    const found = findCarDoor(model, frame)!
    expect(found.hinge.at.distanceTo(new Vector3(-0.948, 0.6, -0.804 - off))).toBeLessThan(1e-6)
    expect(found.hinge.axis.angleTo(axis)).toBeLessThan(1e-6)
    rain.openDoor(0)
    rain.fit({ ...canopy, hinge: found.hinge })
    frame.add(rain.doorPivot)
    const inDoor = () => water().map((point) => door.worldToLocal(point))
    const shut = inDoor()
    for (const open of [0.1, 0.5, 1]) {
      found.set(open)
      rain.openDoor(open)
      expect(furthest(inDoor(), shut)).toBeLessThan(1e-6)
    }
    rain.doorPivot.removeFromParent()
  })

  test('stays on a door that is welded shut, and hangs a pane that comes late on an open one', () => {
    rain.openDoor(1)
    rain.fit(canopy)
    expect(furthest(inOrder(water()), inOrder([...closed]))).toBeLessThan(1e-5)
    rain.fit(hinged)
    expect(rain.doorPivot.quaternion.angleTo(new Quaternion())).toBeCloseTo(1.0123, 6)
  })
})
