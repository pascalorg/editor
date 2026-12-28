import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  clearSceneHistory,
  createTerrainField,
  defaultTreeSpread,
  encodeTerrainField,
  type GeometryContext,
  nodeRegistry,
  registerNode,
  resolveTreeParameters,
  SITE_GROUND_DEPENDENCY_TYPES,
  SiteNode,
  SlabNode,
  TREE_LIMITS,
  TreeNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { createPlacementFamilyGesture, useDrawingView } from '@pascal-app/editor'
import { disposeObject3DResources, useViewer } from '@pascal-app/viewer'
import { Mesh, MeshStandardMaterial } from 'three'
import {
  siteFloorplanDependencies,
  siteKindsOnChangedGround,
} from '../shared/site-ground-invalidation'
import { treeSkeleton } from './branches'
import { buildTree } from './build'
import { treeDefinition } from './definition'
import { buildTreeFloorplan } from './floorplan'
import { buildTreeFarGeometry, buildTreeGeometry } from './geometry'
import { treeParametrics } from './parametrics'
import { seasonFoliage, treeFoliage } from './season'

const treesOnChangedGround = (nodes: Record<string, AnyNode>, previous: Map<string, unknown[]>) =>
  siteKindsOnChangedGround(nodes, previous, 'tree', SITE_GROUND_DEPENDENCY_TYPES)
const treeFloorplanDependencies = (
  node: Pick<AnyNode, 'parentId'>,
  nodes: Record<string, AnyNode>,
) => siteFloorplanDependencies(node, nodes, SITE_GROUND_DEPENDENCY_TYPES)

const site = SiteNode.parse({ id: 'site_tree_garden' })
const tree = (extra: Partial<TreeNode> = {}) =>
  TreeNode.parse({ id: 'tree_test', parentId: site.id, seed: 37, ...extra })
const nodesOf = (...nodes: AnyNode[]) =>
  Object.fromEntries(nodes.map((node) => [node.id, node])) as Record<AnyNodeId, AnyNode>
function context(node: TreeNode, extra: AnyNode[] = []): GeometryContext {
  const nodes = nodesOf(site, node, ...extra)
  return {
    parent: nodes[site.id],
    children: [],
    siblings: [],
    sceneNodes: nodes,
    resolve: (id: AnyNodeId) => nodes[id],
  } as unknown as GeometryContext
}
function onlyMesh(group: ReturnType<typeof buildTreeGeometry>): Mesh {
  expect(group.children).toHaveLength(1)
  const mesh = group.children[0]
  if (!(mesh instanceof Mesh)) throw new Error('A tree level must be one mesh')
  return mesh
}

