import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  clearSceneHistory,
  createI18n,
  createSceneApi,
  FLAT_GROUND,
  type GeometryContext,
  LevelNode,
  PLANTING_MAX_TRIANGLES,
  PLANTING_SCENE_DEPENDENCY_TYPES,
  PlantingNode,
  planPlanting,
  plantingClearance,
  plantingPreset,
  SiteNode,
  SlabNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { Mesh, type MeshStandardMaterial } from 'three'
import {
  siteFloorplanDependencies,
  siteKindsOnChangedGround,
} from '../shared/site-ground-invalidation'
import { bedPlants } from './bed-meshes'
import { plantingDefinition } from './definition'
import { buildPlantingFloorplan } from './floorplan'
import { buildPlantingGeometry } from './geometry'
import { bedGroundMaterial, edgingMaterial, plantMaterial, snowMaterial } from './material'
import { plantingParametrics } from './parametrics'
import { placePlanting } from './placement'
import { largestFirst } from './plant-detail'
import { writePlantCopy } from './plant-prototypes'
import { type PlantWriter, plantWriter } from './plant-writer'
import { plantParts, plantTriangles, writePlant } from './plants'
import { editPlantingPlants, plantLabels, withHabit } from './plants-panel'
import { weatherNoiseTexels } from './weather-noise'

const plantingsOnChangedScene = (
  nodes: Record<string, AnyNode>,
  previous: Map<string, unknown[]>,
) => siteKindsOnChangedGround(nodes, previous, 'planting', PLANTING_SCENE_DEPENDENCY_TYPES)
const plantingFloorplanDependencies = (
  node: Pick<AnyNode, 'parentId'>,
  nodes: Record<string, AnyNode>,
) => siteFloorplanDependencies(node, nodes, PLANTING_SCENE_DEPENDENCY_TYPES)

const site = SiteNode.parse({ id: 'site_garden' })
const outline: [number, number][] = [
  [-3, -2],
  [3, -2],
  [3, 2],
  [-3, 2],
]
const bed = (extra: Partial<PlantingNode> = {}) =>
  PlantingNode.parse({ id: 'planting_test', parentId: site.id, outline, seed: 19, ...extra })
const nodesOf = (...nodes: AnyNode[]) =>
  Object.fromEntries(nodes.map((n) => [n.id, n])) as Record<AnyNodeId, AnyNode>
const context = (node: PlantingNode, extra: AnyNode[] = []) => {
  const nodes = nodesOf(site, node, ...extra)
  return {
    parent: site,
    children: [],
    siblings: [],
    sceneNodes: nodes,
    resolve: (id: AnyNodeId) => nodes[id],
  } as unknown as GeometryContext
}

const everyLook = (['mound', 'ball', 'spike', 'tuft', 'carpet'] as const).flatMap((habit) =>
  (['spring', 'summer', 'autumn', 'winter'] as const).flatMap((season) =>
    (['none', 'rain', 'snow'] as const).map((weather) => [habit, season, weather] as const),
  ),
)
const writersOf = (chunk: PlantWriter) =>
  [chunk, chunk.seasonal, chunk.snow].filter((writer) => writer !== undefined)

