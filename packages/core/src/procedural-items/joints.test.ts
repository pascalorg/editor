import { describe, expect, test } from 'bun:test'
import cabinetJson from './__fixtures__/cabinet_two_doors_drawer.json'
import downlightJson from './__fixtures__/recessed_downlight.json'
import { jointReach } from './joints'
import { ProceduralMotionController } from './motion-controller'
import { ProceduralItemNode } from './node'
import { validateProceduralRelations } from './query'
import {
  evaluateRecipe,
  parseRecipe,
  type Recipe,
  shapeBounds,
  shapeBoundsAtYaw,
  shapeReachPoints,
  sweepRecipe,
  sweptEvaluationBoundsAtYaw,
} from './recipe'
import { axisAngleMatrix, sweptEllipsoidBounds, sweptPointsBounds } from './spatial'
import { nodeLevelFrame } from './world-pose'

type Part = Recipe['parts'][number]
const box = (id: string, size: number[], position: number[], slot = 'front') => ({
  id,
  primitive: 'box' as const,
  slot,
  size: size as [number, number, number],
  position: position as [number, number, number],
})
// A cabinet with two nested chains: a door with a turning knob, and a drawer with a swinging
// bail pull. Joint ids are their child part ids.
const cabinet = (edit: (recipe: Recipe) => void = () => {}): Recipe => {
  const recipe = {
    version: 2,
    name: 'Joint cabinet',
    description: 'Door with a knob, drawer with a pull.',
    parameters: [
      { id: 'swing', label: 'Swing', default: -1.6, min: -2, max: -1, step: 0.1, unit: 'rad' },
    ],
    slots: [
      { id: 'carcass', label: 'Carcass', color: '#d8d0c0' },
      { id: 'front', label: 'Front', color: '#b09070' },
      { id: 'metal', label: 'Metal', color: '#888888' },
    ],
    parts: [
      {
        id: 'body',
        label: 'Body',
        count: 1,
        shapes: [box('shell', [0.8, 1.2, 0.5], [0, 0.6, 0], 'carcass')],
      },
      {
        id: 'door',
        label: 'Door',
        count: 1,
        shapes: [box('leaf', [0.39, 1.1, 0.02], [-0.2, 0.6, 0.26])],
      },
      {
        id: 'knob',
        label: 'Knob',
        count: 1,
        parent: 'door',
        frame: { position: [-0.05, 0.6, 0.28] },
        shapes: [box('grip', [0.03, 0.03, 0.02], [0, 0, 0], 'metal')],
      },
      {
        id: 'drawer',
        label: 'Drawer',
        count: 1,
        shapes: [box('front', [0.39, 0.2, 0.45], [0.2, 0.3, 0.02])],
      },
      {
        id: 'pull',
        label: 'Pull',
        count: 1,
        parent: 'drawer',
        shapes: [box('bail', [0.1, 0.03, 0.01], [0.2, 0.3, 0.255], 'metal')],
      },
    ] as Part[],
    joints: [
      {
        child: 'door',
        kind: 'revolute',
        origin: [-0.395, 0.6, 0.26],
        axis: [0, 1, 0],
        open: 'swing',
      },
      {
        child: 'knob',
        kind: 'revolute',
        origin: [0, 0, 0],
        axis: [0, 0, 1],
        open: 0.8,
        delay: 0.3,
      },
      { child: 'drawer', kind: 'prismatic', origin: [0, 0, 0], axis: [0, 0, 1], open: 0.35 },
      { child: 'pull', kind: 'revolute', origin: [0.2, 0.315, 0.255], axis: [1, 0, 0], open: 0.9 },
    ],
    constraints: [],
  } as Recipe
  edit(recipe)
  return recipe
}

describe('joint tree (recipe version 2)', () => {
  test('nested chains evaluate to nested motion groups keyed by the child part', () => {
    const e = evaluateRecipe(parseRecipe(cabinet()))
    expect(e.motions.map((m) => [m.id, m.kind, m.axis, m.parent ?? null])).toEqual([
      ['door', 'hinge', 'y', null],
      ['knob', 'hinge', 'z', 'door'],
      ['drawer', 'slide', 'z', null],
      ['pull', 'hinge', 'x', 'drawer'],
    ])
    const knob = e.motions.find((m) => m.id === 'knob')!
    expect(knob.pivot).toEqual([-0.05, 0.6, 0.28])
    expect(knob.delay).toBe(0.3)
    expect(e.motions.find((m) => m.id === 'door')!.amount).toBe(-1.6)
    expect(e.motions.find((m) => m.id === 'drawer')!.pivot).toEqual([0, 0, 0])
    const grip = e.shapes.find((s) => s.partId === 'knob')!
    expect(grip.position).toEqual([-0.05, 0.6, 0.28])
    expect(grip.motionGroup).toBe('knob')
    expect(e.shapes.find((s) => s.partId === 'pull')!.motionGroup).toBe('pull')
    expect(e.shapes.find((s) => s.partId === 'body')!.motionGroup).toBeUndefined()
    // The controller runs one timeline per part, exactly as for flat motion.
    const controller = new ProceduralMotionController(e.motions)
    expect(Object.keys(controller.timeline.perPart)).toEqual(['door', 'knob', 'drawer', 'pull'])
  })

  test('a root joint on a principal axis compiles to exactly the flat motion it replaces', () => {
    const flat = parseRecipe(structuredClone(cabinetJson))
    const jointed = structuredClone(flat) as Recipe
    jointed.version = 2
    jointed.joints = []
    for (const part of jointed.parts) {
      const motion = part.motion
      if (!motion || part.count !== 1) continue
      delete part.motion
      jointed.joints.push(
        motion.kind === 'slide'
          ? {
              child: part.id,
              kind: 'prismatic',
              origin: [0, 0, 0],
              axis: [0, 0, 1],
              open: motion.distance,
              delay: motion.delay,
              duration: motion.duration,
              easing: motion.easing,
            }
          : {
              child: part.id,
              kind: 'revolute',
              origin: motion.pivot,
              axis: [0, 1, 0],
              open: (motion as { angle: number }).angle,
              delay: motion.delay,
              duration: motion.duration,
              easing: motion.easing,
            },
      )
    }
    const a = evaluateRecipe(flat)
    const b = evaluateRecipe(parseRecipe(jointed))
    expect(jointed.joints.map((joint) => joint.child)).toEqual(['drawer'])
    expect(b.shapes).toEqual(a.shapes)
    expect(b.motions).toEqual(a.motions)
    expect(b.motions.every((m) => m.parent === undefined && m.direction === undefined)).toBe(true)
  })

  test('an off-axis joint carries its direction; the rest pose is baked into the shapes', () => {
    const tilted = evaluateRecipe(
      parseRecipe(
        cabinet((r) => {
          r.joints![1] = { ...r.joints![1]!, axis: [0, 1, 1] }
        }),
      ),
    )
    const knob = tilted.motions.find((m) => m.id === 'knob')!
    expect(knob.direction![1]).toBeCloseTo(Math.SQRT1_2)
    expect(knob.direction![2]).toBeCloseTo(Math.SQRT1_2)
    const ajar = evaluateRecipe(
      parseRecipe(
        cabinet((r) => {
          r.joints![0] = { ...r.joints![0]!, rest: -0.5 }
        }),
      ),
    )
    const door = ajar.motions.find((m) => m.id === 'door')!
    expect(door.amount).toBeCloseTo(-1.1)
    const leaf = ajar.shapes.find((s) => s.partId === 'door')!
    // Rotated -0.5 rad about +Y through the hinge, so the leaf swings out toward +Z.
    expect(leaf.position[2]).toBeGreaterThan(0.26 + 0.05)
    expect(leaf.rotation[1]).toBeCloseTo(-0.5)
    // The knob rides the ajar door.
    expect(ajar.motions.find((m) => m.id === 'knob')!.pivot[2]).toBeGreaterThan(0.28)
  })

  test('repeated parents bind repeated children by index', () => {
    const e = evaluateRecipe(
      parseRecipe(
        cabinet((r) => {
          r.parts[1]!.count = 2
          r.parts[1]!.shapes[0]!.position = [
            { op: 'sub', args: [{ op: 'mul', args: ['index', 0.4] }, 0.2] },
            0.6,
            0.26,
          ]
          r.parts[2]!.count = 2
          r.joints![0]!.origin = [
            { op: 'sub', args: [{ op: 'mul', args: ['index', 0.4] }, 0.395] },
            0.6,
            0.26,
          ]
          r.parts[2]!.frame = {
            position: [{ op: 'sub', args: [{ op: 'mul', args: ['index', 0.4] }, 0.05] }, 0.6, 0.28],
          }
        }),
      ),
    )
    expect(e.motions.filter((m) => m.partId === 'knob').map((m) => [m.id, m.parent])).toEqual([
      ['knob', 'door'],
      ['knob~1', 'door~1'],
    ])
  })

  test('motion envelopes bound nested chains by per-joint intervals', () => {
    // A flap hinged along its bottom edge swings down through the floor.
    const flap = cabinet((r) => {
      r.joints![3] = {
        child: 'pull',
        kind: 'revolute',
        origin: [0.2, 0.02, 0.255],
        axis: [1, 0, 0],
        open: 3,
      }
      r.parts[4]!.shapes[0]!.position = [0.2, 0.05, 0.255]
      r.parts[4]!.shapes[0]!.size = [0.1, 0.06, 0.01]
    })
    expect(() => parseRecipe(flap)).toThrow('extends below the floor')
    // Stopping at horizontal clears the floor.
    const up = structuredClone(flap)
    up.joints![3]!.open = 1.5
    expect(() => parseRecipe(up)).not.toThrow()
  })

  test('joints and trees are validated and v2-only', () => {
    expect(() => parseRecipe({ ...cabinet(), version: 1 })).toThrow('version 2')
    const bad: ((r: Recipe) => void)[] = [
      (r) => {
        r.parts[1]!.motion = { kind: 'slide', axis: 'z', distance: 0.1 }
      },
      (r) => {
        r.parts[1]!.parent = 'knob'
      },
      (r) => {
        r.parts[2]!.parent = 'missing'
      },
      (r) => {
        r.parts[2]!.count = 2
      },
      (r) => {
        r.joints!.push({ child: 'knob', kind: 'fixed', origin: [0, 0, 0], axis: [0, 0, 1] })
      },
      (r) => {
        r.joints![1] = { child: 'knob', kind: 'fixed', origin: [0, 0, 0], axis: [0, 0, 1], open: 1 }
      },
      (r) => {
        r.joints![1]!.axis = [0, 0, 0]
      },
      (r) => {
        r.joints![1]!.range = [0, 0.5]
      },
      (r) => {
        r.joints![1] = { child: 'knob', kind: 'continuous', origin: [0, 0, 0], axis: [0, 0, 1] }
      },
      (r) => {
        r.parts[0]!.shapes[0]!.support = true
        r.parts[1]!.parent = 'body'
        r.parts[0]!.parent = 'door'
      },
    ]
    for (const edit of bad) expect(() => parseRecipe(cabinet(edit))).toThrow()
    const withSupport = cabinet((r) => {
      r.parts[2]!.shapes[0]!.support = true
    })
    expect(() => parseRecipe(withSupport)).toThrow('support')
  })

  test('a recessed design may move a jointed part inside its ceiling cut', () => {
    const recipe = structuredClone(downlightJson) as Recipe
    const lens = recipe.parts.find((part) => part.id === 'lens')!
    recipe.joints = [
      { child: 'lens', kind: 'revolute', origin: [0, 0.05, 0], axis: [1, 0, 0], open: 0.4 },
    ]
    expect(() => parseRecipe(recipe)).not.toThrow()
    recipe.joints[0]!.origin = [0, 0.05, 0.3]
    expect(() => parseRecipe(recipe)).toThrow('rises above the ceiling reference')
    expect(lens.id).toBe('lens')
  })

  test('a range about a negative axis flips with the stored amount', () => {
    const e = evaluateRecipe(
      parseRecipe(
        cabinet((r) => {
          r.joints![0] = { ...r.joints![0]!, axis: [0, -1, 0], open: 1.6, rest: 0.2, range: [0, 2] }
        }),
      ),
    )
    const door = e.motions.find((m) => m.id === 'door')!
    expect(door.axis).toBe('y')
    expect(door.amount).toBeCloseTo(-1.4)
    expect(door.range![0]).toBeCloseTo(-1.8)
    expect(door.range![1]).toBeCloseTo(0.2)
  })
  test('a pull whose range swings it through the floor is refused even if it opens upward', () => {
    const flap = cabinet((r) => {
      r.joints![3] = {
        child: 'pull',
        kind: 'revolute',
        origin: [0.2, 0.02, 0.255],
        axis: [-1, 0, 0],
        open: -1.5,
        range: [-1.5, 3],
      }
      r.parts[4]!.shapes[0]!.position = [0.2, 0.05, 0.255]
      r.parts[4]!.shapes[0]!.size = [0.1, 0.06, 0.01]
    })
    expect(() => parseRecipe(flap)).toThrow('extends below the floor')
  })
})

