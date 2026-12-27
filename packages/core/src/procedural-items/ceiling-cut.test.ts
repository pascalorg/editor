import { describe, expect, test } from 'bun:test'
import { CeilingNode } from '../schema/nodes/ceiling'
import { LevelNode } from '../schema/nodes/level'
import pendantJson from './__fixtures__/pendant_lamp.json'
import downlightJson from './__fixtures__/recessed_downlight.json'
import { radiatorRecipe, shelfRecipe } from './fixtures'
import { ProceduralItemNode } from './node'
import { proceduralCeilingHole, validateProceduralRelations } from './query'
import { evaluateRecipe, parseRecipe, type Recipe } from './recipe'

const downlight = () => structuredClone(downlightJson) as Recipe

describe('recipe ceiling cuts (version 2)', () => {
  test('a recessed design evaluates its cut ring around the mounting reference', () => {
    const evaluation = evaluateRecipe(parseRecipe(downlight()), { size: 0.16 })
    expect(evaluation.cuts).toHaveLength(1)
    const ring = evaluation.cuts[0]!.ring
    expect(ring).toHaveLength(4)
    for (const [x, z] of ring) {
      expect(Math.abs(x)).toBeCloseTo(0.08)
      expect(Math.abs(z)).toBeCloseTo(0.08)
    }
    // The can rises into the plenum above the reference; the trim stays below it.
    expect(evaluation.max[1]).toBeGreaterThan(0.01 + 0.1)
  })

  test('a circle cut is a closed 32-gon, offset and turned with the reference', () => {
    const recipe = downlight()
    recipe.cuts = [
      { shape: 'circle', diameter: { op: 'mul', args: ['size', 1.6] }, center: [0.01, 0] },
    ]
    recipe.surfaces![0]!.rotation = [0, Math.PI / 2, 0]
    const ring = evaluateRecipe(parseRecipe(recipe), { size: 0.2 }).cuts[0]!.ring
    expect(ring).toHaveLength(32)
    const center = ring.reduce((sum, [x, z]) => [sum[0] + x / 32, sum[1] + z / 32], [0, 0])
    // The reference's local +x runs along design -z after a quarter turn about Y.
    expect(center[0]).toBeCloseTo(0)
    expect(center[1]).toBeCloseTo(-0.01)
    for (const [x, z] of ring) expect(Math.hypot(x - center[0], z - center[1])).toBeCloseTo(0.16)
  })

  test('only the part inside a cut may rise above the ceiling reference', () => {
    const recipe = downlight()
    recipe.cuts = [{ shape: 'rect', size: [{ op: 'sub', args: ['size', 0.02] }, 'size'] }]
    expect(() => parseRecipe(recipe)).toThrow('outside its cut')
    const flush = structuredClone(pendantJson) as Recipe
    flush.version = 2
    flush.surfaces![0]!.position[1] = 0.1
    expect(() => parseRecipe(flush)).toThrow('top of the design')
  })

  test('cuts are v2-only and need a ceiling mount', () => {
    expect(() => parseRecipe({ ...downlight(), version: 1 })).toThrow('version 2')
    const cuts = downlight().cuts
    expect(() => parseRecipe({ ...shelfRecipe, version: 2, cuts })).toThrow('ceiling')
    expect(() => parseRecipe({ ...radiatorRecipe, version: 2, cuts })).toThrow('ceiling')
  })

  test('v1 designs evaluate no cuts', () => {
    expect(evaluateRecipe(shelfRecipe).cuts).toEqual([])
    expect(evaluateRecipe(parseRecipe(structuredClone(pendantJson))).cuts).toEqual([])
  })

  test('a recessed design may sit in the plenum up to the level height', () => {
    const level = LevelNode.parse({ id: 'level_cut', height: 3 })
    const ceiling = CeilingNode.parse({
      id: 'ceiling_cut',
      parentId: level.id,
      height: 2.7,
      polygon: [
        [-2, -2],
        [2, -2],
        [2, 2],
        [-2, 2],
      ],
    })
    const node = ProceduralItemNode.parse({
      id: 'procedural-item_cut',
      recipe: downlight(),
      parentId: ceiling.id,
    })
    const nodes = { [level.id]: level, [ceiling.id]: ceiling, [node.id]: node }
    expect(() => validateProceduralRelations(node, nodes)).not.toThrow()
    const shallow = { ...nodes, [ceiling.id]: { ...ceiling, height: 2.95 } }
    expect(() => validateProceduralRelations(node, shallow)).toThrow('level height')
  })

  test('the hole follows the node onto its ceiling, turned with its yaw', () => {
    const recipe = downlight()
    recipe.cuts = [{ shape: 'rect', size: [{ op: 'mul', args: ['size', 1.5] }, 'size'] }]
    const node = ProceduralItemNode.parse({
      recipe,
      parentId: 'ceiling_hole',
      position: [1, 0, 2],
      rotation: [0, Math.PI / 2, 0],
    })
    const ring = proceduralCeilingHole(node)!
    expect(ring).toHaveLength(4)
    const xs = ring.map(([x]) => x),
      zs = ring.map(([, z]) => z)
    expect(Math.min(...xs)).toBeCloseTo(0.94)
    expect(Math.max(...xs)).toBeCloseTo(1.06)
    expect(Math.min(...zs)).toBeCloseTo(1.91)
    expect(Math.max(...zs)).toBeCloseTo(2.09)
    expect(
      proceduralCeilingHole({ ...node, recipe: parseRecipe(structuredClone(pendantJson)) }),
    ).toBe(null)
  })

  test('a round can fits a circle cut of its own diameter', () => {
    const recipe = downlight()
    recipe.cuts = [{ shape: 'circle', diameter: 'size' }]
    const can = recipe.parts.find((part) => part.id === 'can')!
    can.shapes = [
      {
        id: 'can',
        primitive: 'cylinder',
        slot: 'can',
        size: ['size', 'depth', 'size'],
        position: [0, { op: 'add', args: [0.01, { op: 'div', args: ['depth', 2] }] }, 0],
      },
    ]
    recipe.parts = recipe.parts.filter((part) => part.id !== 'lens')
    expect(() => parseRecipe(recipe)).not.toThrow()
    can.shapes[0]!.size = [{ op: 'mul', args: ['size', 1.1] }, 'depth', 'size']
    expect(() => parseRecipe(recipe)).toThrow('outside its cut')
  })

  test('a moving part may swing inside the cut, not outside it', () => {
    const recipe = downlight()
    const lens = recipe.parts.find((part) => part.id === 'lens')!
    lens.motion = { kind: 'hinge', pivot: [0, 0.05, 0], axis: 'x', angle: 0.4 }
    expect(() => parseRecipe(recipe)).not.toThrow()
    lens.motion.pivot = [0, 0.05, 0.3]
    expect(() => parseRecipe(recipe)).toThrow('rises above the ceiling reference')
  })
})