describe('planting render and plan adapters', () => {
  test('a bed is textured soil, edging and merged chunks of atlas plants', () => {
    const node = bed(),
      group = buildPlantingGeometry(node, context(node))
    const meshes = group.children as Mesh[]
    expect(meshes.length).toBeGreaterThan(0)
    expect(meshes.length).toBeLessThan(group.userData.planting.plants)
    const triangles = meshes.reduce((sum, mesh) => sum + mesh.geometry.getIndex()!.count / 3, 0)
    expect(group.userData.planting).toMatchObject({ triangles, gen: 1 })
    expect(group.userData.planting.area).toBeCloseTo(24, 7)
    for (const mesh of meshes) {
      expect(mesh).toBeInstanceOf(Mesh)
      expect(mesh.receiveShadow).toBe(true)
      expect(mesh.geometry.boundingSphere).not.toBeNull()
    }
    const [soil, edging, ...plants] = meshes
    expect(soil!.material).toBe(bedGroundMaterial('mulch'))
    expect(edging!.material).toBe(edgingMaterial('steel'))
    expect(plants.length).toBeGreaterThan(0)
    for (const mesh of plants) {
      expect(mesh.material).toBe(plantMaterial())
      expect(mesh.castShadow).toBe(true)
    }
    const plain = buildPlantingGeometry(node, context(node), undefined, false).children as Mesh[]
    for (const mesh of plain) {
      expect((mesh.material as MeshStandardMaterial).map).toBeNull()
      expect(Object.keys(mesh.geometry.attributes).sort()).toEqual(['color', 'normal', 'position'])
    }
  })
  test('every habit writes finite, unit-normal plants inside the atlas and near their crown', () => {
    for (const [habit, season, weather] of everyLook) {
      const plant = { habit, height: 0.6, spread: 0.6, leafColor: '#5d7a3c', layer: 'mid' as const }
      const node = bed({
        outline: [
          [-1, -0.7],
          [1, -0.7],
          [1, 0.7],
          [-1, 0.7],
        ],
        season,
        weather,
        plants: PlantingNode.parse({
          id: 'planting_species',
          outline,
          plants: [plant, { ...plant, flowerColor: '#ffffff' }],
        }).plants,
      })
      for (const { position, normal, color, uv, sway, index } of bedPlants(
        planPlanting(node, FLAT_GROUND),
      ).flatMap(writersOf)) {
        const count = position.length / 3
        expect(index.length).toBeGreaterThan(0)
        expect(index.every((i) => i >= 0 && i < count)).toBe(true)
        expect([normal.length, color.length, uv.length, sway.length]).toEqual([
          count * 3,
          count * 3,
          count * 2,
          count,
        ])
        expect(position.every(Number.isFinite)).toBe(true)
        expect(uv.every((v) => v >= 0 && v <= 1)).toBe(true)
        expect(color.every((v) => v >= 0 && v <= 1)).toBe(true)
        // Gathered first: an assertion per vertex takes seconds over every look.
        let [uneven, low, high] = [0, 0, 0]
        for (let i = 0; i < count; i++) {
          const length = Math.hypot(normal[i * 3]!, normal[i * 3 + 1]!, normal[i * 3 + 2]!)
          uneven = Math.max(uneven, Math.abs(length - 1))
          low = Math.min(low, position[i * 3 + 1]!)
          high = Math.max(high, position[i * 3 + 1]!)
        }
        expect(uneven).toBeLessThan(1e-6)
        expect(high).toBeLessThan(0.6 * 1.9)
        expect(low).toBeGreaterThan(-0.12)
      }
    }
  })
  test('a season changes how the plants look and never where they stand', () => {
    const summer = planPlanting(bed(), FLAT_GROUND)
    const top = (writers: PlantWriter[]) =>
      writers.flatMap(writersOf).reduce((most, { position }) => {
        for (let i = 1; i < position.length; i += 3) most = Math.max(most, position[i]!)
        return most
      }, 0)
    expect(bedPlants(summer).every((chunk) => chunk.seasonal === undefined)).toBe(true)
    for (const season of ['spring', 'autumn', 'winter'] as const) {
      const plan = planPlanting(bed({ season }), FLAT_GROUND)
      expect(plan.placements).toEqual(summer.placements)
      expect(bedPlants(plan).some((chunk) => chunk.seasonal?.index.length)).toBe(true)
      const group = buildPlantingGeometry(bed({ season }), context(bed({ season })))
      const materials = (group.children as Mesh[]).map((mesh) => mesh.material)
      expect(materials).toContain(plantMaterial('seasons'))
    }
    const grass = { habit: 'tuft', height: 1 } as PlantingNode['plants'][number]
    const heightIn = (season: PlantingNode['season']) =>
      top(bedPlants(planPlanting(bed({ season, plants: [grass] }), FLAT_GROUND)))
    expect(heightIn('spring')).toBeLessThan(heightIn('summer') * 0.7)
  })
  test('weather covers a bed in any season without moving its plants', () => {
    const dry = planPlanting(bed(), FLAT_GROUND)
    for (const season of ['summer', 'winter'] as const) {
      const rain = bed({ season, weather: 'rain' })
      const snow = bed({ season, weather: 'snow' })
      expect(planPlanting(rain, FLAT_GROUND).placements).toEqual(dry.placements)
      expect(planPlanting(snow, FLAT_GROUND).placements).toEqual(dry.placements)
      const materials = (node: PlantingNode) =>
        (buildPlantingGeometry(node, context(node)).children as Mesh[]).map((mesh) => mesh.material)
      expect(materials(rain)).toContain(plantMaterial('plants', 'rain'))
      expect(materials(rain)).toContain(bedGroundMaterial('mulch', 'rain'))
      expect(materials(rain)).not.toContain(snowMaterial())
      expect(materials(snow)).toContain(snowMaterial())
    }
  })
  test('the weather noise repeats without a seam and is centred, so it fades to nothing afar', () => {
    const size = 256
    const texels = weatherNoiseTexels()
    expect(texels).toHaveLength(size * size * 4)
    const at = (x: number, y: number, channel: number) => texels[(y * size + x) * 4 + channel]!
    for (const channel of [0, 1, 2, 3]) {
      let inside = 0
      let seam = 0
      let sum = 0
      for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++) {
          sum += at(x, y, channel)
          const step = Math.abs(at(x, y, channel) - at((x + 1) % size, y, channel))
          const down = Math.abs(at(y, x, channel) - at(y, (x + 1) % size, channel))
          if (x === size - 1) seam = Math.max(seam, step, down)
          else inside = Math.max(inside, step, down)
        }
      expect(inside).toBeGreaterThan(0)
      expect(seam).toBeLessThanOrEqual(inside)
      if (channel !== 2) expect(Math.abs(sum / size ** 2 - 127.5)).toBeLessThan(4)
    }
  })
  test('a bed saved before seasons and weather opens in a dry summer', () => {
    const { season: _season, weather: _weather, ...saved } = bed()
    expect(PlantingNode.parse(saved)).toMatchObject({ season: 'summer', weather: 'none' })
  })
  test('a shrub turned into a carpet lies low, and comes back as a shrub', () => {
    const shrub = bed().plants[0]!
    const carpet = withHabit(shrub, 'carpet')
    expect(carpet).toMatchObject({ habit: 'carpet', spread: shrub.spread })
    expect(carpet.height).toBeLessThan(0.2)
    expect(withHabit(carpet, 'mound').height).toBeGreaterThan(0.5)
    const narrow = withHabit({ ...shrub, spread: 0.2 }, 'carpet')
    expect(withHabit(narrow, 'mound').height).toBeGreaterThan(narrow.height)
  })
  test('an unnamed plant is called after its form, told apart from its like, until it is named', () => {
    const { name: _name, ...spike } = plantingPreset('lavender')
    const i18n = createI18n()
    expect(plantLabels([spike, spike, { ...spike, name: 'Lavender' }], i18n)).toEqual([
      'Flower spikes',
      'Flower spikes 2',
      'Lavender',
    ])
    expect(plantLabels([{ ...spike, habit: 'tuft' }], i18n)).toEqual(['Ornamental grass'])
    // A name the owner gave is never handed to another plant.
    expect(plantLabels([spike, { ...spike, name: 'Flower spikes' }], i18n)).toEqual([
      'Flower spikes 2',
      'Flower spikes',
    ])
    expect(new Set(plantLabels(bed().plants, i18n)).size).toBe(bed().plants.length)
  })
  test('renaming a plant changes neither its shape nor its place', () => {
    const drawn = (name: string) =>
      bedPlants(
        planPlanting(bed({ plants: [{ ...plantingPreset('lavender'), name }] }), FLAT_GROUND),
      ).map((chunk) => chunk.position)
    expect(drawn('Hidcote')).toEqual(drawn('Lavender'))
  })

  test('a bed whose plants are all rejected keeps its fallen leaves', () => {
    const plan = planPlanting(bed(), FLAT_GROUND, () => false)
    expect(plan.placements).toHaveLength(0)
    expect(bedPlants(plan)).toHaveLength(1)
  })
  test('fallen leaves lie on the soil in any weather, and draw no empty mesh', () => {
    const plants = [{ habit: 'spike' } as PlantingNode['plants'][number]]
    const litterHeights = (weather: PlantingNode['weather']) => {
      const node = bed({ season: 'autumn', weather, plants })
      const alone = bedPlants(planPlanting(node, FLAT_GROUND, () => false))[0]!.seasonal!
      // Litter is written last, so it ends the first chunk.
      return bedPlants(planPlanting(node, FLAT_GROUND))[0]!
        .seasonal!.position.slice(-alone.position.length)
        .filter((_, i) => i % 3 === 1)
    }
    expect(litterHeights('rain')).toEqual(litterHeights('none'))

    const node = bed({ season: 'autumn' })
    const building = BuildingNode.parse({ id: 'building_paved', parentId: site.id })
    const level = LevelNode.parse({ id: 'level_paved', parentId: building.id, level: 0 })
    const paving = SlabNode.parse({
      id: 'slab_paved',
      parentId: level.id,
      polygon: [
        [-8, -8],
        [8, -8],
        [8, 8],
        [-8, 8],
      ],
      metadata: { flatwork: 'walk' },
    })
    const group = buildPlantingGeometry(node, context(node, [building, level, paving]))
    expect(group.userData.planting.plants).toBe(0)
    const names = group.children.map((mesh) => mesh.name)
    expect(names).toContain('planting-season-0')
    expect(names).not.toContain('planting-plants-0')
  })

  test('the budget counts exactly the triangles each habit writes', () => {
    const plan = planPlanting(bed(), FLAT_GROUND)
    for (const [habit, season, weather] of everyLook)
      for (const [share, height] of [
        [1, 0.12],
        [0.4, 0.12],
        [1, 1.5],
      ] as const) {
        const plant = { ...plan.input.node.plants[0]!, habit, height, flowerColor: '#ffffff' }
        const placement = plan.placements[0]!
        const out = plantWriter()
        writePlant(out, plant, placement, 0, share, season, weather)
        expect(writersOf(out).reduce((sum, { index }) => sum + index.length / 3, 0)).toBe(
          plantTriangles(plantParts(plant, placement, season, weather), share),
        )
      }
  })
  test('the fullest beds stay within the triangle budget and rebuild identically', () => {
    for (const [area, season, weather] of [
      [60, 'summer', 'snow'],
      [150, 'spring', 'none'],
      [150, 'autumn', 'rain'],
      [400, 'winter', 'snow'],
      [400, 'summer', 'none'],
    ] as const) {
      const node = bed({ outline: undefined, area, season, weather })
      const plan = planPlanting(node, FLAT_GROUND)
      if (!plan.withinBudget) continue
      const chunks = bedPlants(plan)
      const plants = chunks.reduce(
        (sum, chunk) => writersOf(chunk).reduce((n, { index }) => n + index.length / 3, sum),
        0,
      )
      expect(plants + plan.groundTriangles).toBeLessThanOrEqual(PLANTING_MAX_TRIANGLES)
      expect(bedPlants(plan)).toEqual(chunks)
    }
  })
  test("the budget counts the shared shapes it draws, whatever the plants' scale", () => {
    for (const [area, season, weather] of [
      [150, 'spring', 'none'],
      [400, 'summer', 'none'],
      [400, 'winter', 'snow'],
    ] as const) {
      const plan = planPlanting(bed({ outline: undefined, area, season, weather }), FLAT_GROUND)
      if (!plan.withinBudget) continue
      // Small plants count fewer parts, but each copies a full-scale shape.
      for (const scale of [0.85, 1.15]) {
        const placements = plan.placements.map((placement) => ({ ...placement, scale }))
        const chunks = bedPlants({ ...plan, placements, input: { ...plan.input, placements } })
        const plants = chunks.reduce(
          (sum, chunk) => writersOf(chunk).reduce((n, { index }) => n + index.length / 3, sum),
          0,
        )
        expect(plants + plan.groundTriangles).toBeLessThanOrEqual(PLANTING_MAX_TRIANGLES)
      }
    }
  })
  test('plan dots are the actual accepted plants, with the same outline and selection palette', () => {
    const node = bed(),
      ctx = context(node),
      plan = planPlanting(node, FLAT_GROUND)
    const symbol = buildPlantingFloorplan(node, ctx)
    if (symbol?.kind !== 'group') throw new Error('A bed has one grouped plan symbol')
    expect(symbol.children[0]).toMatchObject({ kind: 'polygon', points: plan.outline })
    expect(symbol.children.slice(1)).toHaveLength(plan.placements.length)
    plan.placements.forEach((p, i) => {
      expect(symbol.children[i + 1]).toMatchObject({
        kind: 'circle',
        cx: p.x,
        cy: p.z,
      })
    })
    const selected = buildPlantingFloorplan(node, {
      ...ctx,
      viewState: {
        selected: true,
        palette: { selectedFill: '#abcdef', selectedStroke: '#123456' },
      },
    } as GeometryContext)
    if (selected?.kind !== 'group') throw new Error('Missing selected symbol')
    expect(selected.children[0]).toMatchObject({ fill: '#abcdef', stroke: '#123456' })
  })
  test('plan crowns stay inside the organic boundary, including large back shrubs', () => {
    // Analytic point-to-segment distance, independent of production edge-distance code.
    // The symbol may reduce radii, but must retain every accepted plant's true centre.
    for (const seed of [7, 19, 41]) {
      const node = bed({
        outline: [
          [-2.9, 1.25],
          [2.9, 1.25],
          [2.9, -1.25],
          [-2.9, -1.25],
        ],
        seed,
      })
      const symbol = buildPlantingFloorplan(node, context(node))
      if (symbol?.kind !== 'group') throw new Error('Missing bed symbol')
      const boundary = symbol.children[0]
      if (boundary?.kind !== 'polygon') throw new Error('Missing bed outline')
      const plan = planPlanting(node, FLAT_GROUND)
      expect(symbol.children.slice(1)).toHaveLength(plan.placements.length)
      expect(plan.placements.filter((p) => p.layer === 'back').length).toBeGreaterThan(0)
      for (const [i, shape] of symbol.children.slice(1).entries()) {
        if (shape.kind !== 'circle') throw new Error('Expected a plant circle')
        expect([shape.cx, shape.cy]).toEqual([plan.placements[i]!.x, plan.placements[i]!.z])
        expect(shape.r).toBeGreaterThan(0)
        const distances = boundary.points.map((a, j) => {
          const b = boundary.points[(j + 1) % boundary.points.length]!
          const dx = b[0] - a[0],
            dz = b[1] - a[1]
          const t = Math.max(
            0,
            Math.min(1, ((shape.cx - a[0]) * dx + (shape.cy - a[1]) * dz) / (dx * dx + dz * dz)),
          )
          return Math.hypot(shape.cx - a[0] - t * dx, shape.cy - a[1] - t * dz)
        })
        expect(shape.r).toBeLessThanOrEqual(Math.min(...distances) + 1e-9)
      }
    }
  })
  test('both representations honor a real paved footprint, not an unrelated decorative scatter', () => {
    const node = bed()
    const building = BuildingNode.parse({ id: 'building_garden', parentId: site.id })
    const level = LevelNode.parse({ id: 'level_ground', parentId: building.id, level: 0 })
    const path = SlabNode.parse({
      id: 'slab_walk',
      parentId: level.id,
      polygon: [
        [-8, -8],
        [0, -8],
        [0, 8],
        [-8, 8],
      ],
      metadata: { flatwork: 'walk' },
    })
    const ctx = context(node, [building, level, path])
    const symbol = buildPlantingFloorplan(node, ctx)
    if (symbol?.kind !== 'group') throw new Error('Missing symbol')
    const dots = symbol.children.slice(1)
    expect(dots.length).toBeGreaterThan(0)
    for (const dot of dots) {
      if (dot.kind !== 'circle') throw new Error('Expected a plant circle')
      expect(dot.cx - dot.r).toBeGreaterThanOrEqual(0)
    }
    expect(buildPlantingGeometry(node, ctx).userData.planting.plants).toBe(dots.length)
    expect(dots.length).toBeLessThan(planPlanting(node, FLAT_GROUND).placements.length)
  })

  test('a raised lawn lifts rendered plants without moving or removing their plan centres', () => {
    const node = bed()
    const lawn = SlabNode.parse({
      id: 'slab_raised_lawn',
      parentId: site.id,
      polygon: [
        [-20, -20],
        [20, -20],
        [20, 20],
        [-20, 20],
      ],
      elevation: 0.8,
      thickness: 0.3,
      metadata: { flatwork: 'lawn' },
    })
    const plainContext = context(node)
    const raisedContext = context(node, [lawn])
    const flat = buildPlantingGeometry(node, plainContext)
    const raised = buildPlantingGeometry(node, raisedContext)
    expect(buildPlantingFloorplan(node, raisedContext)).toEqual(
      buildPlantingFloorplan(node, plainContext),
    )
    expect(raised.children.length).toBeGreaterThan(0)
    expect(raised.children.length).toBe(flat.children.length)
    raised.children.forEach((child, i) => {
      const position = (child as Mesh).geometry.getAttribute('position')
      const previous = (flat.children[i] as Mesh).geometry.getAttribute('position')
      expect(position.count).toBe(previous.count)
      for (let vertex = 0; vertex < position.count; vertex++) {
        expect(position.getX(vertex)).toBeCloseTo(previous.getX(vertex), 6)
        expect(position.getZ(vertex)).toBeCloseTo(previous.getZ(vertex), 6)
        expect(position.getY(vertex) - previous.getY(vertex)).toBeCloseTo(0.85, 5)
      }
    })
  })
})

