import { describe, expect, test } from 'bun:test'
import { bathroom, COUNTER, eye } from './__tests__/bathroom'
import { counterShare, type Hit, LIGHT, normals, SIZE } from './__tests__/contact-photo'
import { matrix, plane, screen } from './__tests__/screen-scene'
import { type Solid, sdfField } from './__tests__/sdf-field'
import { compileWgsl } from './__tests__/wgsl-cpu'
import { contactLightWgsl, SIDE_RADIUS } from './ultra-micro-contact'
import { NEAR_CREASE_WGSL } from './ultra-sdf-trace'

type Vec = readonly number[]
const { contactLight, microContact, shadedSide } = compileWgsl(contactLightWgsl(false))
const camera = eye('day')
const view = screen(bathroom, camera, SIZE)
/** The day fill of a room with one window, in the wall at z = 0: towards the room. */
const FILL = [0, 0, 3.25]

/**
 * Shares of the light of the counter that the room gives by its window: a side turned away from it has
 * a quarter, and so has here a wall of green tiles, which only its place tells from that side.
 */
const room = ({ name, n }: Hit): number => {
  if (name === 'counter') return 1
  if (name === 'bottle') return 0.03
  if (name === 'floor') return 0.15
  if (name === 'left' || name === 'back') return 0.25
  return n[1]! > 0.5 ? 0.95 : Math.max(0.25, 0.7 - 0.7 * n[2]!)
}

/** The factor of a pixel with the light of the counter, and without. */
function contact(
  { fill = FILL, share = room, relief }: { fill?: Vec; share?: typeof room; relief?: Vec } = {},
  shapes = view,
) {
  const lean = relief && ((hit: Hit) => (hit.name === 'left' ? [...relief] : [...hit.n]))
  const normal = normals(shapes, camera, lean)
  const beauty = shapes.image((x, y) => {
    const hit = shapes.at(x, y)
    return hit ? [...LIGHT.day.map((c) => c * share(hit)), 1] : [0, 0, 0, 0]
  })
  const flat = (texel: number[]) => shapes.image(() => texel)
  const [zero, satin] = [flat([0, 0, 0, 0]), flat([0, 0, 0, 0.4])]
  const lens = [camera.projectionMatrix, camera.projectionMatrixInverse].map(matrix)
  const into = matrix(camera.matrixWorld)
  const args = (x: number, y: number) => {
    const uv = [(x + 0.5) / SIZE[0], (y + 0.5) / SIZE[1]]
    return {
      image: [uv, shapes.depth, beauty, satin],
      rest: [...lens, normal, into, [0, 0, 0], 5.3],
    }
  }
  return {
    now(x: number, y: number) {
      const { image, rest } = args(x, y)
      return contactLight!(...image, zero, zero, 0, ...rest, fill) as number[]
    },
    before(x: number, y: number) {
      const { image, rest } = args(x, y)
      return microContact!(...image, zero, zero, 0, ...rest) as number[]
    },
    /** What the counter adds to the factor. */
    lift(x: number, y: number) {
      const { image, rest } = args(x, y)
      return Math.max(...(shadedSide!(...image, ...rest, fill) as number[]))
    },
  }
}

function* pixels([x0, y0, x1, y1]: Vec, step = 1, shapes = view) {
  for (let y = y0!; y < y1!; y += step)
    for (let x = x0!; x < x1!; x += step) {
      const hit = shapes.at(x, y)
      if (hit) yield { x, y, hit }
    }
}
/** The counter with the tumbler, the basin and the bottle, and the tiles behind them. */
const COUNTERTOP = [150, 470, 620, 740]
const TUMBLER = [470, 560, 520, 625]