describe('joint review fixes (AK-04a round 2)', () => {
  test('a single child on a repeated parent attaches to repeat 0', () => {
    const e = evaluateRecipe(
      parseRecipe(
        cabinet((r) => {
          r.parts[1]!.count = 2
          r.parts[1]!.shapes[0]!.position = [
            { op: 'sub', args: [{ op: 'mul', args: ['index', 0.4] }, 0.2] },
            0.6,
            0.26,
          ]
          r.joints![0]!.origin = [
            { op: 'sub', args: [{ op: 'mul', args: ['index', 0.4] }, 0.395] },
            0.6,
            0.26,
          ]
        }),
      ),
    )
    expect(e.motions.filter((m) => m.partId === 'knob').map((m) => [m.id, m.parent])).toEqual([
      ['knob', 'door'],
    ])
  })

  test('a child of a parent repeated zero times is not built', () => {
    const e = evaluateRecipe(
      parseRecipe(
        cabinet((r) => {
          r.parts[1]!.count = 0
        }),
      ),
    )
    expect(e.shapes.filter((s) => s.partId === 'door' || s.partId === 'knob')).toEqual([])
    expect(e.motions.map((m) => m.id)).toEqual(['drawer', 'pull'])
  })

  test("a recessed design's reach includes its joints' travel", () => {
    const recipe = structuredClone(downlightJson) as Recipe
    recipe.parts.push({
      id: 'flap',
      label: 'Flap',
      count: 1,
      shapes: [box('plate', [0.1, 0.1, 0.02], [0, -0.05, 0], 'trim')],
    } as Part)
    recipe.joints = [
      { child: 'flap', kind: 'revolute', origin: [0, 0, 0], axis: [1, 0, 0], open: 1.2 },
    ]
    const e = evaluateRecipe(parseRecipe(recipe))
    // At rest the design spans z = ±(size / 2 + 0.02) = ±0.08; the flap swings to z ≈ -0.1 sin 1.2.
    expect(e.min[2]).toBeCloseTo(-0.08)
    expect(e.reach!.min[2]).toBeLessThan(-0.09)
  })

  test('range endpoints stay within the joint limits', () => {
    const wild = cabinet((r) => {
      r.joints![2] = { ...r.joints![2]!, range: [-100, 100] }
    })
    expect(() => parseRecipe(wild)).toThrow('range')
    const hinge = cabinet((r) => {
      r.joints![1] = { ...r.joints![1]!, range: [-4, 4] }
    })
    expect(() => parseRecipe(hinge)).toThrow('range')
  })

  test('a jointed part whose shapes `when` skips still swings its children', () => {
    const optional = (edit: (recipe: Recipe) => void = () => {}) =>
      parseRecipe(
        cabinet((r) => {
          r.parameters.push({
            id: 'show',
            label: 'Show',
            default: 0,
            min: 0,
            max: 1,
            step: 1,
            unit: 'bool',
          })
          r.parts[1]!.shapes[0]!.when = 'show'
          edit(r)
        }),
      )
    const knob = (e: ReturnType<typeof evaluateRecipe>) => e.shapes.find((s) => s.partId === 'knob')
    const shown = evaluateRecipe(optional(), { show: 1 })
    const hidden = evaluateRecipe(optional(), { show: 0 })
    expect(hidden.shapes.some((s) => s.partId === 'door')).toBe(false)
    expect(hidden.motions).toEqual(shown.motions)
    expect(knob(hidden)).toEqual(knob(shown)!)
    // A knob without its own joint rides the door's group.
    const fixedKnob = optional((r) => r.joints!.splice(1, 1))
    expect(knob(evaluateRecipe(fixedKnob, { show: 0 }))!.motionGroup).toBe('door')
    // With nothing left to move, the door's joint is dropped with its subtree.
    const empty = evaluateRecipe(
      optional((r) => {
        r.parts[2]!.shapes[0]!.when = 'show'
      }),
      { show: 0 },
    )
    expect(empty.motions.map((m) => m.id)).toEqual(['drawer', 'pull'])
    expect(Object.keys(empty.motionGroupByInstance)).toEqual(['drawer:0', 'pull:0'])
  })

  test('repeat counts are checked before the part tree expands them', () => {
    const huge = cabinet((r) => {
      r.parts[1]!.count = { op: 'mul', args: [100, 100] }
      r.parts[2]!.count = 2
    })
    expect(() => parseRecipe(huge)).toThrow('Invalid repeat count for Door')
  })

  test('an explicitly empty joints array needs version 2', () => {
    expect(() => parseRecipe({ ...structuredClone(cabinetJson), joints: [] })).toThrow('version 2')
    expect(() =>
      parseRecipe({ ...structuredClone(cabinetJson), version: 2, joints: [] }),
    ).not.toThrow()
  })

  test('sweptEllipsoidBounds and jointReach certify first-interval and narrow inter-sample extrema without under-approximation', () => {
    // Peak at theta = 0.012 rad inside the first 1/32 of [0, 1] where support(0) > support(1/32)
    const alpha = 0.012
    const firstIntervalAxes = [
      [2 * Math.cos(alpha), 0, 2 * Math.sin(alpha)],
      [0, 0.05, 0],
      [-0.01 * Math.sin(alpha), 0, 0.01 * Math.cos(alpha)],
    ] as const
    const firstInterval = sweptEllipsoidBounds(
      [0, 0, 0],
      firstIntervalAxes,
      'hinge',
      [0, 0, 0],
      [0, 1, 0],
      0,
      1,
    )
    expect(firstInterval.max[0]).toBeGreaterThanOrEqual(2)
    expect(firstInterval.max[0]).toBeCloseTo(2, 9)

    // Narrow needle peak hidden on a background center-orbit slope between coarse grid samples
    const center = [0, 0, 0.4] as const
    const origin = [0, 0, 0] as const
    const beta = 0.295
    const needleAxes = [
      [1.2 * Math.cos(beta), 0, 1.2 * Math.sin(beta)],
      [0, 0.02, 0],
      [0, 0, 0],
    ] as const
    const needleBounds = sweptEllipsoidBounds(center, needleAxes, 'hinge', origin, [0, 1, 0], 0, 2)
    for (let i = 0; i <= 4000; i++) {
      const theta = (2 * i) / 4000
      const r = axisAngleMatrix([0, 1, 0], theta)
      const cx = r[0]! * center[0] + r[1]! * center[1] + r[2]! * center[2]
      const radX = Math.hypot(
        r[0]! * needleAxes[0][0] + r[1]! * needleAxes[0][1] + r[2]! * needleAxes[0][2],
        r[0]! * needleAxes[1][0] + r[1]! * needleAxes[1][1] + r[2]! * needleAxes[1][2],
        r[0]! * needleAxes[2][0] + r[1]! * needleAxes[2][1] + r[2]! * needleAxes[2][2],
      )
      expect(needleBounds.max[0]).toBeGreaterThanOrEqual(cx + radX)
      expect(needleBounds.min[0]).toBeLessThanOrEqual(cx - radX)
    }

    // Direct jointReach without options also uses certified ellipsoid sweep
    const reached = jointReach(
      [
        {
          id: 'arm',
          partId: 'arm',
          kind: 'hinge',
          axis: 'y',
          pivot: [0, 0, 0],
          amount: 1,
          delay: 0,
          duration: 0.5,
          easing: 'linear',
        },
      ],
      [
        {
          id: 'tip',
          partId: 'arm',
          motionGroup: 'arm',
          primitive: 'ellipsoid',
          slot: 'front',
          position: [0, 0, 0],
          rotation: [0, -alpha, 0],
          size: [4, 0.1, 0.02],
          topScale: 1,
          segments: 24,
        },
      ],
      shapeBounds,
    )
    expect(reached[0]!.bounds.max[0]).toBeGreaterThanOrEqual(2)
    expect(reached[0]!.bounds.max[0]).toBeCloseTo(2, 9)

    // Shifted radian ranges beyond 4π and NaN fail-closed propagation
    const shiftedPts = sweptPointsBounds(
      [[1, 0, 0]],
      [0, 0, 0],
      [0, 1, 0],
      6 * Math.PI,
      7 * Math.PI,
    )
    expect(shiftedPts.min[2]).toBeCloseTo(-1, 9)
    const nanSweep = sweptEllipsoidBounds(
      [0, 0, 0],
      firstIntervalAxes,
      'hinge',
      [0, 0, 0],
      [0, 1, 0],
      0,
      Number.NaN,
    )
    expect(Number.isNaN(nanSweep.max[0])).toBe(true)
  })

  test('nested child sweeps under rotational parents avoid sqrt(2) yaw corner inflation', () => {
    // Pitching arm parent (hinge around Z) carrying a horizontal spinning disk of radius 0.25 at x = 0.4
    // placed at 45° item yaw: exact maxX is 0.4 * cos(45°) + 0.25 ≈ 0.53284m (not +0.25 * sqrt(2) ≈ 0.6364m).
    const nested = jointReach(
      [
        {
          id: 'arm',
          partId: 'arm',
          kind: 'hinge',
          axis: 'z',
          pivot: [0, 0.5, 0],
          amount: 0,
          delay: 0,
          duration: 0.5,
          easing: 'linear',
        },
        {
          id: 'platter',
          partId: 'platter',
          parent: 'arm',
          kind: 'spin',
          axis: 'y',
          pivot: [0.4, 0.5, 0],
          amount: 2,
          delay: 0,
          duration: 0,
          easing: 'linear',
        },
      ],
      [
        {
          id: 'disk',
          partId: 'platter',
          motionGroup: 'platter',
          primitive: 'cylinder',
          slot: 'front',
          position: [0.4, 0.5, 0],
          rotation: [0, 0, 0],
          size: [0.5, 0.04, 0.5],
          topScale: 1,
          segments: 48,
        },
      ],
      shapeBounds,
      { yaw: Math.PI / 4, shapePoints: shapeReachPoints },
    )
    expect(nested[0]!.bounds.max[0]).toBeCloseTo(0.4 * Math.SQRT1_2 + 0.25, 4)
  })

  test('cylinders, revolves, and partial arcs never under-approximate smooth circular bounds at off-vertex yaws', () => {
    const cyl = {
      id: 'cyl',
      partId: 'arm',
      motionGroup: 'arm',
      primitive: 'cylinder' as const,
      slot: 'front',
      position: [0, 0.5, 0] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number],
      size: [1, 0.2, 1] as [number, number, number],
      topScale: 1,
      segments: 6,
    }
    const rev = {
      id: 'rev',
      partId: 'arm',
      motionGroup: 'arm',
      primitive: 'revolve' as const,
      slot: 'front',
      position: [0, 0.5, 0] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number],
      size: [1, 0.4, 1] as [number, number, number],
      topScale: 1,
      segments: 6,
      profile: [
        [0.5, -0.2],
        [0.5, 0.2],
      ] as [number, number][],
    }
    const partialCyl = { ...cyl, id: 'partial', arc: Math.PI }
    // At yaw = pi / 6 (midpoint of a 6-gon chord, where inscribed cos(pi/6) = 0.866 < 1),
    // exact/circumscribed bounds must stay >= true radius 0.5.
    expect(shapeBoundsAtYaw(cyl, Math.PI / 6).max[0]).toBeCloseTo(0.5, 12)
    expect(shapeBoundsAtYaw(rev, Math.PI / 6).max[0]).toBeCloseTo(0.5, 12)
    expect(shapeBoundsAtYaw(partialCyl, Math.PI / 6).max[0]).toBeGreaterThanOrEqual(0.5)

    const slideMotion = {
      id: 'arm',
      partId: 'arm',
      kind: 'slide' as const,
      axis: 'z' as const,
      pivot: [0, 0, 0] as [number, number, number],
      amount: 0,
      delay: 0,
      duration: 0.5,
      easing: 'linear' as const,
    }
    const sweptCyl = jointReach([slideMotion], [cyl], shapeBounds, {
      yaw: Math.PI / 6,
      shapePoints: shapeReachPoints,
    })
    const sweptRev = jointReach([slideMotion], [rev], shapeBounds, {
      yaw: Math.PI / 6,
      shapePoints: shapeReachPoints,
    })
    const sweptPartial = jointReach([slideMotion], [partialCyl], shapeBounds, {
      yaw: Math.PI / 6,
      shapePoints: shapeReachPoints,
    })
    expect(sweptCyl[0]!.bounds.max[0]).toBeCloseTo(0.5, 12)
    expect(sweptRev[0]!.bounds.max[0]).toBeCloseTo(0.5, 12)
    expect(sweptPartial[0]!.bounds.max[0]).toBeGreaterThanOrEqual(0.5)
  })

  test('evaluateRecipe hard rejects and ceiling reach use rendered vertices while sweptEvaluationBoundsAtYaw keeps outer hull, and large revolve assemblies stay stack-safe', () => {
    const baseParams = [
      { id: 'w', label: 'W', default: 1, min: 0.5, max: 2, step: 0.1, unit: 'm' as const },
    ]
    const baseSlots = [{ id: 'front', label: 'Front', color: '#888888' }]

    // Blocker 2 repros:
    // (a) 24-segment partial cylinder ([4, 0.1, 4], arc 64*pi/33, Y = 2, Z rot pi/2) on a v2
    // prismatic slide clears floor by +12.3 mm on rendered vertices (while outer hull dips <= 0).
    const partialSlideFloor = parseRecipe({
      version: 2,
      name: 'Partial Rim Slider',
      description: '24-segment partial cylinder on a v2 prismatic slide.',
      parameters: baseParams,
      slots: baseSlots,
      parts: [
        {
          id: 'stand',
          label: 'Stand',
          count: 1,
          shapes: [box('foot', [0.2, 0.02, 0.2], [0, 0.01, 0])],
        },
        {
          id: 'rim',
          label: 'Rim',
          count: 1,
          shapes: [
            {
              id: 'rim_cyl',
              primitive: 'cylinder',
              slot: 'front',
              position: [0, 2, 0],
              rotation: [0, 0, Math.PI / 2],
              size: [4, 0.1, 4],
              segments: 24,
              arc: (64 * Math.PI) / 33,
            },
          ],
        },
      ],
      joints: [
        {
          child: 'rim',
          kind: 'prismatic',
          origin: [0, 2, 0],
          axis: [0, 0, 1],
          open: 0.2,
        },
      ],
      constraints: [],
    })
    const evalFloor = evaluateRecipe(partialSlideFloor)
    expect(evalFloor.min[1]).toBeGreaterThanOrEqual(0)
    expect(sweptEvaluationBoundsAtYaw(evalFloor, 0)!.min[1]).toBeLessThanOrEqual(0)

    // (b) 2.4 m, 330-deg (11*pi/6) sliding rim at Y = 1.2 rotated pi/2 about Z clears floor.
    const partial330Floor = parseRecipe({
      version: 2,
      name: '330 Rim Slider',
      description: '2.4 m 330-degree partial cylinder on a prismatic slide.',
      parameters: baseParams,
      slots: baseSlots,
      parts: [
        {
          id: 'stand',
          label: 'Stand',
          count: 1,
          shapes: [box('foot', [0.2, 0.02, 0.2], [0, 0.01, 0])],
        },
        {
          id: 'rim',
          label: 'Rim',
          count: 1,
          shapes: [
            {
              id: 'rim_cyl',
              primitive: 'cylinder',
              slot: 'front',
              position: [0, 1.2, 0],
              rotation: [0, 0, Math.PI / 2],
              size: [2.4, 0.1, 2.4],
              segments: 24,
              arc: (11 * Math.PI) / 6,
            },
          ],
        },
      ],
      joints: [
        {
          child: 'rim',
          kind: 'prismatic',
          origin: [0, 1.2, 0],
          axis: [0, 0, 1],
          open: 0.2,
        },
      ],
      constraints: [],
    })
    expect(() => evaluateRecipe(partial330Floor)).not.toThrow()

    // (c) Wall-side variant: partial cylinder at [0, 2, 2] rotated pi/2 about X clears z = 0 on rendered vertices.
    const partialSlideWall = parseRecipe({
      version: 2,
      name: 'Wall Partial Rim',
      description: 'Wall-mounted partial cylinder on a prismatic slide.',
      mounting: { attachTo: 'wall-side', reference: 'back_mount' },
      surfaces: [
        {
          id: 'back_mount',
          label: 'Back',
          position: [0, 2, 0],
          rotation: [-Math.PI / 2, 0, 0],
          size: [0.4, 0.4],
        },
      ],
      parameters: baseParams,
      slots: baseSlots,
      parts: [
        {
          id: 'plate',
          label: 'Plate',
          count: 1,
          shapes: [box('backplate', [0.2, 0.2, 0.02], [0, 2, 0.01])],
        },
        {
          id: 'rim',
          label: 'Rim',
          count: 1,
          shapes: [
            {
              id: 'rim_cyl',
              primitive: 'cylinder',
              slot: 'front',
              position: [0, 2, 2],
              rotation: [Math.PI / 2, 0, 0],
              size: [4, 0.1, 4],
              segments: 24,
              arc: (64 * Math.PI) / 33,
            },
          ],
        },
      ],
      joints: [
        {
          child: 'rim',
          kind: 'prismatic',
          origin: [0, 2, 2],
          axis: [1, 0, 0],
          open: 0.2,
        },
      ],
      constraints: [],
    })
    expect(() => evaluateRecipe(partialSlideWall)).not.toThrow()

    // Blocker 3 repros: flush 0.40 m sideways partial-cylinder ceiling designs (64*pi/33 and 270 deg)
    // with a flat slide stay <= 0.400000000 and pass validateProceduralRelations on a ceiling host.
    for (const arc of [(64 * Math.PI) / 33, 1.5 * Math.PI]) {
      const ceilingFlush = parseRecipe({
        version: 2,
        name: 'Flush Partial Shade',
        description: 'Ceiling partial-cylinder shade flush with top reference.',
        mounting: { attachTo: 'ceiling', reference: 'top_mount' },
        surfaces: [{ id: 'top_mount', label: 'Mount', position: [0, 0.4, 0], size: [0.4, 0.4] }],
        parameters: baseParams,
        slots: baseSlots,
        parts: [
          {
            id: 'canopy',
            label: 'Canopy',
            count: 1,
            shapes: [box('plate', [0.2, 0.02, 0.2], [0, 0.39, 0])],
          },
          {
            id: 'shade',
            label: 'Shade',
            count: 1,
            motion: { kind: 'slide', axis: 'x', distance: 0.1 },
            shapes: [
              {
                id: 'shade_cyl',
                primitive: 'cylinder',
                slot: 'front',
                position: [0, 0.2, 0],
                rotation: [0, 0, -Math.PI / 2],
                size: [0.4, 0.1, 0.4],
                segments: 24,
                arc,
              },
            ],
          },
        ],
        constraints: [],
      })
      const evalCeiling = evaluateRecipe(ceilingFlush)
      expect(evalCeiling.reach!.max[1]).toBeLessThanOrEqual(0.4 + 1e-9)
      const ceilingNode = ProceduralItemNode.parse({
        id: 'procedural-item_flush_ceiling',
        parentId: 'ceiling_1',
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        recipe: ceilingFlush,
      })
      expect(() =>
        validateProceduralRelations(ceilingNode, {
          level_1: {
            id: 'level_1',
            object: 'node',
            type: 'level',
            parentId: null,
            visible: true,
            level: 0,
            height: 2.8,
            children: ['ceiling_1'],
          } as never,
          ceiling_1: {
            id: 'ceiling_1',
            object: 'node',
            type: 'ceiling',
            parentId: 'level_1',
            visible: true,
            polygon: [
              [-3, -3],
              [3, -3],
              [3, 3],
              [-3, 3],
            ],
            holes: [],
            children: [ceilingNode.id],
          } as never,
          [ceilingNode.id]: ceilingNode,
        }),
      ).not.toThrow()
    }

    // Blocker 4 repro: 8 partial-revolve slats * 48 profile points * 8 segments in a rotating assembly
    const denseProfile: [number, number][] = Array.from({ length: 48 }, (_, idx) => [
      0.1 + 0.002 * (idx % 7),
      (0.8 * idx) / 47,
    ])
    const denseRevolve = parseRecipe({
      version: 2,
      name: 'Dense Rotating Louver Drum',
      description: '8 partial-revolve slats with 48 profile points.',
      parameters: baseParams,
      slots: baseSlots,
      parts: [
        {
          id: 'stand',
          label: 'Stand',
          count: 1,
          shapes: [box('foot', [0.2, 0.02, 0.2], [0, 0.01, 0])],
        },
        {
          id: 'drum',
          label: 'Drum',
          count: 8,
          shapes: [
            {
              id: 'slat',
              primitive: 'revolve',
              slot: 'front',
              position: [0.2, 0.2, 0],
              segments: 8,
              arc: Math.PI,
              profile: denseProfile,
            },
          ],
        },
      ],
      joints: [
        {
          child: 'drum',
          kind: 'continuous',
          origin: [0, 0.6, 0],
          axis: [0, 1, 0],
          speed: 1,
        },
      ],
      constraints: [],
    })
    const evalDense = evaluateRecipe(denseRevolve)
    expect(sweptEvaluationBoundsAtYaw(evalDense, Math.PI / 5)).not.toBeNull()

    // Audit Phase 3: sweptPointsBounds propagates NaN on non-finite axis or infinite travel,
    // and shapeBoundsAtYaw / shapeReachPoints stay conservative on NaN segments and hollow arcs.
    const nanAxisSweep = sweptPointsBounds([[1, 0, 0]], [0, 0, 0], [Number.NaN, 1, 0], 0, 1)
    expect(nanAxisSweep.min.every(Number.isNaN)).toBe(true)
    const infTravelSweep = sweptPointsBounds(
      [[1, 0, 0]],
      [0, 0, 0],
      [0, 1, 0],
      Number.NEGATIVE_INFINITY,
      0,
    )
    expect(infTravelSweep.min.every(Number.isNaN)).toBe(true)

    const hollowLowSeg = shapeBoundsAtYaw(
      {
        id: 'hollow_arc',
        partId: 'p',
        primitive: 'cylinder',
        slot: 'front',
        position: [0, 0.5, 0],
        rotation: [0, 0, Math.PI / 2],
        size: [2, 0.2, 2],
        radius: 0,
        topScale: 1,
        segments: 4,
        arc: 1.9 * Math.PI,
        inner: 0.5,
      },
      Math.PI / 7,
    )
    expect(hollowLowSeg.min[1]).toBeLessThanOrEqual(-0.5)
    expect(hollowLowSeg.max[1]).toBeGreaterThanOrEqual(1.5)
    const nanSegBounds = shapeBoundsAtYaw(
      {
        id: 'nan_seg_arc',
        partId: 'p',
        primitive: 'cylinder',
        slot: 'front',
        position: [0, 0.5, 0],
        rotation: [0, 0, 0],
        size: [1, 1, 1],
        radius: 0,
        topScale: 1,
        segments: Number.NaN,
        arc: Math.PI,
      },
      0,
    )
    expect(nanSegBounds.max[0]).toBeGreaterThanOrEqual(0.5 - 1e-12)
    const nanInnerBounds = shapeBoundsAtYaw(
      {
        id: 'nan_inner_arc',
        partId: 'p',
        primitive: 'cylinder',
        slot: 'front',
        position: [0, 0.5, 0],
        rotation: [0, 0, 0],
        size: [1, 1, 1],
        radius: 0,
        topScale: 1,
        segments: 12,
        arc: Math.PI,
        open: true,
        inner: Number.NaN,
      },
      Math.PI / 6,
    )
    expect(nanInnerBounds.min.every(Number.isNaN)).toBe(true)
  })

  test('roundedBox ceiling shade uses bevelled rendered vertices (0.4497 m) rather than sharp box corners (0.4828 m)', () => {
    const level = LevelNode_like()
    const ceiling = {
      object: 'node' as const,
      id: 'ceiling_shade_test',
      type: 'ceiling' as const,
      parentId: level.id,
      visible: true,
      metadata: {},
      children: [] as string[],
      holes: [] as [number, number][][],
      polygon: [
        [-2, -2],
        [2, -2],
        [2, 2],
        [-2, 2],
      ] as [number, number][],
    }
    const base = {
      name: 'Rounded ceiling shade',
      description: '0.40 m rounded cube hinging 1.7 rad under a 0.482 m canopy.',
      mounting: { attachTo: 'ceiling' as const, reference: 'mount' },
      parameters: [
        { id: 'u', label: 'U', default: 1, min: 1, max: 1, step: 1, unit: 'count' as const },
      ],
      constraints: [],
      slots: [{ id: 'body', label: 'Body', finish: 'metal' as const, color: '#ffffff' }],
      surfaces: [
        {
          id: 'mount',
          label: 'Mount',
          position: [0, 0.482, 0] as [number, number, number],
          size: [0.2, 0.2] as [number, number],
        },
      ],
    }
    const v1Rounded = parseRecipe({
      ...base,
      version: 1,
      parts: [
        {
          id: 'canopy',
          label: 'Canopy',
          count: 1,
          shapes: [
            {
              id: 'cap',
              primitive: 'cylinder',
              slot: 'body',
              size: [0.2, 0.02, 0.2],
              position: [0, 0.472, 0],
            },
          ],
        },
        {
          id: 'shade',
          label: 'Shade',
          count: 1,
          motion: { kind: 'hinge', axis: 'x', pivot: [0, 0.2, 0], angle: 1.7 },
          shapes: [
            {
              id: 'cube',
              primitive: 'roundedBox',
              slot: 'body',
              size: [0.4, 0.4, 0.4],
              radius: 0.08,
              position: [0, 0.2, 0],
            },
          ],
        },
      ],
    })
    const v2Rounded = parseRecipe({
      ...base,
      version: 2,
      parts: [
        {
          id: 'canopy',
          label: 'Canopy',
          count: 1,
          shapes: [
            {
              id: 'cap',
              primitive: 'cylinder',
              slot: 'body',
              size: [0.2, 0.02, 0.2],
              position: [0, 0.472, 0],
            },
          ],
        },
        {
          id: 'shade',
          label: 'Shade',
          count: 1,
          shapes: [
            {
              id: 'cube',
              primitive: 'roundedBox',
              slot: 'body',
              size: [0.4, 0.4, 0.4],
              radius: 0.08,
              position: [0, 0.2, 0],
            },
          ],
        },
      ],
      joints: [
        { child: 'shade', kind: 'revolute', origin: [0, 0.2, 0], axis: [1, 0, 0], open: 1.7 },
      ],
    })

    for (const [idx, recipe] of [v1Rounded, v2Rounded].entries()) {
      const evaluated = evaluateRecipe(recipe)
      // 0.20 - (0.12 * sqrt(2) + 0.08) = -0.0497056; top of shade reaches +0.4497056 < 0.482 canopy.
      expect(evaluated.reach?.min[1]).toBeCloseTo(0.2 - (0.12 * Math.SQRT2 + 0.08), 5)
      expect(evaluated.reach?.max[1]).toBeCloseTo(0.482, 6)
      const swept = sweptEvaluationBoundsAtYaw(evaluated, 0)
      expect(swept?.max[2]).toBeCloseTo(0.12 * Math.SQRT2 + 0.08, 5)
      const node = ProceduralItemNode.parse({
        id: `procedural-item_rounded_shade_${idx}`,
        parentId: ceiling.id,
        position: [0, 0, 0],
        recipe,
      })
      expect(() =>
        validateProceduralRelations(node, {
          [level.id]: level as never,
          [ceiling.id]: ceiling as never,
          [node.id]: node,
        }),
      ).not.toThrow()
    }

    // Control: a sharp 0.40 m box reaches 0.48284 m > 0.482 m canopy and is still rejected.
    const v1Sharp = parseRecipe({
      ...base,
      version: 1,
      parts: [
        {
          id: 'canopy',
          label: 'Canopy',
          count: 1,
          shapes: [
            {
              id: 'cap',
              primitive: 'cylinder',
              slot: 'body',
              size: [0.2, 0.02, 0.2],
              position: [0, 0.472, 0],
            },
          ],
        },
        {
          id: 'shade',
          label: 'Shade',
          count: 1,
          motion: { kind: 'hinge', axis: 'x', pivot: [0, 0.2, 0], angle: 1.7 },
          shapes: [
            {
              id: 'cube',
              primitive: 'box',
              slot: 'body',
              size: [0.4, 0.4, 0.4],
              position: [0, 0.2, 0],
            },
          ],
        },
      ],
    })
    const sharpNode = ProceduralItemNode.parse({
      id: 'procedural-item_sharp_shade',
      parentId: ceiling.id,
      position: [0, 0, 0],
      recipe: v1Sharp,
    })
    expect(() =>
      validateProceduralRelations(sharpNode, {
        [level.id]: level as never,
        [ceiling.id]: ceiling as never,
        [sharpNode.id]: sharpNode,
      }),
    ).toThrow('The hanging design must fit below the ceiling within the level height')
  })

  test('continuous joint rest validation, wall-side reach, disjoint ceiling cuts, mid-arc hinge plunge, prototype-safe attachments, and UTF-8 recipe size caps hold', () => {
    // Blocker 4: Continuous joints accept declared `rest` values and bake `rest` into the rest pose,
    // while still rejecting `open`, `range`, or timing fields.
    const makeContinuousWithRest = (rest: number, extra: Record<string, unknown> = {}) => ({
      version: 2 as const,
      name: 'Continuous with rest',
      description: 'Saved rest angle on continuous joint.',
      classification: { category: 'lighting', functionTags: ['light'], tags: ['fan'] },
      parameters: [{ id: 'u', label: 'U', default: 1, min: 1, max: 1, step: 1, unit: 'count' }],
      constraints: [],
      slots: [{ id: 'body', label: 'Body', finish: 'metal', color: '#888888' }],
      parts: [
        {
          id: 'hub',
          label: 'Hub',
          count: 1,
          shapes: [box('h', [0.1, 0.56, 0.1], [0, 0.28, 0], 'body')],
        },
        {
          id: 'blade',
          label: 'Blade',
          parent: 'hub',
          count: 1,
          shapes: [box('b', [0.06, 0.04, 0.06], [0.1, 0.28, 0], 'body')],
        },
      ],
      joints: [
        {
          child: 'blade',
          kind: 'continuous' as const,
          origin: [0, 0.28, 0],
          axis: [0, 1, 0],
          speed: 4,
          rest,
          ...extra,
        },
      ],
    })
    const evalRest0 = evaluateRecipe(parseRecipe(makeContinuousWithRest(0)))
    expect(evalRest0.shapes[1]!.position[0]).toBeCloseTo(0.1, 6)
    expect(evalRest0.shapes[1]!.position[1]).toBeCloseTo(0.28, 6)
    expect(evalRest0.shapes[1]!.position[2]).toBeCloseTo(0, 6)

    const evalRestQuarter = evaluateRecipe(parseRecipe(makeContinuousWithRest(Math.PI / 2)))
    expect(evalRestQuarter.shapes[1]!.position[0]).toBeCloseTo(0, 6)
    expect(evalRestQuarter.shapes[1]!.position[1]).toBeCloseTo(0.28, 6)
    expect(evalRestQuarter.shapes[1]!.position[2]).toBeCloseTo(-0.1, 6)

    expect(() => parseRecipe(makeContinuousWithRest(0, { open: 0.5 }))).toThrow(
      /Continuous joint blade/,
    )

    const capReach = jointReach(
      [
        {
          id: 'spin_1',
          partId: 'rotor',
          kind: 'spin',
          axis: 'y',
          pivot: [0, 0, 0],
          amount: 2 * Math.PI,
          delay: 0,
          duration: 0,
          easing: 'linear',
        },
      ],
      [
        {
          id: 'cyl_1',
          partId: 'rotor',
          primitive: 'cylinder',
          slot: 'body',
          size: [0.4, 0.2, 0.4],
          position: [0.3, 0.1, 0],
          rotation: [0, 0, 0],
          radius: 0,
          topScale: undefined as unknown as number,
          motionGroup: 'spin_1',
        },
      ],
      shapeBounds,
    )
    expect(capReach[0]?.bounds.max[0]).toBeCloseTo(0.5, 6)
    expect(
      shapeBoundsAtYaw(
        {
          id: 'cyl_omit_topscale',
          partId: 'rotor',
          primitive: 'cylinder',
          slot: 'body',
          size: [0.4, 0.2, 0.4],
          position: [0.3, 0.1, 0],
          rotation: [0, 0, 0],
          radius: 0,
          topScale: undefined as unknown as number,
        },
        0.3,
      ).max[0],
    ).toBeGreaterThan(0.45)

    // B6 & C3: Prototype keys (`constructor`) in nodeLevelFrame do not collide with `attachments: {}`,
    // and planOnly roofSurfaceFrame skips vertical roof surface evaluation.
    const hostProc = ProceduralItemNode.parse({
      id: 'procedural-item_proto_host',
      parentId: 'level_shade_test',
      position: [1, 0, 2],
      recipe: parseRecipe(cabinetJson),
      attachments: {},
    })
    const protoChild = {
      object: 'node' as const,
      id: 'constructor',
      type: 'item' as const,
      parentId: hostProc.id,
      visible: true,
      metadata: {},
      position: [0.1, 0.5, 0.2] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number],
      scale: [1, 1, 1] as [number, number, number],
      asset: {
        id: 'mug',
        name: 'Mug',
        category: 'decor',
        thumbnail: '',
        src: 'asset://mug',
        dimensions: [0.1, 0.1, 0.1] as [number, number, number],
      },
    }
    const protoNodes = {
      level_shade_test: LevelNode_like(),
      [hostProc.id]: hostProc,
      constructor: protoChild,
    }
    expect(() => nodeLevelFrame('constructor', protoNodes as never)).not.toThrow()
    expect(nodeLevelFrame('constructor', protoNodes as never).position[0]).toBeCloseTo(1.1, 6)

    const roofSeg = {
      object: 'node' as const,
      id: 'rseg_plan',
      type: 'roof-segment' as const,
      parentId: 'level_shade_test',
      visible: true,
      metadata: {},
      position: [0, 2.5, 0] as [number, number, number],
      rotation: 0,
      roofType: 'shed' as const,
      width: 4,
      depth: 4,
      wallHeight: 0.5,
      roofHeight: 1.5,
      wallThickness: 0.1,
      deckThickness: 0.1,
      overhang: 0.2,
      shingleThickness: 0.05,
    }
    const solarPanel = {
      object: 'node' as const,
      id: 'solarpanel_plan',
      type: 'solar-panel' as const,
      parentId: roofSeg.id,
      visible: true,
      metadata: {},
      position: [0.5, 9.9, -0.5] as [number, number, number],
      rotation: 0,
      width: 1,
      depth: 1.6,
      thickness: 0.04,
    }
    const roofNodes = {
      level_shade_test: LevelNode_like(),
      [roofSeg.id]: roofSeg,
      [solarPanel.id]: solarPanel,
    }
    const planRoofFrame = nodeLevelFrame(solarPanel.id, roofNodes as never, new Set(), {
      planOnly: true,
    })
    const fullRoofFrame = nodeLevelFrame(solarPanel.id, roofNodes as never, new Set(), {
      planOnly: false,
    })
    expect(planRoofFrame.position).toEqual([0.5, 2.5, -0.5])
    expect(fullRoofFrame.position[1]).toBeGreaterThan(2.5)

    // B7: Wall-side moving cabinet populates `evaluation.reach` across forward door swing.
    const wallCabinet = parseRecipe({
      version: 2,
      name: 'Wall Medicine Cabinet',
      description: 'Wall-mounted cabinet with hinged door.',
      classification: { category: 'storage', functionTags: ['cabinet'], tags: ['wall'] },
      mounting: { attachTo: 'wall-side', reference: 'back' },
      surfaces: [
        {
          id: 'back',
          label: 'Back',
          position: [0, 0.3, -0.1],
          rotation: [-Math.PI / 2, 0, 0],
          size: [0.4, 0.6],
        },
      ],
      parameters: [{ id: 'u', label: 'U', default: 1, min: 1, max: 1, step: 1, unit: 'count' }],
      constraints: [],
      slots: [{ id: 'wood', label: 'Wood', finish: 'wood', color: '#8b5a2b' }],
      parts: [
        {
          id: 'box',
          label: 'Box',
          count: 1,
          shapes: [box('carcass', [0.4, 0.6, 0.2], [0, 0.3, 0], 'wood')],
        },
        {
          id: 'door',
          label: 'Door',
          parent: 'box',
          count: 1,
          shapes: [box('leaf', [0.4, 0.6, 0.02], [0, 0.3, 0.11], 'wood')],
        },
      ],
      joints: [
        {
          child: 'door',
          kind: 'revolute',
          origin: [-0.2, 0.3, 0.1],
          axis: [0, 1, 0],
          open: -Math.PI / 2,
        },
      ],
    })
    const evalWallCab = evaluateRecipe(wallCabinet)
    expect(evalWallCab.reach).toBeDefined()
    expect(evalWallCab.reach!.max[2]).toBeGreaterThan(0.45)

    // B7: Direct evaluateRecipe call with two disjoint ceiling cuts rejects a moving bar spanning both cuts.
    const baseCeilingCut = parseRecipe({
      version: 2,
      name: 'Disjoint Cut Spanning Bar',
      description: 'Moving bar spanning two separate ceiling cuts.',
      classification: { category: 'lighting', functionTags: ['light'], tags: ['ceiling'] },
      mounting: { attachTo: 'ceiling', reference: 'mount' },
      cuts: [{ shape: 'rect', center: [-0.2, 0], size: [0.1, 0.1] }],
      surfaces: [{ id: 'mount', label: 'Mount', position: [0, 0.2, 0], size: [0.6, 0.2] }],
      parameters: [{ id: 'u', label: 'U', default: 1, min: 1, max: 1, step: 1, unit: 'count' }],
      constraints: [],
      slots: [{ id: 'metal', label: 'Metal', finish: 'metal', color: '#cccccc' }],
      parts: [
        {
          id: 'trim',
          label: 'Trim',
          count: 1,
          shapes: [box('t', [0.6, 0.02, 0.2], [0, 0.19, 0], 'metal')],
        },
        {
          id: 'bar',
          label: 'Bar',
          count: 1,
          motion: { kind: 'slide', axis: 'y', distance: 0.05 },
          shapes: [
            {
              id: 'left_post',
              primitive: 'box',
              slot: 'metal',
              size: [0.05, 0.04, 0.04],
              position: [-0.2, 0.17, 0],
            },
          ],
        },
      ],
    })
    const twoHoleBar: Recipe = {
      ...baseCeilingCut,
      cuts: [
        { shape: 'rect', center: [-0.2, 0], size: [0.1, 0.1] },
        { shape: 'rect', center: [0.2, 0], size: [0.1, 0.1] },
      ],
      parts: [
        baseCeilingCut.parts[0]!,
        {
          ...baseCeilingCut.parts[1]!,
          shapes: [
            {
              ...baseCeilingCut.parts[1]!.shapes[0]!,
              size: [0.42, 0.04, 0.04],
              position: [0, 0.17, 0],
            },
          ],
        },
      ],
    }
    expect(() => evaluateRecipe(twoHoleBar)).toThrow(/rises above the ceiling reference/)

    // A hinged bar whose rising tip enters the cut while its lower tail crosses the ceiling outside the cut is rejected.
    expect(() =>
      parseRecipe({
        ...baseCeilingCut,
        cuts: [{ shape: 'rect', center: [0, 0], size: [0.2, 0.2] }],
        parts: [
          baseCeilingCut.parts[0]!,
          {
            id: 'arm',
            label: 'Arm',
            count: 1,
            motion: { kind: 'hinge', axis: 'x', pivot: [0, 0.19, 0], angle: 0.4 },
            shapes: [
              {
                id: 'bar_slice',
                primitive: 'box',
                slot: 'metal',
                size: [0.02, 0.02, 0.3],
                position: [0, 0.18, -0.08],
              },
            ],
          },
        ],
      }),
    ).toThrow(/rises above the ceiling reference/)

    // A moving part wider than its cut below the ceiling is allowed when only its narrow upper tip rises into the cut.
    expect(() =>
      parseRecipe({
        ...baseCeilingCut,
        cuts: [{ shape: 'rect', center: [0, 0], size: [0.2, 0.2] }],
        parts: [
          baseCeilingCut.parts[0]!,
          {
            id: 'baffle',
            label: 'Tapered Baffle',
            count: 1,
            motion: { kind: 'slide', axis: 'y', distance: 0.05 },
            shapes: [
              {
                id: 'cone',
                primitive: 'cylinder',
                slot: 'metal',
                size: [0.36, 0.12, 0.36],
                topScale: 0.3,
                position: [0, 0.12, 0],
              },
            ],
          },
        ],
      }),
    ).not.toThrow()

    // A hinged arm wider than the cut whose lower tail stays below y_ref while only the narrow rising tip enters the cut is also accepted.
    expect(() =>
      parseRecipe({
        ...baseCeilingCut,
        cuts: [{ shape: 'rect', center: [0, 0], size: [0.2, 0.2] }],
        parts: [
          baseCeilingCut.parts[0]!,
          {
            id: 'hinged_tip',
            label: 'Hinged Tip',
            count: 1,
            motion: { kind: 'hinge', axis: 'x', pivot: [0, 0.19, 0], angle: -0.3 },
            shapes: [
              {
                id: 'arm_beam',
                primitive: 'box',
                slot: 'metal',
                size: [0.04, 0.02, 0.26],
                position: [0, 0.175, -0.05],
              },
            ],
          },
        ],
      }),
    ).not.toThrow()

    // A non-convex revolve hourglass wider than the cut below the ceiling whose concave neck slices at y_ref=0.20
    // (where a convex chord from r=0.25 at y=0.04 to r=0.08 at y=0.26 would interpolate r=0.126 > 0.10) is accepted,
    // while widening the upper collar past the cut radius (r=0.11 > 0.10) is rejected.
    const makeHourglassRecipe = (collarRadius: number) => ({
      ...baseCeilingCut,
      cuts: [{ shape: 'circle' as const, center: [0, 0] as [number, number], diameter: 0.2 }],
      parts: [
        baseCeilingCut.parts[0]!,
        {
          id: 'hourglass',
          label: 'Hourglass Baffle',
          count: 1,
          motion: { kind: 'slide' as const, axis: 'y' as const, distance: 0.08 },
          shapes: [
            {
              id: 'shade',
              primitive: 'revolve' as const,
              slot: 'metal',
              position: [0, -0.04, 0] as [number, number, number],
              profile: [
                [0.25, 0] as [number, number],
                [0.05, 0.16] as [number, number],
                [collarRadius, 0.22] as [number, number],
              ],
            },
          ],
        },
      ],
    })
    expect(() => parseRecipe(makeHourglassRecipe(0.08))).not.toThrow()
    expect(() => parseRecipe(makeHourglassRecipe(0.11))).toThrow(
      /rises above the ceiling reference/,
    )

    // A moving ellipsoid dome whose cap above y_ref=0.20 exceeds the circular cut is rejected, while a narrow cap fits.
    const makeEllipsoidDomeRecipe = (width: number) => ({
      ...baseCeilingCut,
      cuts: [{ shape: 'circle' as const, center: [0, 0] as [number, number], diameter: 0.2 }],
      parts: [
        baseCeilingCut.parts[0]!,
        {
          id: 'dome',
          label: 'Ellipsoid Dome',
          count: 1,
          motion: { kind: 'slide' as const, axis: 'y' as const, distance: 0.022 },
          shapes: [
            {
              id: 'lens_dome',
              primitive: 'ellipsoid' as const,
              slot: 'metal',
              size: [width, 0.2, width] as [number, number, number],
              position: [0, 0.08, 0] as [number, number, number],
            },
          ],
        },
      ],
    })
    expect(() => parseRecipe(makeEllipsoidDomeRecipe(2.2))).toThrow(
      /rises above the ceiling reference/,
    )
    expect(() => parseRecipe(makeEllipsoidDomeRecipe(0.16))).not.toThrow()

    // Inter-step ceiling excursion: a spinning part that rises inside the cut at t=0 (sawAbove=true)
    // and peaks above y_ref outside the cut strictly between 32-step samples is still rejected.
    const midStepAngle = Math.PI / 32
    expect(() =>
      parseRecipe({
        ...baseCeilingCut,
        cuts: [{ shape: 'rect', center: [0, 0], size: [0.1, 0.1] }],
        parts: [
          baseCeilingCut.parts[0]!,
          {
            id: 'needle_and_wing',
            label: 'Needle And Wing',
            count: 1,
            motion: { kind: 'spin', axis: 'z', pivot: [0.25, 0.1, 0], radiansPerSecond: 1 },
            shapes: [
              {
                id: 'center_pin',
                primitive: 'box',
                slot: 'metal',
                size: [0.02, 0.02, 0.02],
                position: [0, 0.195, 0],
              },
              {
                id: 'wing_tip',
                primitive: 'box',
                slot: 'metal',
                size: [0.01, 0.004, 0.01],
                position: [
                  0.25 + 0.1003 * Math.sin(midStepAngle),
                  0.1 + 0.1003 * Math.cos(midStepAngle),
                  0,
                ],
              },
            ],
          },
        ],
      }),
    ).toThrow(/rises above the ceiling reference/)

    // Undefined radius on roundedBox in shapeReachPoints defaults to 0 instead of returning NaN,
    // and nested round child envelopes under a spinning parent keep exact 0.5 m radius at yaw=0 and yaw=pi.
    const undefRadiusPts = shapeReachPoints({
      id: 'rb_undef_r',
      partId: 'p',
      primitive: 'roundedBox',
      slot: 'wood',
      size: [1, 1, 1],
      position: [0, 0.5, 0],
      rotation: [0, 0.3, 0],
      radius: undefined as unknown as number,
      topScale: 1,
    })
    expect(undefRadiusPts.every((pt) => pt.every(Number.isFinite))).toBe(true)

    const nestedRoundMotions = [
      {
        id: 'turntable',
        partId: 'turntable',
        kind: 'spin' as const,
        axis: 'y' as const,
        pivot: [0, 0, 0] as [number, number, number],
        amount: 1,
        delay: 0,
        duration: 0,
        easing: 'linear' as const,
      },
      {
        id: 'roller',
        partId: 'roller',
        parent: 'turntable',
        kind: 'spin' as const,
        axis: 'y' as const,
        pivot: [0, 0, 0] as [number, number, number],
        amount: 1,
        delay: 0,
        duration: 0,
        easing: 'linear' as const,
      },
    ]
    const nestedRoundShapes = [
      {
        id: 'roller_cyl',
        partId: 'roller',
        motionGroup: 'roller',
        primitive: 'cylinder' as const,
        slot: 'metal',
        size: [1, 0.1, 1] as [number, number, number],
        position: [0, 0.05, 0] as [number, number, number],
        rotation: [0, 0, 0] as [number, number, number],
        radius: 0,
        topScale: 1,
      },
    ]
    const reachDefault = jointReach(nestedRoundMotions, nestedRoundShapes, shapeBounds)[0]!.bounds
    const reachYaw0 = jointReach(nestedRoundMotions, nestedRoundShapes, shapeBounds, { yaw: 0 })[0]!
      .bounds
    const reachYawPi = jointReach(nestedRoundMotions, nestedRoundShapes, shapeBounds, {
      yaw: Math.PI,
    })[0]!.bounds
    expect(reachDefault.max[0]).toBeCloseTo(0.5, 2)
    expect(reachYaw0.max[0]).toBeCloseTo(reachDefault.max[0], 6)
    expect(reachYaw0.max[0]).toBeCloseTo(reachYawPi.max[0], 6)

    // O5: Flat hinge plunging below y=0 mid-arc between 8-step discrete samples (at theta = 9*pi/16) is rejected.
    const alpha = Math.PI / 16
    expect(() =>
      parseRecipe({
        version: 1,
        name: 'Mid-Arc Floor Plunge',
        description: 'Corner dips 5 mm below y=0 strictly between step 4/8 and 5/8.',
        classification: { category: 'furniture', functionTags: ['table'], tags: ['fold'] },
        parameters: [{ id: 'u', label: 'U', default: 1, min: 1, max: 1, step: 1, unit: 'count' }],
        constraints: [],
        slots: [{ id: 'wood', label: 'Wood', finish: 'wood', color: '#8b5a2b' }],
        parts: [
          {
            id: 'leaf',
            label: 'Leaf',
            count: 1,
            motion: { kind: 'hinge', axis: 'x', pivot: [0, 0.495, 0], angle: Math.PI },
            shapes: [
              {
                id: 'panel',
                primitive: 'box',
                slot: 'wood',
                size: [0.1, 0.01, 0.01],
                position: [0, 0.495 + 0.495 * Math.sin(alpha), 0.495 * Math.cos(alpha)],
              },
            ],
          },
        ],
      }),
    ).toThrow(/extends below the floor/)

    // O5 & C3: NaN radius on roundedBox propagates NaN (sweptEvaluationBoundsAtYaw -> null),
    // negative cylinder arc bounds both sides, sweepRecipe tolerates step=0, and parseRecipe caps UTF-8 bytes.
    const nanRoundedShape = {
      id: 'rb_nan',
      partId: 'p',
      primitive: 'roundedBox' as const,
      slot: 'wood',
      size: [1, 1, 1] as [number, number, number],
      position: [0, 0.5, 0] as [number, number, number],
      rotation: [0, 0.3, 0] as [number, number, number],
      radius: Number.NaN,
      topScale: 1,
    }
    expect(Number.isNaN(shapeBounds(nanRoundedShape).min[0])).toBe(true)
    expect(Number.isNaN(shapeReachPoints(nanRoundedShape)[0]![0])).toBe(true)
    expect(
      sweptEvaluationBoundsAtYaw({
        min: [-0.5, 0, -0.5],
        max: [0.5, 1, 0.5],
        dimensions: [1, 1, 1],
        shapes: [nanRoundedShape],
        motions: [],
      }),
    ).toBeNull()

    const negArcBounds = shapeBoundsAtYaw(
      {
        id: 'cyl_neg_arc',
        partId: 'p',
        primitive: 'cylinder',
        slot: 'wood',
        size: [2, 1, 2],
        position: [0, 0.5, 0],
        rotation: [0, 0, 0],
        radius: 0,
        topScale: 1,
        arc: -Math.PI / 2,
      },
      0,
    )
    expect(negArcBounds.min[0]).toBeLessThanOrEqual(-1)

    const zeroStepSweep = sweepRecipe({
      ...wallCabinet,
      parameters: [{ id: 'u', label: 'U', default: 1, min: 1, max: 1, step: 0, unit: 'm' }],
    })
    expect(zeroStepSweep.every((entry) => entry.valid)).toBe(true)

    // Blocker 3: 0.40 m sphere centred at Y = 0.28 on a flat 0.8*pi X-hinge stays >= 80 mm above y = 0.
    const makeHingedSphere = (centerY: number) => ({
      version: 1 as const,
      name: 'Hinged Sphere',
      description: 'Sphere rotating about its own centre above the floor.',
      classification: { category: 'decor', functionTags: ['globe'], tags: ['sphere'] },
      parameters: [{ id: 'u', label: 'U', default: 1, min: 1, max: 1, step: 1, unit: 'count' }],
      constraints: [],
      slots: [{ id: 'wood', label: 'Wood', finish: 'wood', color: '#8b5a2b' }],
      parts: [
        {
          id: 'base_stand',
          label: 'Stand',
          count: 1,
          shapes: [box('stand', [0.1, 0.04, 0.1], [0, 0.02, 0], 'wood')],
        },
        {
          id: 'globe',
          label: 'Globe',
          count: 1,
          motion: { kind: 'hinge', axis: 'x', pivot: [0, centerY, 0], angle: 0.8 * Math.PI },
          shapes: [
            {
              id: 'orb',
              primitive: 'ellipsoid',
              slot: 'wood',
              size: [0.4, 0.4, 0.4],
              position: [0, centerY, 0],
            },
          ],
        },
      ],
    })
    const evaluatedSphere = evaluateRecipe(parseRecipe(makeHingedSphere(0.28)))
    expect(evaluatedSphere.reach!.min[1]).toBeGreaterThanOrEqual(0)
    expect(() => parseRecipe(makeHingedSphere(0.18))).toThrow(/extends below the floor/)

    // P2: Legacy v1 recipes measure JSON UTF-16 code units (<= 131,072) for backward compatibility,
    // while v2 recipes enforce the 24 KiB UTF-8 byte cap.
    const makeDenseLocalizedV1 = (
      partCount: number,
      shapesPerPart: number,
      surfaceCount: number,
    ) => ({
      version: 1,
      name: 'あ'.repeat(60),
      description: 'あ'.repeat(580),
      classification: { category: 'decor', functionTags: ['art'], tags: ['utf16'] },
      parameters: Array.from({ length: 16 }, (_, idx) => ({
        id: `param_identifier_number_${String(idx).padStart(2, '0')}`,
        label: 'あ'.repeat(60),
        default: 1,
        min: 1,
        max: 1,
        step: 1,
        unit: 'count' as const,
      })),
      constraints: Array.from({ length: 24 }, () => ({
        left: 'param_identifier_number_00',
        relation: 'lte' as const,
        right: 2,
        message: 'あ'.repeat(120),
      })),
      slots: Array.from({ length: 8 }, (_, idx) => ({
        id: `slot_identifier_number_${idx}`,
        label: 'あ'.repeat(60),
        finish: 'wood' as const,
        color: '#8b5a2b',
      })),
      surfaces: Array.from({ length: surfaceCount }, (_, idx) => ({
        id: `surface_identifier_num_${String(idx).padStart(2, '0')}`,
        label: 'あ'.repeat(60),
        position: [0, 0.2, 0],
        size: [0.2, 0.2],
      })),
      parts: Array.from({ length: partCount }, (_, pIdx) => ({
        id: `part_identifier_num_${String(pIdx).padStart(2, '0')}`,
        label: 'あ'.repeat(60),
        count: 1,
        shapes: Array.from({ length: shapesPerPart }, (_, sIdx) => ({
          id: `box_shape_${'x'.repeat(28)}_${String(pIdx).padStart(2, '0')}_${String(sIdx).padStart(2, '0')}`,
          primitive: 'box' as const,
          slot: 'slot_identifier_number_0',
          size: [
            { op: 'add' as const, args: ['param_identifier_number_00', -0.8] },
            { op: 'add' as const, args: ['param_identifier_number_01', -0.8] },
            { op: 'add' as const, args: ['param_identifier_number_02', -0.8] },
          ],
          position: [
            { op: 'add' as const, args: ['param_identifier_number_03', -1] },
            { op: 'add' as const, args: ['param_identifier_number_04', -0.9] },
            { op: 'add' as const, args: ['param_identifier_number_05', -1] },
          ],
          rotation: [0, 0, 0],
        })),
      })),
    })
    const localizedV1 = makeDenseLocalizedV1(14, 16, 24)
    const v1CodeUnits = JSON.stringify(localizedV1).length
    const v1Utf8Bytes = new TextEncoder().encode(JSON.stringify(localizedV1)).length
    expect(v1CodeUnits).toBeLessThanOrEqual(131_072)
    expect(v1Utf8Bytes).toBeGreaterThan(131_072)
    expect(() => parseRecipe(localizedV1)).not.toThrow()

    expect(() =>
      parseRecipe({
        ...localizedV1,
        description: 'a'.repeat(132_000),
      }),
    ).toThrow('Recipe is too large')

    const oversizedUtf8V2 = {
      ...makeDenseLocalizedV1(2, 6, 12),
      version: 2,
    }
    expect(JSON.stringify(oversizedUtf8V2).length).toBeLessThanOrEqual(24_576)
    expect(new TextEncoder().encode(JSON.stringify(oversizedUtf8V2)).length).toBeGreaterThan(24_576)
    expect(() => parseRecipe(oversizedUtf8V2)).toThrow(/under 24 KiB/)

    // Huge finite axis vectors normalize without Math.hypot Infinity overflow in sweptPointsBounds & sweptEllipsoidBounds
    const unitDiag: [number, number, number] = [Math.SQRT1_2, Math.SQRT1_2, 0]
    const hugeDiag: [number, number, number] = [1.5e308, 1.5e308, 0]
    const expectedPts = sweptPointsBounds([[0, 0, 1]], [0, 0, 0], unitDiag, 0, Math.PI / 2)
    const hugePts = sweptPointsBounds([[0, 0, 1]], [0, 0, 0], hugeDiag, 0, Math.PI / 2)
    expect(hugePts.min[0]).toBeCloseTo(expectedPts.min[0], 9)
    expect(hugePts.max[1]).toBeCloseTo(expectedPts.max[1], 9)
    const semiAxes: [[number, number, number], [number, number, number], [number, number, number]] =
      [
        [0.2, 0, 0],
        [0, 0.3, 0],
        [0, 0, 0.4],
      ]
    const expectedEl = sweptEllipsoidBounds(
      [1, 0, 0],
      semiAxes,
      'hinge',
      [0, 0, 0],
      unitDiag,
      0,
      Math.PI / 2,
    )
    const hugeEl = sweptEllipsoidBounds(
      [1, 0, 0],
      semiAxes,
      'hinge',
      [0, 0, 0],
      hugeDiag,
      0,
      Math.PI / 2,
    )
    expect(hugeEl.min[2]).toBeCloseTo(expectedEl.min[2], 9)
    expect(hugeEl.max[2]).toBeCloseTo(expectedEl.max[2], 9)

    // Inherited prototype properties on `values` do not shadow parameter `p.default`
    const protoParamRecipe = parseRecipe({
      version: 1,
      name: 'Proto Param',
      description: 'Inherited parameter key.',
      classification: { category: 'furniture', functionTags: ['box'], tags: ['test'] },
      parameters: [
        { id: 'width', label: 'Width', default: 0.5, min: 0.2, max: 1.0, step: 0.1, unit: 'm' },
      ],
      constraints: [],
      slots: [{ id: 'wood', label: 'Wood', finish: 'wood', color: '#886644' }],
      parts: [
        {
          id: 'body',
          label: 'Body',
          count: 1,
          shapes: [
            {
              id: 'b',
              primitive: 'box',
              slot: 'wood',
              size: ['width', 0.4, 0.4],
              position: [0, 0.2, 0],
            },
          ],
        },
      ],
    })
    const inheritedValues = Object.create({ width: 'poisoned' }) as Record<string, number>
    expect(evaluateRecipe(protoParamRecipe, inheritedValues).dimensions[0]).toBeCloseTo(0.5, 9)
  })
})

function LevelNode_like() {
  return {
    object: 'node' as const,
    id: 'level_shade_test',
    type: 'level' as const,
    parentId: null,
    visible: true,
    metadata: {},
    name: 'G',
    level: 0,
    height: 3,
    children: ['ceiling_shade_test'],
  }
}