describe('planting registration and editing surfaces', () => {
  test('is a Site element with plan and 3D tools, geometry, panel, move and invalidation', async () => {
    expect(plantingDefinition.kind).toBe('planting')
    expect(plantingDefinition.capabilities.hostable?.parents).toEqual(['site'])
    expect(plantingDefinition.capabilities.drawTool).toBe(true)
    expect(plantingDefinition.floorplanScope).toBe('site')
    expect(plantingDefinition.system).toBeDefined()
    expect(plantingDefinition.geometry).toBe(buildPlantingGeometry)
    expect(plantingDefinition.placement?.family).toBe('draw-area')
    expect(
      PlantingNode.safeParse({ ...plantingDefinition.defaults(), id: 'planting_default' }).success,
    ).toBe(true)
    expect(plantingParametrics.groups.flatMap((g) => g.fields.map((f) => f.key))).toEqual([
      'area',
      'pattern',
      'seed',
      'season',
      'weather',
      'ground',
      'edging',
    ])
    expect(plantingParametrics.trailingSection).toBeDefined()
    expect(plantingParametrics.actions?.map((a) => a.label)).toEqual(['Randomise'])
  })
})

describe('planting atomic scene edits', () => {
  let original: ReturnType<typeof useScene.getState>
  let overrides: ReturnType<typeof useLiveNodeOverrides.getState>
  const frame = globalThis.requestAnimationFrame,
    cancel = globalThis.cancelAnimationFrame
  beforeEach(() => {
    original = useScene.getState()
    overrides = useLiveNodeOverrides.getState()
    globalThis.requestAnimationFrame = (cb) => {
      cb(0)
      return 0
    }
    globalThis.cancelAnimationFrame = () => {}
    useScene.setState({ nodes: nodesOf(site), rootNodeIds: [site.id] } as never)
    useLiveNodeOverrides.getState().clearAll()
    clearSceneHistory()
  })
  afterEach(() => {
    useScene.setState(original)
    useLiveNodeOverrides.setState(overrides)
    globalThis.requestAnimationFrame = frame
    globalThis.cancelAnimationFrame = cancel
    clearSceneHistory()
  })
  test('drawing commits one compact Site child and selects it; refused geometry writes nothing', () => {
    const selected: AnyNodeId[] = [],
      api = createSceneApi(useScene)
    const id = placePlanting(api, outline, (id) => selected.push(id))
    expect(selected).toEqual([id as AnyNodeId])
    expect(
      Object.values(useScene.getState().nodes).filter((n) => n.type === 'planting'),
    ).toHaveLength(1)
    expect(useScene.getState().nodes[id!]).toMatchObject({ parentId: site.id, outline, gen: 1 })
    expect((useScene.getState().nodes[site.id] as SiteNode).children).toContain(id as AnyNodeId)
    const before = useScene.getState().nodes,
      errors: string[] = []
    expect(
      placePlanting(
        api,
        [
          [0, 0],
          [2, 2],
          [0, 2],
          [2, 0],
        ],
        () => {
          throw new Error('Refusal selected a bed')
        },
        site.id,
        (error) => errors.push(error),
      ),
    ).toBeNull()
    expect(errors.length).toBe(1)
    expect(useScene.getState().nodes).toBe(before)
  })
  test('species edits validate before one write, do not mutate the supplied list and reject empty/oversize lists', () => {
    const node = bed()
    useScene.setState({ nodes: nodesOf(site, node) } as never)
    const before = JSON.stringify(node)
    let writes = 0
    const unsubscribe = useScene.subscribe((next, prev) => {
      if (next.nodes !== prev.nodes) writes++
    })
    try {
      expect(
        editPlantingPlants(node.id, (plants) => {
          plants[0]!.height = 2
          return plants
        }),
      ).toBe(true)
      expect(writes).toBe(1)
      expect(JSON.stringify(node)).toBe(before)
      expect(editPlantingPlants(node.id, () => [])).toBe(false)
      expect(
        editPlantingPlants(node.id, (plants) => Array.from({ length: 9 }, () => plants[0]!)),
      ).toBe(false)
      expect(
        editPlantingPlants(node.id, (plants) => {
          plants[0]!.height = 1001
          return plants
        }),
      ).toBe(false)
      expect(writes).toBe(1)
      const live = useScene.getState().nodes[node.id] as PlantingNode
      plantingParametrics.actions![0]!.onClick(live)
      expect(writes).toBe(2)
      expect((useScene.getState().nodes[node.id] as PlantingNode).seed).not.toBe(live.seed)
    } finally {
      unsubscribe()
    }
  })
})

