import { describe, expect, test } from 'bun:test'
import { Color, PerspectiveCamera, Scene, Vector3 } from 'three'
import { mrt, output, vec4, velocity } from 'three/tsl'
import { type Node, PassNode } from 'three/webgpu'
import { bathroom, COUNTER, eye, VESSEL } from './__tests__/bathroom'
import {
  between,
  counterShare,
  FRONT,
  type Hit,
  LIGHT,
  lit,
  microContact,
  normals,
  photograph,
  porcelain,
  type Surface,
  sunlit,
} from './__tests__/contact-photo'
import { buildFragment } from './__tests__/node-cpu'
import { matrix, plane, screen } from './__tests__/screen-scene'
import { contactLightWgsl, MICRO_RADIUS, UNDER_RADIUS } from './ultra-micro-contact'
import { createSdfTrace } from './ultra-sdf-trace'

const photographs = { day: photograph('day'), night: photograph('night') }
const both = Object.entries(photographs) as ['day' | 'night', (typeof photographs)['day']][]

/** All that stands on `name` is black: what is left of the light is then the shape of the crease. */
const alone = (name: string): Surface => ({
  beauty: (hit) => (hit.name === name ? [0.3, 0.3, 0.3] : [0, 0, 0]),
})

describe('the last centimetres before a contact with something black', () => {
  test.each(both)('of a soap bottle 7 cm wide on white marble, by %s', (_, { walk }) => {
    const beside = walk('counter', COUNTER, [0.18, 2.3], [0.0353, 0.0353], alone('counter'))
    expect(beside(0.3)).toBeLessThan(0.7)
    expect(beside(1)).toBeLessThan(0.8)
    expect(beside(2)).toBeWithin(0.8, 0.92)
    expect(beside(4)).toBeGreaterThan(0.94)
    for (const cm of [6, 8, 12]) expect(beside(cm)).toBeGreaterThan(0.995)
  })

  test.each(both)('of a basin that leans out over its foot, by %s', (_, { walk }) => {
    const foot = [0.186 * 0.67, 0.262 * 0.67]
    const beside = walk('counter', COUNTER, [0.26, 1.873], foot, alone('counter'))
    expect(beside(1)).toBeLessThan(0.75)
    expect(beside(2)).toBeLessThan(0.82)
    expect(beside(5)).toBeGreaterThan(0.8)
    for (const cm of [9, 12]) expect(beside(cm)).toBeGreaterThan(0.99)
  })

  test('of a bath on a concrete floor, seen from three metres', () => {
    const foot = [0.845 * 0.805, 0.42 * 0.805]
    const beside = photographs.day.walk('floor', 0, [1.58, 0.53], foot, alone('floor'))
    expect(beside(0.5)).toBeLessThan(0.7)
    expect(beside(1)).toBeLessThan(0.75)
    expect(beside(2)).toBeWithin(0.7, 0.85)
    for (const cm of [6, 8, 12, 20]) expect(beside(cm)).toBeGreaterThan(0.995)
  })

  // Beside a prop half of what stands there is hidden behind it: the crease is lighter than in front.
  test.each(both)(
    'all along its foot, with no pixel as light as the open counter, by %s',
    (_, photo) => {
      const feet = [
        { at: [0.18, 2.3], axes: [0.0353, 0.0353] },
        { at: [0.26, 1.873], axes: [0.186 * 0.67, 0.262 * 0.67] },
      ]
      for (const { at, axes } of feet) {
        const line: number[] = []
        for (let i = 0; i < 120; i++) {
          const angle = (i / 60) * Math.PI
          const p = [
            at[0]! + (axes[0]! + 0.005) * Math.cos(angle),
            COUNTER,
            at[1]! + (axes[1]! + 0.005) * Math.sin(angle),
          ]
          const [x, y] = photo.view.pixel(p)
          const hit = photo.view.at(x, y)!
          // Not what is behind the prop, nor under the lip of the basin.
          const seen = Math.hypot(...hit.p.map((v, k) => v - p[k]!)) < 0.01
          if (hit.name === 'counter' && seen) line.push(photo.factor(x, y, alone('counter'))[0]!)
        }
        expect(line.length).toBeGreaterThan(15)
        expect(Math.max(...line)).toBeLessThan(0.95)
        expect(line.sort((a, b) => a - b)[line.length >> 1]!).toBeLessThan(0.82)
      }
    },
  )
})