describe('tree render and plan adapters', () => {
  test('one indexed near mesh uses ordinary lit vertex colours and casts shadows', () => {
    const node = tree()
    const group = buildTreeGeometry(node, context(node))
    try {
      const mesh = onlyMesh(group)
      expect(mesh.name).toBe('tree-near')
      expect(mesh.material).toBeInstanceOf(MeshStandardMaterial)
      expect((mesh.material as MeshStandardMaterial).vertexColors).toBe(true)
      expect(Object.keys(mesh.geometry.attributes).sort()).toEqual([
        'color',
        'normal',
        'position',
        'uv',
      ])
      const material = mesh.material as MeshStandardMaterial
      expect(material.alphaTest).toBeGreaterThan(0)
      expect(material.transparent || material.alphaToCoverage).toBe(false)
      expect(material.map?.generateMipmaps).toBe(true)
      const texels = material.map?.image.data as Uint8Array
      let gaps = 0,
        solid = 0
      for (let i = 3; i < texels.length; i += 4) {
        if (texels[i] === 0) gaps++
        if (texels[i] === 255) solid++
      }
      expect(gaps).toBeGreaterThan(texels.length / 40)
      expect(solid).toBeGreaterThan(texels.length / 40)
      expect(mesh.geometry.attributes.uv?.count).toEqual(mesh.geometry.attributes.position?.count)
      expect(mesh.geometry.index?.count).toBeGreaterThan(0)
      expect(mesh.geometry.index?.count ?? Infinity).toBeLessThanOrEqual(12_000 * 3)
      expect(mesh.castShadow && mesh.receiveShadow).toBe(true)
      expect(mesh.geometry.boundingBox).not.toBeNull()
      expect(mesh.geometry.boundingSphere).not.toBeNull()
    } finally {
      disposeObject3DResources(group)
    }
  })

  test('positions and ground height do not duplicate or translate identical root-local geometry', () => {
    const first = tree({ position: [3, 0, 4] })
    const second = tree({ id: 'tree_second', position: [-8, 0, 9] })
    const field = createTerrainField({ origin: [0, 0], spacing: 1, cols: 9, rows: 9 })
    for (let row = 0; row < field.rows; row++)
      for (let col = 0; col < field.cols; col++)
        field.heights[row * field.cols + col] = col * 10 + row * 20
    const slopedSite = SiteNode.parse({ ...site, terrain: encodeTerrainField(field) })
    const firstGroup = buildTreeGeometry(first, context(first, [slopedSite]))
    const secondGroup = buildTreeGeometry(second, context(second))
    try {
      const firstMesh = onlyMesh(firstGroup)
      const secondMesh = onlyMesh(secondGroup)
      expect(firstMesh.geometry).toBe(secondMesh.geometry)
      expect(firstGroup.position.toArray()).toEqual([0, 0, 0])
      expect(firstMesh.position.x).toBe(0)
      expect(firstMesh.position.z).toBe(0)
      expect(firstMesh.position.y).toBeCloseTo(1.1, 8)
      expect(secondMesh.position.y).toBeCloseTo(-0.05, 8)
      expect(first.position).toEqual([3, 0, 4])
      expect(firstMesh.geometry.boundingBox?.min.x).toBeLessThan(0)
      expect(firstMesh.geometry.boundingBox?.max.x).toBeGreaterThan(0)
    } finally {
      disposeObject3DResources(firstGroup)
      disposeObject3DResources(secondGroup)
    }
  })

  test('produces finite buffers for sapling min and tall max bounds', () => {
    for (const [heightM, spreadM] of [
      [TREE_LIMITS.minHeight, TREE_LIMITS.minSpread],
      [TREE_LIMITS.maxHeight, TREE_LIMITS.maxSpread],
    ]) {
      const group = buildTreeGeometry(
        tree({ heightM, spreadM }),
        context(tree({ heightM, spreadM })),
      )
      try {
        const mesh = onlyMesh(group)
        const position = mesh.geometry.getAttribute('position')
        const normal = mesh.geometry.getAttribute('normal')
        expect(position.count).toBeGreaterThan(0)
        expect(Array.from(position.array).every(Number.isFinite)).toBe(true)
        expect(Array.from(normal.array).every(Number.isFinite)).toBe(true)
      } finally {
        disposeObject3DResources(group)
      }
    }
  })

  test('support edits reuse the root-local geometry and change only the derived base', () => {
    const node = tree({ position: [4, 0, 5] })
    const lawn = SlabNode.parse({
      parentId: site.id,
      polygon: [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
      ],
      elevation: 0.8,
    })
    const flat = buildTreeGeometry(node, context(node))
    const raised = buildTreeGeometry(node, context(node, [lawn]))
    try {
      expect(onlyMesh(flat).geometry).toBe(onlyMesh(raised).geometry)
      expect(onlyMesh(raised).position.y).toBeCloseTo(0.8, 8)
      expect(buildTreeFloorplan(node, context(node, [lawn]))).toEqual(
        buildTreeFloorplan(node, context(node)),
      )
    } finally {
      disposeObject3DResources(flat)
      disposeObject3DResources(raised)
    }
  })

  test('the explicit far builder remains one ordinary mesh under its triangle budget', () => {
    const node = tree()
    const near = buildTreeGeometry(node, context(node))
    const far = buildTreeFarGeometry(node, context(node))
    try {
      const mesh = onlyMesh(far)
      expect(mesh.name).toBe('tree-far')
      expect(mesh.geometry.index?.count ?? Infinity).toBeLessThanOrEqual(600 * 3)
      expect(mesh.geometry).not.toBe(onlyMesh(near).geometry)
      expect(mesh.material).toBeInstanceOf(MeshStandardMaterial)
    } finally {
      disposeObject3DResources(near)
      disposeObject3DResources(far)
    }
  })

  test('every reserved sprig card is written, so atlas UVs match the vertices', () => {
    // A batch copies each attribute at the position count; one stray card breaks the upload.
    for (const form of ['conifer', 'round', 'weeping'] as const)
      for (const [heightM, spreadM] of [
        [3, 5.7],
        [3, 10],
        [6, 6.4],
        [12.4, 14],
      ] as const)
        for (const seed of [1, 3]) {
          const { near, far } = buildTree({
            ...{ form, seed, heightM, spreadM, foliage: '#609343' },
            ...{ density: 1, branchDensity: 0.5, leafScale: 1.48 },
          })
          for (const mesh of [near, far])
            expect(mesh.barkUV.length / 2 + mesh.sprigs.length * mesh.sprigCorners).toBe(
              mesh.position.length / 3,
            )
        }
  })

  test('disposing one tree preserves its shared peer; the last owner disposes once', () => {
    const first = buildTreeGeometry(tree(), context(tree()))
    const second = buildTreeGeometry(tree({ id: 'tree_peer' }), context(tree()))
    const shared = onlyMesh(first).geometry
    let disposals = 0
    shared.addEventListener('dispose', () => disposals++)
    disposeObject3DResources(first)
    expect(disposals).toBe(0)
    expect(onlyMesh(second).geometry).toBe(shared)
    disposeObject3DResources(first)
    expect(disposals).toBe(0)
    disposeObject3DResources(second)
    expect(disposals).toBe(1)
    const rebuilt = buildTreeGeometry(tree(), context(tree()))
    expect(onlyMesh(rebuilt).geometry).not.toBe(shared)
    disposeObject3DResources(rebuilt)
  })

  test('a bark photo keeps the shape and swaps only the wood colour and atlas', () => {
    expect(tree().bark).toBe('pear')
    const plain = onlyMesh(buildTreeGeometry(tree(), context(tree())))
    const oak = onlyMesh(buildTreeGeometry(tree({ bark: 'oak' }), context(tree())))
    expect(oak.geometry).not.toBe(plain.geometry)
    expect(oak.geometry.attributes.position!.array).toEqual(
      plain.geometry.attributes.position!.array,
    )
    expect(oak.geometry.attributes.uv!.array).toEqual(plain.geometry.attributes.uv!.array)
    const material = (mesh: Mesh) => mesh.material as MeshStandardMaterial
    expect(material(oak).map).not.toBe(material(plain).map)
    // Wood keeps its shading but loses the painted bark's brown; leaves stay as they were.
    const plainColour = plain.geometry.attributes.color!.array
    const oakColour = oak.geometry.attributes.color!.array
    expect(oakColour[0]! / oakColour[2]!).toBeCloseTo(1, 5)
    expect(plainColour[0]! / plainColour[2]!).toBeGreaterThan(1.2)
    const last = plainColour.length - 1
    expect(oakColour[last]).toBe(plainColour[last])
    disposeObject3DResources(plain.parent!)
    disposeObject3DResources(oak.parent!)
  })

  test('leaf scale resizes only the sprig cards', () => {
    const input = {
      form: 'round',
      heightM: 8,
      foliage: '#609343',
      density: 0.85,
      seed: 1,
      gen: 1,
    } as const
    const plain = buildTree(input).near
    const big = buildTree({ ...input, leafScale: 2 }).near
    const wood = plain.barkUV.length / 2
    expect(big.barkUV.length / 2).toBe(wood)
    // Bigger cards need a wider margin, so the wood reaches less far to keep the spread.
    const reach = (mesh: typeof plain) => {
      let max = 0
      for (let i = 0; i < wood * 3; i += 3)
        max = Math.max(max, Math.hypot(mesh.position[i]!, mesh.position[i + 2]!))
      return max
    }
    expect(reach(big)).toBeLessThan(reach(plain))
    // Average first edge of each card, measured before the crown trims far twigs.
    const edge = (mesh: typeof plain) => {
      let sum = 0
      const cards = (mesh.position.length / 3 - wood) / mesh.sprigCorners
      for (let card = 0; card < cards; card++) {
        const a = (wood + card * mesh.sprigCorners) * 3
        const b = a + 3
        sum += Math.hypot(
          mesh.position[a]! - mesh.position[b]!,
          mesh.position[a + 1]! - mesh.position[b + 1]!,
          mesh.position[a + 2]! - mesh.position[b + 2]!,
        )
      }
      return sum / cards
    }
    expect(edge(big) / edge(plain)).toBeGreaterThan(1.6)
    expect(edge(big) / edge(plain)).toBeLessThan(2.05)
  })

  test('trunk thickness scales the trunk and every branch together', () => {
    const input = {
      form: 'round',
      heightM: 8,
      foliage: '#609343',
      density: 0.85,
      seed: 1,
      gen: 1,
    } as const
    const plain = treeSkeleton(resolveTreeParameters(input))
    const thick = treeSkeleton(resolveTreeParameters({ ...input, trunkThickness: 2 }))
    const wood = (tree: typeof plain) => [...tree.trunks, ...tree.scaffolds, ...tree.branches]
    expect(wood(thick).length).toBe(wood(plain).length)
    wood(plain).forEach((branch, i) => {
      expect(wood(thick)[i]!.radius / branch.radius).toBeCloseTo(2, 6)
      expect(wood(thick)[i]!.tipRadius / branch.tipRadius).toBeCloseTo(2, 6)
    })
    expect(thick.shoots).toEqual(plain.shoots)
  })

  test('the Site symbol is a spread-sized canopy circle and a smaller trunk dot', () => {
    const node = tree({ position: [11, 0, -7], spreadM: 6, foliage: '#c26832' })
    const symbol = buildTreeFloorplan(node, context(node))
    if (symbol.kind !== 'group') throw new Error('Missing grouped tree symbol')
    expect(symbol.children).toHaveLength(2)
    expect(symbol.children[0]).toMatchObject({
      kind: 'circle',
      cx: 11,
      cy: -7,
      r: 3,
      fill: '#c26832',
      stroke: '#526443',
      strokeWidth: 1,
      vectorEffect: 'non-scaling-stroke',
    })
    const dot = symbol.children[1]
    if (dot?.kind !== 'circle') throw new Error('Missing trunk dot')
    expect([dot.cx, dot.cy]).toEqual([11, -7])
    expect(dot.r).toBeGreaterThan(0)
    expect(dot.r).toBeLessThan(3)
    const selected = buildTreeFloorplan(node, {
      ...context(node),
      viewState: {
        selected: true,
        palette: { selectedFill: '#abcdef', selectedStroke: '#123456' },
      },
    } as GeometryContext)
    if (selected.kind !== 'group') throw new Error('Missing selected tree symbol')
    expect(selected.children[0]).toMatchObject({ fill: '#abcdef', stroke: '#123456' })
  })

  test('an omitted spread has the same crown and geometry as the derived default', () => {
    const node = tree({ form: 'upright', heightM: 12 })
    const explicit = tree({ ...node, spreadM: defaultTreeSpread('upright', 12) })
    expect(buildTreeFloorplan(node, context(node))).toEqual(
      buildTreeFloorplan(explicit, context(explicit)),
    )
    const first = buildTreeGeometry(node, context(node))
    const second = buildTreeGeometry(explicit, context(explicit))
    expect(onlyMesh(first).geometry).toBe(onlyMesh(second).geometry)
    disposeObject3DResources(first)
    disposeObject3DResources(second)
  })
})