describe('planting dependency invalidation', () => {
  test('ground, footprints and their ancestor transforms invalidate only their Site', () => {
    const node = bed(),
      otherSite = SiteNode.parse({ id: 'site_other' })
    const other = bed({ id: 'planting_other', parentId: otherSite.id })
    const building = BuildingNode.parse({ id: 'building_test', parentId: site.id })
    const level = LevelNode.parse({ id: 'level_test', parentId: building.id, level: 0 })
    const slab = SlabNode.parse({
      id: 'slab_test',
      parentId: level.id,
      polygon: [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ],
    })
    const nodes = nodesOf(site, node, otherSite, other, building, level, slab)
    const first = plantingsOnChangedScene(nodes, new Map())
    expect(first.dirty).toEqual([])
    expect(plantingsOnChangedScene(nodes, first.parts).dirty).toEqual([])
    const changes: AnyNode[] = [
      { ...building, position: [3, 1, 2] },
      { ...building, rotation: [0, Math.PI / 2, 0] },
      { ...level, baseElevation: 0.5 },
      { ...slab, elevation: 0.8 },
      {
        ...slab,
        holes: [
          [
            [-0.5, -0.5],
            [0.5, -0.5],
            [0.5, 0.5],
            [-0.5, 0.5],
          ],
        ],
      },
    ]
    for (const dependency of changes) {
      expect(
        plantingsOnChangedScene({ ...nodes, [dependency.id]: { ...dependency } }, first.parts)
          .dirty,
      ).toEqual([node.id])
    }
    expect(
      plantingsOnChangedScene({ ...nodes, [node.id]: { ...node, seed: 42 } }, first.parts).dirty,
    ).toEqual([])
    const dependencies = plantingFloorplanDependencies(node, nodes)
    for (const dependency of [site, building, level, slab])
      expect(dependencies).toContain(dependency.id)
    expect(dependencies).not.toContain(other.id)
    expect(dependencies).not.toContain(otherSite.id)
    const removed = { ...nodes }
    delete removed[slab.id]
    expect(plantingsOnChangedScene(removed, first.parts).dirty).toEqual([node.id])
  })
})