describe('by day a bright counter lights the shaded side of what stands on it', () => {
  const day = contact()
  /** The most the counter adds on `name`, over pixels of a part of the photograph. */
  const most = (
    { lift }: ReturnType<typeof contact>,
    name: string,
    box = COUNTERTOP,
    step = 5,
    shapes = view,
  ) => {
    const lifts = [...pixels(box, step, shapes)].flatMap(({ x, y, hit }) =>
      hit.name === name ? [lift(x, y)] : [],
    )
    expect(lifts.length).toBeGreaterThan(25)
    return Math.max(...lifts)
  }

  test('so a white tumbler on marble has no dark flank, and its lit side is as it was', () => {
    const seen = { flank: 0, lit: 0 }
    for (const { x, y, hit } of pixels(TUMBLER, 2)) {
      if (hit.name !== 'tumbler' || Math.abs(hit.n[1]!) > 0.03) continue
      const [now, before] = [day.now(x, y), day.before(x, y)]
      if (hit.n[2]! < 0) {
        seen.lit++
        expect(now).toEqual(before)
      }
      // Its outside, 4 cm from its axis: the image cannot tell that its inside sees no counter.
      const outside = (hit.p[0]! - 0.19) * hit.n[0]! + (hit.p[2]! - 1.43) * hit.n[2]! > 0
      if (!outside || hit.n[2]! < 0.6 || hit.p[1]! - COUNTER < 0.01) continue
      seen.flank++
      const own = room(hit)
      expect(own * before[1]!).toBeLessThan(0.29)
      // Its view of the counter by rays, and for the rest of it the room without that counter.
      const share = counterShare(hit, SIDE_RADIUS)
      const solved = (own * (1 - share)) / (1 - 0.43 * share) + 0.85 * share
      expect(own * now[1]!).toBeWithin(solved - 0.12, solved + 0.08)
    }
    expect(Math.min(seen.flank, seen.lit)).toBeGreaterThan(20)
  })

  test('and nothing changes at night, when the room has no day fill', () => {
    const night = contact({ fill: [0, 0, 0] })
    for (const { x, y } of pixels(TUMBLER, 6)) expect(night.now(x, y)).toEqual(night.before(x, y))
  })

  test('but not a dark bottle, nor the marble at its foot, nor a white bath on a dark floor', () => {
    expect(most(day, 'bottle')).toBe(0)
    expect(most(day, 'counter')).toBe(0)
    expect(most(day, 'bath', [700, 560, 1200, 900], 12)).toBe(0)
    expect(most(day, 'floor', [700, 560, 1200, 900], 12)).toBe(0)
  })

  // The tiles have here as much of the light of the counter as the flank of the tumbler. Most of what
  // tells them from a prop is hidden in the gaps between the basin, the bottle and the tumbler.
  test.each([
    ['beside the window', FILL],
    ['under the window', [3.25, 0, 0]],
  ])('nor the wall behind the counter: no halo %s, whatever the relief of its tiles', (_, fill) => {
    const lean = Math.sqrt(1 - 0.24 ** 2)
    for (const relief of [
      [1, 0, 0],
      [lean, 0.24, 0],
      [lean, -0.24, 0],
      [lean, 0, 0.24],
      [lean, 0, -0.24],
    ])
      expect(most(contact({ fill, relief }), 'left', [240, 540, 620, 700], 4)).toBe(0)
  })

  test('nor what a cabinet leaves to see of that wall, between two props', () => {
    const face = ([, y]: Vec) => y! > COUNTER + 0.12 && y! < 1.9
    const shapes = screen([...bathroom, plane('cabinet', [1, 0, 0], 0.12, face)], camera, SIZE)
    const under = contact({ fill: [3.25, 0, 0] }, shapes)
    expect(most(under, 'left', [240, 540, 620, 700], 2, shapes)).toBe(0)
  })

  test.each([
    ['a wide board', 0.4, 0.3, 0, 0.02],
    ['the rail of a frame', 0.4, 0.05, 0, 0.02],
    ['a post', 0.05, 0.4, 0, 0.02],
    // Its foot is as that of a prop.
    ['a slim moulding', 0.025, 0.9, 0.14, 0.08],
  ])(
    'nor %s that stands on the counter: these are of the room',
    (_, width, height, from, limit) => {
      const face = ([x, y]: Vec) =>
        Math.abs(x! - 0.25) < width / 2 && y! > COUNTER && y! < COUNTER + height
      const top = bathroom.filter(({ name }) => ['counter', 'floor'].includes(name))
      const shapes = screen([...top, plane('board', [0, 0, 1], 1.6, face)], camera, SIZE)
      const at = contact({}, shapes)
      const lifts = [...pixels(COUNTERTOP, 2, shapes)].flatMap(({ x, y, hit }) =>
        hit.name === 'board' && hit.p[1]! > COUNTER + from ? [at.lift(x, y)] : [],
      )
      expect(lifts.length).toBeGreaterThan(20)
      expect(Math.max(...lifts)).toBeLessThan(limit)
    },
  )

  test.each([
    ['dark', 0.15, 0.25],
    ['in the shade, with a prop as dim', 0.35, 0.1],
  ])('nor a prop on a counter that is %s', (_, counter, tumbler) => {
    const share = ({ name }: Hit) => (name === 'counter' ? counter : tumbler)
    expect(most(contact({ share }), 'tumbler', TUMBLER, 2)).toBeLessThan(0.02)
  })

  test('and a patch of sun on that counter does not cut the light of a part of the flank', () => {
    const sunny = contact({
      share: (hit) => (hit.name === 'counter' && hit.p[0]! > 0.3 ? 9 : room(hit)),
    })
    const lifted = [...pixels(TUMBLER, 2)].filter(({ x, y }) => day.lift(x, y) > 0.3)
    expect(lifted.length).toBeGreaterThan(20)
    for (const { x, y } of lifted) expect(sunny.lift(x, y)).toBeGreaterThan(0.6 * day.lift(x, y))
  })

  test('and stays finite over a broken pixel', () => {
    const broken = contact({ share: (hit) => (hit.name === 'counter' ? Infinity : room(hit)) })
    for (const { x, y, hit } of pixels(TUMBLER, 6))
      if (hit.name === 'tumbler') expect(broken.lift(x, y)).toBeWithin(0, 5)
  })
})