test('the corner of a counter and a wall is no darker than the foot of a prop', () => {
  for (const { on } of Object.values(photographs))
    for (const cm of [0.6, 1, 2]) {
      expect(on('counter', [cm / 100, COUNTER, 2.45])).toBeGreaterThan(0.62)
      expect(on('left', [0, COUNTER + cm / 100, 2.45])).toBeGreaterThan(0.62)
    }
})

describe('what is only behind on screen', () => {
  test.each(['day', 'night'] as const)(
    'gets no halo from the bottle in front of it, nor the bottle a rim, by %s',
    (pose) => {
      // Without the wall, whose own corner with the counter shows beside the bottle.
      const alone = bathroom.filter(({ name }) => ['bottle', 'counter', 'floor'].includes(name))
      const { view, factor } = photograph(pose, alone)
      const [cx, cy] = view.pixel([0.18, COUNTER + 0.07, 2.3])
      let behind = 0
      for (let y = cy - 6; y <= cy + 6; y += 3)
        for (let x = cx - 40; x <= cx + 40; x++) {
          if (!view.at(x, y)) continue
          if (view.at(x, y)!.name !== 'bottle') behind++
          expect(factor(x, y)[0]!).toBeGreaterThan(0.985)
        }
      expect(behind).toBeGreaterThan(100)
    },
  )

  test('stays as it is however thin the gap in the image: a leg 6 cm in front of a wall', () => {
    const { view, factor } = photograph('day', [
      plane('leg', [0, 0, 1], 1.5, ([x]) => x! > 1.55 && x! < 1.58),
      plane('wall', [0, 0, 1], 1.44),
    ])
    const [x, y] = view.pixel([1.565, 1.5, 1.5])
    const names = new Set<string>()
    for (let i = x - 30; i <= x + 30; i++) {
      names.add(view.at(i, y)!.name)
      expect(factor(i, y)[0]!).toBeGreaterThan(0.999)
    }
    expect([...names].sort()).toEqual(['leg', 'wall'])
  })
})

describe('only the light a surface scatters is taken', () => {
  const { view, factor } = photographs.day
  const [x, y] = view.pixel([0.23, COUNTER, 2.325])
  const crease = 1 - factor(x, y, alone('counter'))[0]!
  const beside = (look: Surface) => factor(x, y, { ...alone('counter'), ...look })

  test('per channel, and in the measure of its share of the image', () => {
    expect(crease).toBeGreaterThan(0.15)
    // The sun has a contact shadow of its own: two thirds of this red are its light.
    const [r, g, b] = beside({ keyRG: [2 / 3, 0, 0, 0] })
    expect(1 - r!).toBeCloseTo(crease / 3, 6)
    for (const other of [g!, b!]) expect(1 - other).toBeCloseTo(crease, 6)
    expect(1 - beside({ keyRG: [2 / 3, 0, 0, 0], sun: 0 })[0]!).toBeCloseTo(crease, 6)
    // Half of this one is a reflection.
    const half = beside({ reflection: [0.15, 0.15, 0.15, 0.4] })[0]!
    expect(1 - half).toBeCloseTo(crease / 2, 6)
  })

  test.each([
    ['a lit shade', { beauty: [2.5, 2.4, 2, 1] }],
    ['glass', { reflection: [0, 0, 0, -1] }],
    ['what the pass did not draw', { beauty: [0.3, 0.3, 0.3, 0] }],
  ] as [string, Surface][])('and none from %s', (_, look) => {
    expect(factor(x, y, look)).toEqual([1, 1, 1])
  })
})

test('a crease fades out with distance before it is a few pixels wide', () => {
  const camera = eye('day')
  const view = screen(bathroom, camera, [160, 90])
  const flat = (texel: number[]) => view.image(() => texel)
  const [x, y] = view.pixel([0.23, COUNTER, 2.325])
  // The reach of the crease is under 3 pixels of this small image.
  const reach = (MICRO_RADIUS * 45) / Math.tan((camera.fov * Math.PI) / 360) / 2.4
  expect(reach).toBeLessThan(3)
  const zero = flat([0, 0, 0, 0])
  const lens = [
    matrix(camera.projectionMatrix),
    matrix(camera.projectionMatrixInverse),
    normals(view, camera),
    matrix(camera.matrixWorld),
    [0, 0, 0],
    1,
  ]
  const uv = [(x + 0.5) / 160, (y + 0.5) / 90]
  const white = flat([0.3, 0.3, 0.3, 1])
  expect(microContact!(uv, view.depth, white, zero, zero, zero, 1, ...lens)).toEqual([1, 1, 1])
})