describe('tree editing', () => {
  let restore = () => {}
  beforeEach(() => {
    const original = {
      scene: useScene.getState(),
      overrides: useLiveNodeOverrides.getState(),
      viewer: useViewer.getState(),
      drawing: useDrawingView.getState(),
      frame: globalThis.requestAnimationFrame,
      cancel: globalThis.cancelAnimationFrame,
    }
    const restoreRegistry = nodeRegistry._snapshot()
    restore = () => {
      restoreRegistry()
      useScene.setState(original.scene)
      useLiveNodeOverrides.setState(original.overrides)
      useViewer.setState(original.viewer)
      useDrawingView.setState(original.drawing)
      globalThis.requestAnimationFrame = original.frame
      globalThis.cancelAnimationFrame = original.cancel
      clearSceneHistory()
    }
    globalThis.requestAnimationFrame = (callback) => {
      callback(0)
      return 0
    }
    globalThis.cancelAnimationFrame = () => {}
    useScene.setState({ nodes: nodesOf(site), rootNodeIds: [site.id], readOnly: false })
    useLiveNodeOverrides.getState().clearAll()
    useScene.temporal.getState().resume()
    clearSceneHistory()
  })
  afterEach(() => restore())

  test('hand placement creates one Site child at Y=0 and selects it in one undo step', () => {
    if (!nodeRegistry.has('tree')) registerNode(treeDefinition)
    const definition = nodeRegistry.get('tree')?.placement
    if (!definition || definition.family) throw new Error('Expected shared tree placement')
    const controller = createPlacementFamilyGesture({ node: tree(), definition })
    const gesture = controller.start()
    gesture.preview({ point: [8, 0, -4], parentId: site.id, view: '2d', gridStep: 0 })
    gesture.commit()
    const id = controller.committedId()
    if (!id) throw new Error('Expected a planted tree')
    const selected = controller.selection()
    expect(selected).toEqual([id])
    expect(useScene.getState().nodes[id]).toMatchObject({
      type: 'tree',
      parentId: site.id,
      position: [8, 0, -4],
    })
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(useScene.getState().nodes[id]).toBeUndefined()
  })
})