describe('the crease the distance field draws beside a solid', () => {
  const { nearCrease } = compileWgsl(NEAR_CREASE_WGSL)
  const SHELL: Solid[] = [
    { min: [-0.16, -0.2, -0.16], max: [3.33, 0, 3.64], structural: true },
    { min: [-0.16, 0, -0.16], max: [3.33, 2.7, 0], structural: true },
    { min: [-0.16, 0, -0.16], max: [0, 2.7, 3.64], structural: true },
  ]
  const BATH: Solid = { min: [0.716, 0, 0.168], max: [2.444, 0.624, 0.989] }
  const VANITY: Solid = { min: [0, 0.42, 1.2], max: [0.51, 0.87, 2.54] }
  /** The voxels lie elsewhere for each place of the camera. */
  const CENTRES = [
    [1.5, 1.25, 1.5],
    [1.56, 1.31, 1.44],
    [1.75, 1.5, 1.75],
  ]
  const bake = (...solids: Solid[]) =>
    CENTRES.map((centre) => ({ centre, near: sdfField([...SHELL, ...solids], centre).near }))
  const creases = (fields: ReturnType<typeof bake>, p: Vec, n: Vec) =>
    fields.map(({ centre, near }) => {
      const at = p.map((v, i) => v - centre[i]!)
      return nearCrease!(at, n, near, {}) as number
    })

  /** The outside of an oval bath that narrows to its foot, in the box above: from its end to its side. */
  const enamel = (degrees: number, height: number) => {
    const narrow = 1 - 0.16 * (1 - height / 0.624)
    const [a, b] = [0.8642 * narrow, 0.4107 * narrow]
    const [c, s] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)]
    const [x, z] = [c ** (2 / 2.45), s ** (2 / 2.45)]
    const [u, v] = [x ** 1.45 / a, z ** 1.45 / b]
    const flat = Math.hypot(u, v)
    const long = Math.hypot(1, 0.19)
    const n = [u / flat / long, -0.19 / long, v / flat / long]
    return { p: [1.58 + a * x, height, 0.5785 + b * z], n }
  }

  test('does not draw the corner of its own box down a round bath', () => {
    const bath = bake(BATH)
    for (const height of [0.3, 0.45])
      for (let degrees = 0; degrees <= 90; degrees += 3) {
        const { p, n } = enamel(degrees, height)
        expect(Math.max(...creases(bath, p, n))).toBeLessThan(0.05)
      }
  })

  test('stays on the bath where another solid is beside it: a cabinet, or the floor', () => {
    const { p, n } = enamel(60, 0.3)
    expect(Math.max(...creases(bake(BATH), p, n))).toBeLessThan(0.05)
    const cabinet: Solid = { min: [p[0]! + 0.2 * n[0]! + 0.05, 0, 1], max: [2.7, 1.2, 1.5] }
    expect(Math.min(...creases(bake(BATH, cabinet), p, n))).toBeGreaterThan(0.75)
    const low = enamel(90, 0.12)
    expect(Math.min(...creases(bake(BATH), low.p, low.n))).toBeGreaterThan(0.25)
  })

  test.each([
    ['a wall beside a vanity', [0, 0.6, 1.15], [1, 0, 0]],
    ['the side of that vanity by its wall', [0.05, 0.6, 1.2], [0, 0, -1]],
    ['a wall over a counter', [0, 0.92, 1.8], [1, 0, 0]],
    ['the floor before a bath', [1.6, 0, 1.04], [0, 1, 0]],
    ['the corner of two walls', [0.05, 2, 0], [0, 0, 1]],
    ['a wall over the floor', [2.9, 0.05, 0], [0, 0, 1]],
  ])('is as deep as ever on %s', (_, p, n) => {
    // 5 cm off, by the shape of the crease alone: 1 - smoothstep(0.02, 0.14, 0.05).
    for (const crease of creases(bake(BATH, VANITY), p, n)) expect(crease).toBeWithin(0.82, 0.87)
  })
})