/** The pixels of the outside of the basin, down a column of the image. */
function* underside(photo: ReturnType<typeof photograph>, columns: number[], steep = -0.1) {
  for (const x of columns)
    for (let y = 520; y < 670; y++) {
      const hit = photo.view.at(x, y)
      if (hit?.name === 'basin' && hit.n[1]! < steep) yield { x, y, hit }
    }
}
/** Darkest it was there and darkest it may be, and the most a white one takes from the counter. */
const RING = { night: 0.13, day: 0.3 }
const SHADE = { night: 0.36, day: 0.47 }
const WHITE = 0.85
const COLUMNS = { night: [860, 900, 960], day: [340, 380, 420] }

describe('the underside of what stands on a bright counter', () => {
  test.each(both)('is no black ring under a white basin on white marble, by %s', (pose, photo) => {
    const on = lit(pose)
    const off = lit(pose, { counter: [0, 0, 0] })
    const darkest = { before: 1, after: 1 }
    for (const { x, y, hit } of underside(photo, COLUMNS[pose])) {
      const own = porcelain(pose, hit.n)
      const bare = own * photo.factor(x, y, { beauty: off, sun: 0 })[1]!
      const now = own * photo.factor(x, y, { beauty: on, sun: 0 })[1]!
      darkest.before = Math.min(darkest.before, bare)
      darkest.after = Math.min(darkest.after, now)
      expect(now).toBeGreaterThanOrEqual(bare)
      expect(now).toBeLessThanOrEqual(Math.max(own, WHITE))
    }
    // In shares of the light of the counter: a shade of it, where a ring was.
    expect(darkest.before).toBeLessThan(RING[pose])
    expect(darkest.after).toBeGreaterThan(SHADE[pose])
  })

  test.each(both)('is as light along the whole foot of the basin, by %s', (pose, photo) => {
    let feet = 0
    for (let x = 200; x < 1100; x += 7) {
      const column = [...underside(photo, [x])]
      if (column.length < 12) continue
      feet++
      // The last row is less than a pixel high: depth has no slope for it.
      const { y, hit } = column.at(-1)!
      const light = porcelain(pose, hit.n)
      const now = light * photo.factor(x, y, { beauty: lit(pose), sun: 0 })[1]!
      expect(now).toBeGreaterThan(SHADE[pose])
      expect(now).toBeLessThanOrEqual(Math.max(light, WHITE))
    }
    expect(feet).toBeGreaterThan(12)
  })

  // The room keeps the rest of the view, without what the wider AO took for the same counter.
  test.each(both)('has the light its view of the counter gives by rays, by %s', (pose, photo) => {
    let checked = 0
    for (const { x, y, hit } of underside(photo, COLUMNS[pose], -0.16)) {
      if (y % 6) continue
      const own = porcelain(pose, hit.n)
      const aim = Math.min(0.725, own * Math.min(5, 2 / (1 + hit.n[1]!)))
      const solved = (view: number) => (own * (1 - view)) / (1 - 0.43 * view) + aim * view
      const now = own * photo.factor(x, y, { beauty: lit(pose), sun: 0 })[1]!
      const [least, most] = [0.65 * counterShare(hit, UNDER_RADIUS), counterShare(hit, 9) + 0.06]
      expect(now).toBeLessThan(Math.max(own, solved(most)) + 0.01)
      if (hit.p[1]! - COUNTER > 0.07) continue
      expect(now).toBeGreaterThan(solved(least) - 0.01)
      checked++
    }
    expect(checked).toBeGreaterThan(8)
  })

  test.each(both)('is even: no tap of the pattern draws a band on it, by %s', (pose, photo) => {
    const beauty = lit(pose)
    let last: { x: number; y: number; slope: number; light: number; step?: number } | undefined
    for (const { x, y, hit } of underside(photo, COLUMNS[pose])) {
      const light = photo.factor(x, y, { beauty, sun: 0 })[1]!
      const slope = hit.n[1]!
      // The basin of this scene is made of cones: its own light steps from one to the next.
      const same = last?.x === x && last.y === y - 1 && Math.abs(last.slope - slope) < 0.01
      const step = same ? light / last!.light : undefined
      if (step && hit.p[1]! - COUNTER > 0.02) {
        expect(step).toBeWithin(0.955, 1.03)
        // It gets lighter towards the counter, as fast on one pixel as on the next.
        if (last!.step) expect(step - last!.step).toBeWithin(-0.02, 0.02)
      }
      last = { x, y, slope, light, step }
    }
  })

  test.each(both)('stays dark if its finish is dark, by %s', (pose, photo) => {
    const beauty = (hit: Hit) => lit(pose)(hit).map((c) => (hit.name === 'basin' ? c * 0.05 : c))
    for (const { x, y } of underside(photo, COLUMNS[pose]))
      for (const c of photo.factor(x, y, { beauty, sun: 0 })) expect(c).toBeLessThanOrEqual(1)
  })

  test('gets nothing from a bright floor a metre below', () => {
    const photo = photograph(
      'night',
      bathroom.filter(({ name }) => name !== 'counter'),
    )
    const beauty = lit('night', { floor: 1 })
    let seen = 0
    for (const { x, y } of underside(photo, [820, 860, 900, 940, 980])) {
      seen++
      expect(Math.max(...photo.factor(x, y, { beauty, sun: 0 }))).toBeLessThanOrEqual(1)
    }
    expect(seen).toBeGreaterThan(100)
  })

  test('takes the same light whatever the trace adds to the pixel or takes off it', () => {
    const photo = photographs.night
    const beauty = lit('night')
    let checked = 0
    for (const { x, y, hit } of underside(photo, [900], -0.4)) {
      const own = beauty(hit)[1]!
      const light = (delta: number) =>
        (own + delta) * photo.factor(x, y, { beauty, sun: 0, delta: [delta, delta, delta] })[1]!
      // The reflection of the lit marble in the glaze, or the shade of the distance field: of these
      // only the crease takes its share.
      const kept = (light(0.3) - light(0)) / 0.3
      expect(kept).toBeWithin(0.6, 1 + 1e-9)
      for (const delta of [0.05, -0.4 * own])
        expect(light(delta) - light(0)).toBeCloseTo(kept * delta, 9)
      // A trace that takes nearly all of it leaves no pixel to divide by.
      expect(light(-0.999 * own)).toBeWithin(0, light(0))
      checked++
    }
    expect(checked).toBeGreaterThan(8)
  })

  test('is finite and bounded whatever lies there: black, a lit shade, or a broken pixel', () => {
    const photo = photographs.night
    for (const [counter, basin] of [
      [[0, 0, 0], undefined],
      [
        [0, 0, 0],
        [0, 0, 0],
      ],
      [
        [0.46, 0.41, 0.33],
        [0, 0, 0],
      ],
      [
        [1e-7, 1e-7, 1e-7],
        [1e-8, 1e-8, 1e-8],
      ],
      [[40, 30, 9], undefined],
      [[Infinity, Infinity, Infinity], undefined],
    ] as [number[], number[] | undefined][]) {
      const beauty = lit('night', { counter, ...(basin && { basin }) })
      for (const { x, y, hit } of underside(photo, [900])) {
        const factor = photo.factor(x, y, { beauty, sun: 0 })
        for (const [k, own] of beauty(hit).entries()) {
          expect(Number.isFinite(factor[k])).toBe(true)
          expect(factor[k]! * own).toBeLessThanOrEqual(Math.max(own, WHITE * 0.9))
          expect(factor[k]!).toBeWithin(0.6, 5.001)
        }
      }
    }
  })
})