describe('planting detail by size on screen', () => {
  test('coarser levels draw a prefix of the same triangles, fewer of them, each sprite kept', () => {
    const [chunk] = bedPlants(planPlanting(bed(), FLAT_GROUND))
    const { index, counts } = largestFirst(chunk!.position, chunk!.uv, chunk!.index)
    const triangles = (list: readonly number[]) => {
      const keys: string[] = []
      for (let i = 0; i < list.length; i += 3) keys.push(`${list[i]},${list[i + 1]},${list[i + 2]}`)
      return keys.sort()
    }
    expect(triangles(index)).toEqual(triangles(chunk!.index))
    expect(counts[0]).toBe(index.length)
    for (let level = 1; level < counts.length; level++) {
      expect(counts[level]! % 3).toBe(0)
      expect(counts[level]!).toBeLessThan(counts[level - 1]!)
    }
    expect(counts.at(-1)!).toBeLessThan(index.length / 2)
    // Flowers and leaves alike survive the coarsest level: every sprite drawn at all still is.
    const uv = chunk!.uv
    const cells = (list: readonly number[]) =>
      new Set(
        Array.from({ length: list.length / 3 }, (_, t) => {
          const at = list[t * 3]! * 2
          return `${Math.floor(uv[at]! * 4)},${Math.floor(uv[at + 1]! * 4)}`
        }),
      )
    expect(cells(index.slice(0, counts.at(-1)))).toEqual(cells(index))
  })

  test('every level draws whole cards, heads and clumps, never part of one', () => {
    for (const weather of ['none', 'snow'] as const) {
      const [chunk] = bedPlants(planPlanting(bed({ weather, season: 'autumn' }), FLAT_GROUND))
      if (weather === 'snow') expect(chunk!.snow?.index.length).toBeGreaterThan(0)
      for (const writer of [chunk!, chunk!.seasonal, chunk!.snow]) {
        if (!writer?.index.length) continue
        const { index, counts } = largestFirst(writer.position, writer.uv, writer.index)
        // A part is the triangles that share vertices: each card or head writes its own.
        const part = new Map<number, number>()
        const find = (v: number): number => {
          const up = part.get(v) ?? v
          if (up === v) return v
          const root = find(up)
          part.set(v, root)
          return root
        }
        for (let i = 0; i < index.length; i += 3) {
          const a = find(index[i]!)
          part.set(find(index[i + 1]!), a)
          part.set(find(index[i + 2]!), a)
        }
        const sizes = new Map<number, number>()
        for (let i = 0; i < index.length; i += 3) {
          const root = find(index[i]!)
          sizes.set(root, (sizes.get(root) ?? 0) + 1)
        }
        for (const count of counts) {
          const kept = new Map<number, number>()
          for (let i = 0; i < count; i += 3) {
            const root = find(index[i]!)
            kept.set(root, (kept.get(root) ?? 0) + 1)
          }
          const torn = [...kept].filter(([root, n]) => n !== sizes.get(root)).length
          expect(torn).toBe(0)
        }
      }
    }
  })
})