test('ground invalidation and plan dependencies remain restricted to the owning Site', () => {
  const node = tree()
  const otherSite = SiteNode.parse({ id: 'site_other_tree' })
  const other = tree({ id: 'tree_other', parentId: otherSite.id })
  const slab = SlabNode.parse({
    parentId: site.id,
    polygon: [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ],
  })
  const nodes = nodesOf(site, node, otherSite, other, slab)
  const initial = treesOnChangedGround(nodes, new Map())
  expect(initial.dirty).toEqual([])
  expect(treesOnChangedGround(nodes, initial.parts).dirty).toEqual([])
  expect(
    treesOnChangedGround({ ...nodes, [slab.id]: { ...slab, elevation: 0.8 } }, initial.parts).dirty,
  ).toEqual([node.id])
  expect(
    treesOnChangedGround({ ...nodes, [node.id]: { ...node, seed: 42 } }, initial.parts).dirty,
  ).toEqual([])
  expect(treeFloorplanDependencies(node, nodes)).toEqual([site.id, slab.id])
})

test('picking a season in the inspector sets the foliage to that season', () => {
  const summer = TreeNode.parse({ form: 'conifer', foliage: '#123456' })
  const winter = { ...summer, season: 'winter' as const }
  expect(treeParametrics.derive?.(winter, { season: 'winter' }, summer)).toEqual({
    foliage: seasonFoliage('conifer', 'winter'),
  })
  // Re-picking the same season, or editing anything else, keeps a tuned colour.
  expect(treeParametrics.derive?.(summer, { season: 'summer' }, summer)).toEqual({})
  expect(treeParametrics.derive?.(summer, { foliage: '#654321' }, summer)).toEqual({})
})