describe('what stands there sends its own light', () => {
  const vessel = bathroom.map((shape) => (shape.name === 'basin' ? VESSEL : shape))
  test.each(['day', 'night'] as const)(
    'so the foot of the white basin is as light as its front, by %s',
    (pose) => {
      const { view, factor } = photograph(pose, vessel)
      const { column, light } = FRONT[pose]
      const share = (hit: Hit) => between(light, (hit.p[1]! - COUNTER) * 100)
      const beauty = (counter: number) => (hit: Hit) =>
        hit.name === 'basin' && hit.n[1]! < 0
          ? LIGHT[pose].map((c) => c * share(hit))
          : lit(pose, { counter })(hit)
      const seen = { front: [] as number[], foot: [] as number[], ring: [] as number[] }
      for (let y = 560; y < 660; y++) {
        const hit = view.at(column, y)
        if (hit?.name !== 'basin' || hit.n[1]! > -0.2) continue
        const shown = (counter: number) =>
          share(hit) * factor(column, y, { beauty: beauty(counter), sun: 0 })[1]!
        const cm = (hit.p[1]! - COUNTER) * 100
        if (cm > 5.5 && cm < 8.5) seen.front.push(shown(1))
        if (cm < 5.5) seen.foot.push(shown(1))
        if (cm < 1.5) seen.ring.push(shown(0))
      }
      const front = seen.front.reduce((a, b) => a + b, 0) / seen.front.length
      expect(seen.foot.length).toBeGreaterThan(8)
      // On screen no darker than 150 where its front is at 159. Over a black counter there is a ring.
      expect(Math.min(...seen.foot) / front).toBeGreaterThan(0.88)
      expect(Math.max(...seen.foot) / front).toBeLessThan(1.12)
      expect(Math.max(...seen.foot)).toBeLessThan(1)
      expect(Math.min(...seen.ring) / front).toBeLessThan(0.65)
    },
  )

  test.each(both)('so white marble has a soft shade by a white basin, by %s', (pose, { walk }) => {
    const foot = [0.186 * 0.67, 0.262 * 0.67]
    const beside = (look: Surface) => walk('counter', COUNTER, [0.26, 1.873], foot, look)
    const [soft, full] = [beside({ beauty: lit(pose), sun: 0 }), beside(alone('counter'))]
    for (const cm of [0.5, 1, 2, 3]) {
      expect((1 - soft(cm)) / (1 - full(cm))).toBeWithin(0.3, 0.85)
      expect(soft(cm)).toBeLessThan(0.95)
    }
  })

  test('in its own colour, and never more than the surface had', () => {
    const { view, factor } = photographs.night
    const [x, y] = view.pixel([0.26 + 0.186 * 0.67 + 0.01, COUNTER, 1.873])
    expect(view.at(x, y)?.name).toBe('counter')
    const beside = (basin: number[]) =>
      factor(x, y, { beauty: lit('night', { basin }), sun: 0 }) as [number, number, number]
    const [r, g, b] = beside([0.4, 0.1, 0.02])
    expect(r).toBeGreaterThan(g + 0.03)
    expect(g).toBeGreaterThan(b + 0.02)
    for (const basin of [
      [0.9, 0.9, 0.9],
      [40, 30, 9],
      [Infinity, Infinity, Infinity],
    ])
      for (const c of beside(basin)) expect(c).toBeWithin(0.6, 1)
  })

  test.each(both)('but none from a dark bottle, by %s', (pose, { walk }) => {
    const beside = (look: Surface) => walk('counter', COUNTER, [0.18, 2.3], [0.0353, 0.0353], look)
    const [now, full] = [beside({ beauty: lit(pose), sun: 0 }), beside(alone('counter'))]
    for (const cm of [0.3, 1, 2]) expect(now(cm) - full(cm)).toBeWithin(-1e-9, 0.02)
  })

  // By day the front of the bath is in the shade and shows no lighter than the concrete it stands on.
  test.each([
    ['in full light', {}],
    ['in the shade', { bath: 0.29, floor: 0.29 }],
  ])('nor onto a dark floor from a white bath %s', (_, change) => {
    const foot = [0.845 * 0.805, 0.42 * 0.805]
    const beside = (look: Surface) => photographs.day.walk('floor', 0, [1.58, 0.53], foot, look)
    const [now, full] = [beside({ beauty: lit('day', change), sun: 0 }), beside(alone('floor'))]
    for (const cm of [0.5, 1, 2]) expect(now(cm)).toBeCloseTo(full(cm), 6)
  })

  test.each([
    ['glass', -1],
    ['a surface without light of its own to share', 256],
  ])('nor from %s', (_, roughness) => {
    const { view, factor } = photographs.night
    const [x, y] = view.pixel([0.26 + 0.186 * 0.67 + 0.01, COUNTER, 1.873])
    const reflection = ({ name }: Hit) => [0, 0, 0, name === 'basin' ? roughness : 0.4]
    const full = factor(x, y, { ...alone('counter'), sun: 0 })[0]!
    for (const c of factor(x, y, { beauty: lit('night'), reflection, sun: 0 }))
      expect(c).toBeCloseTo(full, 9)
  })

  // The sun on it is not its finish: marble in the sun is as white as marble in the shade.
  test.each(both)('is as white in the sun as in the shade, by %s', (pose, photo) => {
    const room = lit(pose)
    const seen = { tumbler: 0, counter: 0 }
    for (let y = 440; y < 760; y += 5)
      for (let x = 200; x < 1200; x += 6) {
        const hit = photo.view.at(x, y)
        // What stands upright on the counter, and the counter beside a basin.
        const upright = hit?.name === 'tumbler' && Math.abs(hit.n[1]!) < 0.03
        if (!hit || !(upright || (hit.name === 'counter' && hit.n[1]! > 0.9))) continue
        const other = upright ? 'counter' : 'basin'
        const shade = photo.factor(x, y, { beauty: room })[1]!
        if (shade <= photo.factor(x, y, alone(hit.name))[1]! + 0.02) continue
        seen[hit.name as 'tumbler' | 'counter']++
        const sun = photo.factor(
          x,
          y,
          sunlit(room, ({ name }) => name === other, 4),
        )[1]!
        expect(sun).toBeCloseTo(shade, 9)
      }
    expect(Math.min(seen.tumbler, seen.counter)).toBeGreaterThan(3)
  })
})