describe('ceiling cut review fixes (AK-D2 round 2)', () => {
  const level = LevelNode.parse({ id: 'level_cut2', height: 3 })
  const ceilingOf = (half: number, holes: [number, number][][] = []) =>
    CeilingNode.parse({
      id: 'ceiling_cut2',
      parentId: level.id,
      height: 2.7,
      polygon: [
        [-half, -half],
        [half, -half],
        [half, half],
        [-half, half],
      ],
      holes,
    })
  const place = (recipe: Recipe, ceiling: ReturnType<typeof ceilingOf>) => {
    const node = ProceduralItemNode.parse({
      id: 'procedural-item_cut2',
      recipe,
      parentId: ceiling.id,
    })
    return () =>
      validateProceduralRelations(node, {
        [level.id]: level,
        [ceiling.id]: ceiling,
        [node.id]: node,
      })
  }
  test('the cut ring must lie inside the ceiling and clear of its holes', () => {
    const wide = downlight()
    wide.cuts = [{ shape: 'rect', size: [1, 1] }]
    expect(place(wide, ceilingOf(0.25))).toThrow('cut')
    expect(place(downlight(), ceilingOf(2))).not.toThrow()
    const hole: [number, number][] = [
      [0.02, 0.02],
      [0.3, 0.02],
      [0.3, 0.3],
      [0.02, 0.3],
    ]
    expect(place(downlight(), ceilingOf(2, [hole]))).toThrow('holes')
  })
  test('a recessed part may not move up through the storey above', () => {
    const recipe = downlight()
    recipe.parts.find((part) => part.id === 'lens')!.motion = {
      kind: 'slide',
      axis: 'y',
      distance: 1,
    }
    expect(() => parseRecipe(recipe)).not.toThrow()
    expect(place(recipe, ceilingOf(2))).toThrow('level height')
  })
  test('a round can spinning inside a circle cut of its own diameter is accepted', () => {
    const recipe = downlight()
    recipe.cuts = [{ shape: 'circle', diameter: 'size' }]
    recipe.parts = recipe.parts.filter((part) => part.id !== 'lens')
    const can = recipe.parts.find((part) => part.id === 'can')!
    can.shapes = [
      {
        id: 'can',
        primitive: 'cylinder',
        slot: 'can',
        size: ['size', 'depth', 'size'],
        position: [0, { op: 'add', args: [0.01, { op: 'div', args: ['depth', 2] }] }, 0],
      },
    ]
    can.motion = { kind: 'spin', pivot: [0, 0.07, 0], axis: 'y', radiansPerSecond: 1 }
    expect(() => parseRecipe(recipe)).not.toThrow()
  })

  test('a tilted louvre blade partly rising into a ceiling cut checks only its above-plane slice', () => {
    const makeLouvre = (cutStartX: number): Recipe =>
      ({
        version: 2,
        name: 'Recessed Louvre',
        description: 'Tilted blade sliding partly above Y = 0.25.',
        classification: { category: 'lighting', functionTags: ['vent'], tags: ['louvre'] },
        parameters: [{ id: 'u', label: 'U', default: 1, min: 1, max: 1, step: 1, unit: 'count' }],
        constraints: [],
        slots: [{ id: 'metal', label: 'Metal', finish: 'metal', color: '#cccccc' }],
        mounting: { attachTo: 'ceiling', reference: 'ceil' },
        surfaces: [{ id: 'ceil', label: 'Ceiling', position: [0, 0.25, 0], size: [0.5, 0.2] }],
        cuts: [
          {
            shape: 'rect',
            center: [(cutStartX + 0.21) / 2, 0],
            size: [0.21 - cutStartX, 0.1],
          },
        ],
        parts: [
          {
            id: 'frame',
            label: 'Frame',
            count: 1,
            shapes: [
              {
                id: 'collar',
                primitive: 'box',
                slot: 'metal',
                size: [0.5, 0.02, 0.2],
                position: [0, 0.24, 0],
              },
            ],
          },
          {
            id: 'blade',
            label: 'Blade',
            count: 1,
            motion: { kind: 'slide', axis: 'y', distance: 0.03 },
            shapes: [
              {
                id: 'fin',
                primitive: 'box',
                slot: 'metal',
                size: [0.4, 0.02, 0.06],
                position: [0, 0.13, 0],
                rotation: [0, 0, Math.PI / 6],
              },
            ],
          },
        ],
      }) as unknown as Recipe

    const valid = parseRecipe(makeLouvre(0.13))
    expect(() => evaluateRecipe(valid)).not.toThrow()
    expect(place(valid, ceilingOf(2))).not.toThrow()
    expect(() => parseRecipe(makeLouvre(0.16))).toThrow('rises above the ceiling reference')
  })

  test('static rotated roundedBox ceiling housings accept both legacy sharp-box and bevelled top references', () => {
    const legacyTopY = 0.2 + 0.1 * Math.SQRT2
    const makeRoundedHousing = (version: 1 | 2, refY: number): Recipe =>
      ({
        version,
        name: 'Rotated Rounded Ceiling Housing',
        description: 'Static 0.20 m rounded cube rotated pi/4 about Z.',
        classification: { category: 'lighting', functionTags: ['light'], tags: ['ceiling'] },
        parameters: [{ id: 'u', label: 'U', default: 1, min: 1, max: 1, step: 1, unit: 'count' }],
        constraints: [],
        slots: [{ id: 'body', label: 'Body', finish: 'metal', color: '#eeeeee' }],
        mounting: { attachTo: 'ceiling', reference: 'ceil' },
        surfaces: [{ id: 'ceil', label: 'Ceiling', position: [0, refY, 0], size: [0.3, 0.3] }],
        parts: [
          {
            id: 'housing',
            label: 'Housing',
            count: 1,
            shapes: [
              {
                id: 'cube',
                primitive: 'roundedBox',
                slot: 'body',
                size: [0.2, 0.2, 0.2],
                radius: 0.002,
                position: [0, 0.2, 0],
                rotation: [0, 0, Math.PI / 4],
              },
            ],
          },
        ],
      }) as unknown as Recipe

    for (const version of [1, 2] as const) {
      const parsedLegacy = parseRecipe(makeRoundedHousing(version, legacyTopY))
      const evaluatedLegacy = evaluateRecipe(parsedLegacy)
      expect(place(parsedLegacy, ceilingOf(2))).not.toThrow()
      const bevelTopY = evaluatedLegacy.max[1]
      expect(bevelTopY).toBeLessThan(legacyTopY)
      const parsedBevel = parseRecipe(makeRoundedHousing(version, bevelTopY))
      expect(place(parsedBevel, ceilingOf(2))).not.toThrow()
      expect(() => parseRecipe(makeRoundedHousing(version, legacyTopY + 0.002))).toThrow(
        'top of the design',
      )
      expect(() => parseRecipe(makeRoundedHousing(version, bevelTopY - 0.002))).toThrow(
        'top of the design',
      )
    }
  })

  test('ceiling slides check mid-travel poses across disjoint vs overlapping cuts', () => {
    const evaluateSlidingPlenumPost = (
      cuts: NonNullable<Recipe['cuts']>,
      postWidth = 0.06,
      startX = -0.2,
      distance = 0.4,
    ) => {
      const base = parseRecipe({
        version: 2,
        name: 'Sliding Plenum Post',
        description: 'Horizontal ceiling slide between cuts.',
        classification: { category: 'lighting', functionTags: ['track'], tags: ['slide'] },
        parameters: [{ id: 'u', label: 'U', default: 1, min: 1, max: 1, step: 1, unit: 'count' }],
        constraints: [],
        slots: [{ id: 'metal', label: 'Metal', finish: 'metal', color: '#cccccc' }],
        mounting: { attachTo: 'ceiling', reference: 'ceil' },
        surfaces: [{ id: 'ceil', label: 'Ceiling', position: [0, 0.2, 0], size: [2.4, 0.2] }],
        cuts: [cuts[0]!],
        parts: [
          {
            id: 'rail',
            label: 'Rail',
            count: 1,
            shapes: [
              {
                id: 'trim',
                primitive: 'box',
                slot: 'metal',
                size: [2.4, 0.02, 0.2],
                position: [0, 0.19, 0],
              },
            ],
          },
          {
            id: 'slider',
            label: 'Slider',
            count: 1,
            motion: { kind: 'slide', axis: 'x', distance },
            shapes: [
              {
                id: 'post',
                primitive: 'box',
                slot: 'metal',
                size: [postWidth, 0.04, 0.06],
                position: [startX, 0.17, 0],
              },
            ],
          },
        ],
      })
      const withAbovePost: Recipe = {
        ...base,
        cuts,
        parts: base.parts.map((part) =>
          part.id === 'slider'
            ? {
                ...part,
                shapes: part.shapes.map((shape) => ({
                  ...shape,
                  size: [postWidth, 0.1, 0.06],
                  position: [startX, 0.22, 0],
                })),
              }
            : part,
        ),
      }
      // Static check at rest passes because startX (-0.2 or -0.5) sits inside Cut 1;
      // the motion check must evaluate intermediate slide poses.
      return evaluateRecipe(withAbovePost)
    }

    // Endpoints sit in Cut 1 (-0.2) and Cut 2 (+0.2), crossing solid ceiling around x = 0.
    expect(() =>
      evaluateSlidingPlenumPost([
        { shape: 'rect', center: [-0.2, 0], size: [0.1, 0.1] },
        { shape: 'rect', center: [0.2, 0], size: [0.1, 0.1] },
      ]),
    ).toThrow('rises above the ceiling reference')

    // Thin fin (1 mm, shorter than the 1/256 * 2.0 m = 7.8 mm dense step) sliding 2.0 m across a
    // 2 mm solid bridge between two cuts is caught by cut-handoff bisection.
    expect(() =>
      evaluateSlidingPlenumPost(
        [
          { shape: 'rect', center: [-0.5505, 0], size: [1.099, 0.1] },
          { shape: 'rect', center: [0.5505, 0], size: [1.099, 0.1] },
        ],
        0.001,
        -0.9961,
        2.0,
      ),
    ).toThrow('rises above the ceiling reference')

    // Overlapping cuts forming a continuous slot allow the post to hand off cleanly.
    expect(() =>
      evaluateSlidingPlenumPost([
        { shape: 'rect', center: [-0.12, 0], size: [0.36, 0.1] },
        { shape: 'rect', center: [0.12, 0], size: [0.36, 0.1] },
      ]),
    ).not.toThrow()

    // Bugbot #4820838624: Hinge tip starting inside a cut at u = 0 that exits the cut while still
    // above the ceiling plane before ducking below yPlane prior to u = 1/256 is caught by
    // bisectPlaneBoundary.
    expect(() =>
      parseRecipe({
        version: 2,
        name: 'Boundary Exit Tip',
        description: 'Tip leaves cut just before dipping below the ceiling plane.',
        classification: { category: 'lighting', functionTags: ['spot'], tags: ['hinge'] },
        parameters: [{ id: 'u', label: 'U', default: 1, min: 1, max: 1, step: 1, unit: 'count' }],
        constraints: [],
        slots: [{ id: 'metal', label: 'Metal', finish: 'metal', color: '#cccccc' }],
        mounting: { attachTo: 'ceiling', reference: 'ceil' },
        surfaces: [{ id: 'ceil', label: 'Ceiling', position: [0, 0.2, 0], size: [0.6, 0.2] }],
        cuts: [{ shape: 'rect', center: [-0.06445, 0], size: [0.0711, 0.2] }],
        parts: [
          {
            id: 'trim',
            label: 'Trim',
            count: 1,
            shapes: [
              {
                id: 'plate',
                primitive: 'box',
                slot: 'metal',
                size: [0.6, 0.02, 0.2],
                position: [0, 0.19, 0],
              },
            ],
          },
          {
            id: 'arm',
            label: 'Arm',
            count: 1,
            motion: { kind: 'hinge', axis: 'z', pivot: [0, 0, 0], angle: -Math.PI },
            shapes: [
              {
                id: 'tip',
                primitive: 'box',
                slot: 'metal',
                size: [0.002, 0.02, 0.02],
                position: [-0.03, 0.1912, 0],
              },
            ],
          },
        ],
      }),
    ).toThrow('rises above the ceiling reference')

    // Full-PR Carbon audit: warped spherical corner quads on roundedBox include their outward
    // diagonal ridge when clipping above yPlane.
    const makeRoundedCornerRidge = (cutDepthZ: number) => ({
      version: 2,
      name: 'Rounded Corner Ridge',
      description: 'Spherical corner quad diagonal ridge rising into ceiling cut.',
      classification: { category: 'lighting', functionTags: ['dome'], tags: ['rounded'] },
      parameters: [{ id: 'u', label: 'U', default: 1, min: 1, max: 1, step: 1, unit: 'count' }],
      constraints: [],
      slots: [{ id: 'metal', label: 'Metal', finish: 'metal', color: '#cccccc' }],
      mounting: { attachTo: 'ceiling', reference: 'ceil' },
      surfaces: [{ id: 'ceil', label: 'Ceiling', position: [0, 0.5, 0], size: [1.2, 1.2] }],
      cuts: [{ shape: 'rect', center: [0, 0], size: [0.6, cutDepthZ] }],
      parts: [
        {
          id: 'trim',
          label: 'Trim',
          count: 1,
          shapes: [
            {
              id: 'plate',
              primitive: 'box',
              slot: 'metal',
              size: [1.2, 0.02, 1.2],
              position: [0, 0.49, 0],
            },
          ],
        },
        {
          id: 'dome',
          label: 'Dome',
          count: 1,
          motion: { kind: 'slide', axis: 'y', distance: 0.03 },
          shapes: [
            {
              id: 'orb_box',
              primitive: 'roundedBox',
              slot: 'metal',
              size: [1.0, 1.0, 1.0],
              radius: 0.5,
              position: [0, 0, 0],
              rotation: [-Math.PI / 2 + 0.225, 0, -0.255],
            },
          ],
        },
      ],
    })
    expect(() => parseRecipe(makeRoundedCornerRidge(0.08))).toThrow(
      'rises above the ceiling reference',
    )
    expect(() => parseRecipe(makeRoundedCornerRidge(0.6))).not.toThrow()
  })

  test('sliding and static spheres clip their rendered 24x16 SphereGeometry vertices against tight ceiling cuts', () => {
    const makeSlidingGlobe = (
      cutShape: 'rect' | 'circle',
      cutWidth: number,
      slideY: number | null = 0.25,
      ballY = 0.25,
    ) => ({
      version: 2,
      name: 'Sliding Globe',
      description: '0.40 m globe rising through a tight ceiling cut.',
      classification: { category: 'lighting', functionTags: ['pendant'], tags: ['globe'] },
      parameters: [{ id: 'u', label: 'U', default: 1, min: 1, max: 1, step: 1, unit: 'count' }],
      constraints: [],
      slots: [{ id: 'glass', label: 'Glass', finish: 'glass', color: '#ffffff' }],
      mounting: { attachTo: 'ceiling', reference: 'ceil' },
      surfaces: [{ id: 'ceil', label: 'Ceiling', position: [0, 0.5, 0], size: [0.8, 0.8] }],
      cuts: [
        cutShape === 'rect'
          ? { shape: 'rect' as const, center: [0, 0], size: [cutWidth, cutWidth] }
          : { shape: 'circle' as const, center: [0, 0], diameter: cutWidth },
      ],
      parts: [
        {
          id: 'canopy',
          label: 'Canopy',
          count: 1,
          shapes: [
            {
              id: 'plate',
              primitive: 'box',
              slot: 'glass',
              size: [0.8, 0.02, 0.8],
              position: [0, 0.49, 0],
            },
          ],
        },
        {
          id: 'ball',
          label: 'Ball',
          count: 1,
          ...(slideY !== null ? { motion: { kind: 'slide', axis: 'y', distance: slideY } } : {}),
          shapes: [
            {
              id: 'globe',
              primitive: 'ellipsoid',
              slot: 'glass',
              size: [0.4, 0.4, 0.4],
              position: [0, ballY, 0],
            },
          ],
        },
      ],
    })

    // Exact E-003 repro: 0.40 m ellipsoid at [0, 0.25, 0] sliding +0.25 m through 0.402 x 0.402 m rect cut
    expect(() => parseRecipe(makeSlidingGlobe('rect', 0.402, 0.25, 0.25))).not.toThrow()
    // Exact diameter (0.400 m) and tight circle cuts accept both sliding and static globes
    expect(() => parseRecipe(makeSlidingGlobe('rect', 0.4, 0.3, 0.25))).not.toThrow()
    expect(() => parseRecipe(makeSlidingGlobe('circle', 0.402, 0.25, 0.25))).not.toThrow()
    expect(() => parseRecipe(makeSlidingGlobe('circle', 0.402, null, 0.5))).not.toThrow()
    // Undersized cuts still fail closed for both sliding and static globes
    expect(() => parseRecipe(makeSlidingGlobe('rect', 0.398, 0.25, 0.25))).toThrow(
      'Motion envelope for ball rises above the ceiling reference',
    )
    expect(() => parseRecipe(makeSlidingGlobe('circle', 0.398, 0.25, 0.25))).toThrow(
      'Motion envelope for ball rises above the ceiling reference',
    )
    expect(() => parseRecipe(makeSlidingGlobe('circle', 0.398, null, 0.5))).toThrow(
      'ball rises above the ceiling reference outside its cut',
    )

    // No-cut and disjoint-cut ceiling checks agree in the 0.48% chord window (analytic 0.502 > 0.501, mesh 0.4996 <= 0.501)
    const makeRotatedNoCutOrDisjoint = (withDisjointCut: boolean, slideDist = 0.002) => ({
      ...makeSlidingGlobe('rect', 0.05, slideDist, 0),
      cuts: withDisjointCut
        ? [{ shape: 'rect' as const, center: [0.35, 0.35] as [number, number], size: [0.05, 0.05] }]
        : undefined,
      parts: [
        makeSlidingGlobe('rect', 0.05).parts[0]!,
        {
          id: 'ball',
          label: 'Ball',
          count: 1,
          motion: { kind: 'slide' as const, axis: 'y' as const, distance: slideDist },
          shapes: [
            {
              id: 'globe',
              primitive: 'ellipsoid' as const,
              slot: 'glass',
              size: [1.0, 1.0, 1.0] as [number, number, number],
              position: [0, 0, 0] as [number, number, number],
              rotation: [Math.PI / 32, 0, 0] as [number, number, number],
            },
          ],
        },
      ],
    })
    expect(() => parseRecipe(makeRotatedNoCutOrDisjoint(false, 0.002))).not.toThrow()
    expect(() => parseRecipe(makeRotatedNoCutOrDisjoint(true, 0.002))).not.toThrow()
    expect(() => parseRecipe(makeRotatedNoCutOrDisjoint(false, 0.004))).toThrow(
      'Motion envelope for ball rises above the ceiling reference',
    )
    expect(() => parseRecipe(makeRotatedNoCutOrDisjoint(true, 0.004))).toThrow(
      'Motion envelope for ball rises above the ceiling reference',
    )
  })
})