describe('shared plant shapes', () => {
  test('a copied carpet never reaches past the clearance its placement was checked for', () => {
    const base = PlantingNode.parse({ id: 'planting_reach', area: 4 }).plants[0]!
    let worst = 0
    const habit = 'carpet'
    for (const spread of [0.1, 0.15, 0.3, 0.8])
      for (const tall of [0.1, 0.5]) {
        const height = Math.max(0.05, spread * tall)
        const species = { ...base, habit, layer: 'edge' as const, spread, height, spacing: 0.12 }
        for (let seed = 1; seed < 13; seed++)
          for (const scale of [0.85, 1.15]) {
            const out = plantWriter()
            const at = { x: 0, y: 0, z: 0, species: 0, layer: species.layer, radius: 0, scale }
            writePlantCopy(out, species, { ...at, seed: seed * 7777 }, 0, 1, 'summer', 'none')
            for (let i = 0; i < out.position.length; i += 3)
              worst = Math.max(
                worst,
                Math.hypot(out.position[i]!, out.position[i + 2]!) / plantingClearance(species),
              )
          }
      }
    expect(worst).toBeLessThanOrEqual(1 + 1e-9)
  })

  test('back mounds keep their seeded stature, apart from their spread scale', () => {
    const base = PlantingNode.parse({ id: 'planting_stature', area: 4 }).plants[0]!
    const species = { ...base, layer: 'back' as const, habit: 'mound' as const }
    const top = (seed: number, scale: number) => {
      const out = plantWriter()
      const at = { x: 0, y: 0, z: 0, species: 0, layer: species.layer, radius: 0, scale, seed }
      writePlantCopy(out, species, at, 0, 1, 'summer', 'none')
      let y = 0
      for (let i = 1; i < out.position.length; i += 3) y = Math.max(y, out.position[i]!)
      return y
    }
    const sway = (seed: number, scale: number) => {
      const out = plantWriter()
      const at = { x: 0, y: 0, z: 0, species: 0, layer: species.layer, radius: 0, scale, seed }
      writePlantCopy(out, species, at, 0, 1, 'summer', 'none')
      return Math.max(...out.sway)
    }
    // Both seeds use the same shared shape (seed % 3), but `shell` gives them 0.8 and 1.2 statures.
    const low = 3
    const tall = 0xffffff00
    expect(top(tall, 1) / top(low, 1)).toBeCloseTo(1.2 / 0.8, 1)
    // Spread scale widens a crown; it does not raise its top.
    expect(top(low, 1.15) / top(low, 0.85)).toBeCloseTo(1, 3)
    // Wind moves what was drawn: sway follows the stature, not the spread.
    expect(sway(tall, 1) / sway(low, 1)).toBeCloseTo(1.2 / 0.8, 1)
    expect(sway(low, 1.15) / sway(low, 0.85)).toBeCloseTo(1, 3)
  })
})