describe('only undersides get light', () => {
  test.each(both)('and a dark bottle keeps its crisp crease on marble, by %s', (pose, photo) => {
    const beauty = lit(pose)
    const beside = photo.walk('counter', COUNTER, [0.18, 2.3], [0.0353, 0.0353], { beauty, sun: 0 })
    expect(beside(0.3)).toBeLessThan(0.7)
    expect(beside(1)).toBeLessThan(0.8)
    const [left, foot] = photo.view.pixel([0.18, COUNTER, 2.3])
    let bottle = 0
    for (let y = foot - 60; y < foot + 16; y++)
      for (let x = left - 20; x <= left + 20; x += 2) {
        const hit = photo.view.at(x, y)
        if (hit?.name !== 'bottle') continue
        bottle++
        expect(Math.max(...photo.factor(x, y, { beauty, sun: 0 }))).toBeLessThanOrEqual(1)
      }
    expect(bottle).toBeGreaterThan(300)
  })

  test('and a white bath stays on its dark floor, with its bowl as light as it was', () => {
    const photo = photographs.day
    const look = { beauty: lit('day'), sun: 0 }
    const beside = photo.walk('floor', 0, [1.58, 0.53], [0.845 * 0.805, 0.42 * 0.805], look)
    expect(beside(0.5)).toBeLessThan(0.7)
    expect(beside(1)).toBeLessThan(0.75)
    const seen = { outside: 0, bowl: 0 }
    for (let y = 600; y < 900; y += 9)
      for (let x = 740; x < 1190; x += 9) {
        const hit = photo.view.at(x, y)
        if (hit?.name !== 'bath') continue
        const factor = photo.factor(x, y, look)
        expect(Math.max(...factor)).toBeLessThanOrEqual(1)
        if (hit.n[1]! < 0) seen.outside++
        else if (hit.p[1]! < 0.5) {
          seen.bowl++
          expect(Math.min(...factor)).toBeGreaterThan(0.97)
        }
      }
    expect(Math.min(seen.outside, seen.bowl)).toBeGreaterThan(100)
  })

  test('nor does a patch of sun beside its foot change that', () => {
    const photo = photographs.day
    // As on the photograph, where the foot of the bath is in the shade.
    const room = lit('day', { bath: 0.36 })
    const patch = ({ p, name }: Hit) =>
      name === 'floor' && Math.hypot(p[0]! - 2.36, p[2]! - 0.47) < 0.04
    const sunny = sunlit(room, patch, 14)
    const seen = { lifted: 0, floor: 0, bowl: 0 }
    for (let y = 640; y < 900; y += y < 860 ? 9 : 2)
      for (let x = 1080; x < 1190; x += 3) {
        const hit = photo.view.at(x, y)
        if (!hit || !['bath', 'floor'].includes(hit.name)) continue
        const now = photo.factor(x, y, sunny)
        const dull = photo.factor(x, y, { beauty: room })
        if (hit.name === 'bath' && hit.n[1]! < 0) {
          if (now[1]! > dull[1]!) seen.lifted++
          // The few taps that find the patch draw no spark.
          expect(now[1]! / dull[1]!).toBeLessThan(1.2)
        } else {
          seen[hit.name === 'floor' ? 'floor' : 'bowl']++
          // The light of the sun on the patch is not the crease's to take.
          const share = patch(hit) ? 15 : 1
          for (const [k, c] of now.entries()) expect((1 - c) * share).toBeCloseTo(1 - dull[k]!, 9)
        }
      }
    expect(Math.min(seen.lifted, seen.floor, seen.bowl)).toBeGreaterThan(5)
  })

  test.each(both)('so no outline of the image draws a halo, by %s', (pose, photo) => {
    const beauty = lit(pose)
    const [x0, x1, y0, y1] = pose === 'night' ? [770, 1125, 480, 625] : [280, 515, 570, 670]
    const names = new Set<string>()
    let outline = 0
    for (let y = y0!; y < y1!; y += 2)
      for (let x = x0!; x < x1!; x++) {
        const hit = photo.view.at(x, y)
        // Each side of an outline, two pixels deep.
        const near = [-2, -1, 1, 2].flatMap((d) => [
          photo.view.at(x + d, y),
          photo.view.at(x, y + d),
        ])
        if (!hit || near.every((other) => other?.name === hit.name)) continue
        // The side of the tumbler leans out by one degree: it is upright, and has no underside.
        if (hit.n[1]! < -0.03) continue
        outline++
        names.add(hit.name)
        const factor = photo.factor(x, y, { beauty, sun: 0 })
        expect(Math.max(...factor)).toBeLessThanOrEqual(1)
        // What the image shows beside it can only soften its crease.
        if (hit.name === 'counter') {
          const crease = photo.factor(x, y, { ...alone('counter'), sun: 0 })[0]!
          for (const c of factor) expect(c).toBeGreaterThanOrEqual(crease - 1e-9)
        }
      }
    expect(outline).toBeGreaterThan(300)
    expect([...names]).toEqual(expect.arrayContaining(['basin', 'counter', 'left', 'tumbler']))
  })

  test('nor does the relief of the tiles behind the counter', () => {
    const lean = ({ n, name }: Hit) =>
      name === 'left' ? [Math.sqrt(1 - 0.24 ** 2), -0.24, 0] : [...n]
    const { view, factor } = photograph('night', bathroom, lean)
    const beauty = lit('night', { left: 0.6 })
    for (const cm of [0.6, 2, 5, 12]) {
      const [x, y] = view.pixel([0, COUNTER + cm / 100, 2.45])
      expect(view.at(x, y)?.name).toBe('left')
      expect(Math.max(...factor(x, y, { beauty, sun: 0 }))).toBeLessThanOrEqual(1)
    }
  })
})

test.each([false, true])(
  'the contact reads what the pass holds, without a sampler (reversed depth: %s)',
  (reversedDepth) => {
    const pass = new PassNode('color', new Scene(), new PerspectiveCamera())
    pass.setMRT(mrt({ output, velocity }))
    const light = { sunDirection: new Vector3(1, 1, 1), sunIntensity: 2, sunColor: new Color() }
    const options = { reversedDepth, createWorker: () => null, allowTestFallback: true }
    const { delta, contact, dispose } = createSdfTrace(pass, light, true, options)
    const bound = (node: Node<'vec3'>) => {
      const wgsl = buildFragment(vec4(node, 1), reversedDepth).fragmentShader
      return new Set([...wgsl.matchAll(/@binding.* var (\w+) : texture_/g)].map(([, name]) => name))
    }
    try {
      // The two parts of the sunlight are all it adds to the composite: the crease needs them.
      expect(bound(delta.mul(contact) as Node<'vec3'>).size - bound(delta).size).toBe(2)
      expect(contactLightWgsl(reversedDepth)).not.toMatch(/textureSample|textureGather|: *sampler/)
    } finally {
      dispose()
      pass.dispose()
    }
  },
)