test('a season turns the leaves and keeps the wood', () => {
  const tree = (form: 'round' | 'conifer', season: 'spring' | 'summer' | 'autumn' | 'winter') =>
    buildTree({
      form,
      heightM: 9,
      foliage: seasonFoliage(form, season),
      density: 0.85,
      seed: 7,
      gen: 1,
      season,
    })
  const woodOf = (mesh: ReturnType<typeof buildTree>['near']) =>
    mesh.position.slice(0, (mesh.barkUV.length / 2) * 3)
  const cards = (mesh: ReturnType<typeof buildTree>['near']) => mesh.sprigs.length
  // Mean red over green of the leaf vertices: warm in autumn, green in summer.
  const warmth = (mesh: ReturnType<typeof buildTree>['near']) => {
    let red = 0
    let green = 0
    for (let i = (mesh.barkUV.length / 2) * 3; i < mesh.color.length; i += 3) {
      red += mesh.color[i] as number
      green += mesh.color[i + 1] as number
    }
    return red / green
  }
  const summer = tree('round', 'summer')
  for (const season of ['spring', 'autumn', 'winter'] as const)
    expect(woodOf(tree('round', season).near)).toEqual(woodOf(summer.near))
  expect(cards(tree('round', 'winter').near)).toBeLessThan(cards(summer.near) * 0.03)
  expect(cards(tree('round', 'spring').near)).toBeLessThan(cards(summer.near))
  expect(warmth(tree('round', 'autumn').near)).toBeGreaterThan(warmth(summer.near) * 2)
  // Needles stay all winter.
  expect(cards(tree('conifer', 'winter').near)).toBe(cards(tree('conifer', 'summer').near))
})

test('switching between broadleaf and conifer moves the season colour, not a picked one', () => {
  const autumn = tree({ season: 'autumn', foliage: seasonFoliage('round', 'autumn') })
  const conifer = { ...autumn, form: 'conifer' as const }
  expect(treeParametrics.derive?.(conifer, { form: 'conifer' }, autumn)).toEqual({
    foliage: seasonFoliage('conifer', 'autumn'),
  })
  const spreading = { ...autumn, form: 'spreading' as const }
  expect(treeParametrics.derive?.(spreading, { form: 'spreading' }, autumn)).toEqual({})
  const picked = { ...autumn, foliage: '#654321' }
  expect(
    treeParametrics.derive?.({ ...picked, form: 'conifer' }, { form: 'conifer' }, picked),
  ).toEqual({})
})

test('a season set outside the inspector colours a tree left in the default green', () => {
  const autumn = tree({ season: 'autumn' })
  expect(treeFoliage(autumn)).toBe(seasonFoliage('round', 'autumn'))
  expect(treeFoliage({ ...autumn, foliage: '#654321' })).toBe('#654321')
  const leaves = (input: Parameters<typeof buildTree>[0]) => buildTree(input).near.color
  expect(leaves(autumn)).toEqual(leaves({ ...autumn, foliage: seasonFoliage('round', 'autumn') }))
})

test('no conifer bough collapses at any branch density', () => {
  for (let seed = 1; seed <= 12; seed++)
    for (let step = 0; step <= 20; step++) {
      const input = resolveTreeParameters(tree({ form: 'conifer', seed, branchDensity: step / 20 }))
      for (const bough of treeSkeleton(input).scaffolds) {
        const [a, b] = [bough.points[0]!, bough.points.at(-1)!]
        expect(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])).toBeGreaterThan(0.01)
      }
    }
})

test('leaf scale leaves the wood of a bare tree alone', () => {
  const bare = (leafScale: number) =>
    buildTree(tree({ heightM: 6, density: 0, leafScale })).near.position
  expect(bare(0.25)).toEqual(bare(3))
})
