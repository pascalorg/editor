import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  CEILING_DRAW_OFFSET,
  matchScriptSlotsToLibrary,
  resolveCeilingHeight,
  scriptInteractive,
  scriptSource,
} from '@pascal-app/core'
import {
  addObject,
  applySceneChanges,
  editedScriptParams,
  verifyScene,
} from '@pascal-app/core/agent-operations'
import {
  BuildingNode,
  CeilingNode,
  GeometryArtifactManifest,
  ItemNode,
  LevelNode,
  SlabNode,
  WallNode,
} from '@pascal-app/core/schema'
import {
  AnimationMixer,
  Box3,
  BoxGeometry,
  Color,
  DoubleSide,
  FrontSide,
  Group,
  type InstancedMesh,
  LoopOnce,
  Mesh,
  MeshStandardMaterial,
  PlaneGeometry,
  Vector3,
} from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { CHEF_LAMP_SCRIPT } from './__fixtures__/ceiling-lamp'
import { FITTED_CABINET_SCRIPT } from './__fixtures__/fitted-cabinet'
import { SLIDING_DOOR_SCRIPT } from './__fixtures__/sliding-door'
import { CINEMA_SCREEN_SCRIPT } from './__fixtures__/wall-screen'
import { finishBuild, inspectGeometryUvs } from './compile'
import { compileGeometryScript, hasDegenerateUvs } from './index'

const SASH = `
import * as THREE from 'three'
export const mount = 'wall'
export default function build() {
  const g = new THREE.Group()
  const sash = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 0.05), new THREE.MeshStandardMaterial())
  sash.name = 'sash'
  g.add(sash)
  const times = [0, 1]
  g.animations = [new THREE.AnimationClip('open', 1, [new THREE.VectorKeyframeTrack('sash.position', times, [0, 0, 0, 0, 0.7, 0])])]
  return g
}
`

const plane = (side: string) => `
import * as THREE from 'three'
export default function build() {
  const g = new THREE.Group()
  const curtain = new THREE.Mesh(new THREE.PlaneGeometry(1, 2), new THREE.MeshStandardMaterial({ side: THREE.${side} }))
  curtain.position.y = 1
  g.add(curtain)
  return g
}
`

describe('compiled texture coordinates', () => {
  test('repairs bare meshes before export and keeps raw primitive diagnostics available', async () => {
    const code = `export default function build({ THREE: T }) {
      const cloth = new T.MeshStandardMaterial({ name: 'slot_velvet' })
      const bare = new T.PlaneGeometry().deleteAttribute('uv')
      const helper = new T.Mesh(bare)
      helper.name = 'collider'
      return new T.Group().add(new T.Mesh(bare, cloth), new T.Mesh(new T.PlaneGeometry(), cloth), helper)
    }`
    const result = await compileGeometryScript({ code })
    expect(result.diagnostics).toEqual([])
    const healed = { missingTexcoord0: 0, missingAoTexcoord: 0, missingUv2Slots: [] }
    expect(result.manifest.uv).toMatchObject(healed)
    expect(scriptSource(result).manifest.uv).toEqual(result.manifest.uv)
    expect(GeometryArtifactManifest.parse(result.manifest).triangles).toBe(4)
    const { scene } = await new GLTFLoader().parseAsync(result.glb, '')
    const visible = scene.getObjectsByProperty('isMesh', true).filter((m) => m.name !== 'collider')
    expect(visible).not.toBeEmpty()
    for (const mesh of visible) expect(hasDegenerateUvs((mesh as Mesh).geometry)).toBe(false)
    const raw = await compileGeometryScript({ code, pipeline: { autoUv: false } })
    const { diagnostics, uv } = inspectGeometryUvs(raw.glb)
    expect(uv).toMatchObject({ primitiveCount: 2, missingTexcoord0: 1 })
    expect(diagnostics).toHaveLength(1)
    const [warning] = diagnostics
    expect(warning).toMatchObject({ code: 'missing_texcoord_0', severity: 'warning' })
    expect(warning).toMatchObject({ slot: 'velvet', attribute: 'TEXCOORD_0' })
    expect(warning).toMatchObject({ mesh: 0, primitive: 0 })
  })

  test('AO uses the channel selected by the material, including uv2 on TEXCOORD_2', async () => {
    const result = await compileGeometryScript({
      code: plane('FrontSide'),
      pipeline: { autoUv: false },
    })
    expect(result.diagnostics).toEqual([])
    const bytes = new DataView(result.glb)
    const json = JSON.parse(
      new TextDecoder().decode(new Uint8Array(result.glb, 20, bytes.getUint32(12, true))),
    )
    const inspect = (texCoord: number) => {
      json.materials[0].occlusionTexture = { index: 0, texCoord }
      const chunk = new TextEncoder().encode(JSON.stringify(json))
      const glb = new Uint8Array(20 + chunk.length)
      glb.set(new Uint8Array(result.glb, 0, 20))
      const header = new DataView(glb.buffer)
      header.setUint32(8, glb.length, true)
      header.setUint32(12, chunk.length, true)
      glb.set(chunk, 20)
      return inspectGeometryUvs(glb.buffer)
    }
    expect(inspect(0).diagnostics).toEqual([])
    expect(inspect(2).diagnostics).toMatchObject([
      { severity: 'warning', code: 'missing_ao_texcoord', attribute: 'TEXCOORD_2' },
    ])
    const attrs = json.meshes[0].primitives[0].attributes
    attrs.TEXCOORD_2 = attrs.TEXCOORD_0
    expect(inspect(2).diagnostics).toEqual([])
  })
})

describe('material sides', () => {
  const triangles = (mesh: Mesh) =>
    (mesh.geometry.index?.count ?? mesh.geometry.getAttribute('position').count) / 3
  const build = async (side: string) => {
    const { glb, manifest } = await compileGeometryScript({ code: plane(side) })
    const gltf = await new GLTFLoader().parseAsync(glb, '')
    const mesh = gltf.scene.getObjectByProperty('isMesh', true) as Mesh
    return { mesh, manifest, material: mesh.material as MeshStandardMaterial }
  }

  test('a double-sided plane is exported with its back face baked in, front side only', async () => {
    const { mesh, manifest, material } = await build('DoubleSide')
    expect(triangles(mesh)).toBe(4)
    expect(manifest.triangles).toBe(4)
    expect(material.side).toBe(FrontSide)
    const normals = mesh.geometry.getAttribute('normal')
    expect(normals.getZ(0)).toBeCloseTo(1)
    expect(normals.getZ(normals.count - 1)).toBeCloseTo(-1)
  })

  test('a front-side plane is exported as authored', async () => {
    const { mesh, manifest, material } = await build('FrontSide')
    expect(triangles(mesh)).toBe(2)
    expect(manifest.triangles).toBe(2)
    expect(material.side).toBe(FrontSide)
  })

  test('every mesh sharing a double-sided material gets its back face', async () => {
    const { glb, manifest } = await compileGeometryScript({
      code: `
import * as THREE from 'three'
export default function build() {
  const g = new THREE.Group()
  const fabric = new THREE.MeshStandardMaterial({ side: THREE.DoubleSide })
  for (const x of [-0.6, 0.6]) {
    const curtain = new THREE.Mesh(new THREE.PlaneGeometry(1, 2), fabric)
    curtain.position.set(x, 1, 0)
    g.add(curtain)
  }
  return g
}
`,
    })
    expect(manifest.triangles).toBe(8)
    const gltf = await new GLTFLoader().parseAsync(glb, '')
    const meshes: Mesh[] = []
    gltf.scene.traverse((object) => {
      if ((object as Mesh).isMesh) meshes.push(object as Mesh)
    })
    expect(meshes.reduce((sum, mesh) => sum + triangles(mesh), 0)).toBe(8)
    // Seen from behind, each curtain still has a face pointing at the eye.
    for (const x of [-0.6, 0.6]) {
      const behind = meshes.some((mesh) => {
        const position = mesh.geometry.getAttribute('position')
        const normal = mesh.geometry.getAttribute('normal')
        for (let i = 0; i < position.count; i++)
          if (Math.abs(position.getX(i) - x) <= 0.5 && normal.getZ(i) < -0.99) return true
        return false
      })
      expect(behind).toBe(true)
    }
  })

  test('shared non-indexed geometry stays live through baking and welding', async () => {
    const built = new Group()
    const source = new PlaneGeometry(1, 2).toNonIndexed()
    const meshes = [DoubleSide, FrontSide, FrontSide].map((side, i) => {
      const mesh = new Mesh(source, new MeshStandardMaterial({ side, color: i + 1 }))
      mesh.position.x = i
      built.add(mesh)
      return mesh
    })
    const ownersAtDisposal: number[] = []
    source.addEventListener('dispose', () => {
      ownersAtDisposal.push(meshes.filter((mesh) => mesh.geometry === source).length)
    })
    const { glb } = await finishBuild({
      built,
      mount: 'floor',
      specs: [],
      params: {},
      code: '',
      language: 'three',
    })
    expect(ownersAtDisposal).toEqual([0])
    const gltf = await new GLTFLoader().parseAsync(glb, '')
    const counts: number[] = []
    gltf.scene.traverse((object) => {
      if (object instanceof Mesh) counts.push(triangles(object))
    })
    expect(counts.sort()).toEqual([2, 2, 4])
  })

  test('a back-side plane becomes the flipped copy only', async () => {
    const { mesh, manifest, material } = await build('BackSide')
    expect(triangles(mesh)).toBe(2)
    expect(manifest.triangles).toBe(2)
    expect(material.side).toBe(FrontSide)
    expect(mesh.geometry.getAttribute('normal').getZ(0)).toBeCloseTo(-1)
  })
})

const SCONCE = (glow: string) => `
import * as THREE from 'three'
export default function build() {
  const g = new THREE.Group()
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.3, 0.1), new THREE.MeshStandardMaterial())
  body.position.set(2, 1.5, 0)
  g.add(body)
  const wash = new THREE.SpotLight('#ffd9a0', 3, 4, Math.PI / 6, 0.5)
  wash.name = 'light:wash'
  wash.position.set(2, 1.6, 0.05)
  wash.target.position.set(2, 3, 0.05)
  wash.castShadow = true
  wash.userData.glow = ${glow}
  g.add(wash)
  return g
}
`

describe('lights', () => {
  test('a spot keeps its aim, cone, softness, shadows and glow', async () => {
    const { manifest } = await compileGeometryScript({ code: SCONCE('{ size: 0.15 }') })
    // Lights stay manifest entries on the node; the sconce's body still gets visual tiers.
    expect(manifest.lods).toMatchObject({ version: 1 })
    expect(manifest.lights).toEqual([
      {
        id: 'wash',
        position: expect.any(Array),
        color: '#ffd9a0',
        intensity: 3,
        distance: 4,
        spot: { direction: [0, 1, 0], angle: 60, softness: 0.5 },
        shadows: true,
        glow: { size: 0.15, strength: 1 },
      },
    ])
    expect(scriptInteractive(manifest)?.effects[0]).toMatchObject({
      kind: 'light',
      spot: { direction: [0, 1, 0], angle: 60 },
      shadows: true,
      glow: { size: 0.15 },
    })
  })

  test('a glow without a size is refused, naming the light', async () => {
    await expect(compileGeometryScript({ code: SCONCE('{ strength: 2 }') })).rejects.toThrow(
      'Light "wash": glow must be',
    )
  })
})

describe('clips', () => {
  test('a clip is stored ending on its last pose, not wrapped to its first', async () => {
    const { glb } = await compileGeometryScript({ code: SASH })
    const gltf = await new GLTFLoader().parseAsync(glb, '')
    const track = gltf.animations[0]!.tracks.find((t) => t.name.endsWith('.position'))!
    const start = track.values[1]!
    const end = track.values[track.values.length - 2]!
    expect(end - start).toBeCloseTo(0.7, 3)
  })
})

test('ceiling artifacts hang below their attachment while floor and wall origins stay unchanged', async () => {
  const level = LevelNode.parse({ id: 'level_mount', height: 3.6 })
  const ceiling = CeilingNode.parse({
    id: 'ceiling_mount',
    parentId: level.id,
    polygon: [
      [-5, -5],
      [5, -5],
      [5, 5],
      [-5, 5],
    ],
  })
  const plane =
    resolveCeilingHeight(ceiling, {
      [level.id]: level,
      [ceiling.id]: ceiling,
    }) - CEILING_DRAW_OFFSET
  for (const mount of ['ceiling', 'floor', 'wall', 'wall-side']) {
    const compiled = await compileGeometryScript({
      code: `export const mount = '${mount}';
      export default function build({ THREE }) {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 0.8, 1));
        mesh.position.set(3, 4, 5);
        return mesh;
      }`,
    })
    const artifact = await new GLTFLoader().parseAsync(compiled.glb, '')
    artifact.scene.position.y = plane
    const bounds = new Box3().setFromObject(artifact.scene)
    expect(bounds.getSize(new Vector3()).toArray()).toEqual([2, expect.closeTo(0.8), 1])
    expect(compiled.manifest.bounds.min[1]).toBe(mount === 'ceiling' ? -0.8 : 0)
    expect(compiled.manifest.bounds.max[1]).toBe(mount === 'ceiling' ? 0 : 0.8)
    expect(bounds.min.y).toBeCloseTo(plane - (mount === 'ceiling' ? 0.8 : 0))
    expect(bounds.max.y).toBeCloseTo(plane + (mount === 'ceiling' ? 0 : 0.8))
    expect(compiled.manifest.bounds.min[2]).toBe(mount === 'wall-side' ? 0 : -0.5)
    expect(compiled.manifest.bounds.max[2]).toBe(mount === 'wall-side' ? 1 : 0.5)
  }
})

test('the owner screen compiles back-anchored, while a reversed back mount crosses its wall', async () => {
  const compiled = await compileGeometryScript({ code: CINEMA_SCREEN_SCRIPT })
  expect(compiled.mount).toBe('wall-side')
  expect(compiled.manifest.bounds).toEqual({
    min: [-3.3, 0, expect.closeTo(0, 6)],
    max: [3.3, 2.5, 0.3325],
  })
  const level = LevelNode.parse({ id: 'level_screen', height: 3.8 })
  const wall = WallNode.parse({
    id: 'wall_screen',
    parentId: level.id,
    start: [-3, 3],
    end: [-12, 3],
    thickness: 0.22,
  })
  const screen = ItemNode.parse({
    id: 'item_screen',
    parentId: wall.id,
    side: 'back',
    position: [4.5, 0.55, 0],
    source: scriptSource(compiled),
    asset: {
      id: 'screen',
      name: 'Cinema projection screen and acoustic surround',
      category: 'media wall',
      thumbnail: '',
      src: 'asset://screen',
      attachTo: 'wall-side',
      dimensions: [6.6, 2.5, 0.3325],
    },
  })
  const artifact = await new GLTFLoader().parseAsync(compiled.glb, '')
  artifact.scene.position.z = -0.11
  const observed = new Box3().setFromObject(artifact.scene)
  expect(observed.min.z).toBeCloseTo(-0.11, 6)
  expect(observed.max.z).toBeCloseTo(0.2225, 6)
  const nodes = Object.fromEntries([level, wall, screen].map((node) => [node.id, node]))
  const issues = verifyScene(nodes, {}, { activeLevelId: level.id }).result.issues
  expect(issues).toContainEqual(
    expect.objectContaining({
      type: 'item_through_wall',
      beyondOppositeFaceMeters: expect.closeTo(0.1125, 6),
    }),
  )
  screen.rotation[1] = Math.PI
  expect(
    (
      verifyScene(nodes, {}, { activeLevelId: level.id }).result.issues as { type: string }[]
    ).filter((issue) => /^item_(wall_|through_wall|faces_wall)/.test(issue.type)),
  ).toEqual([])
  const initial = { [level.id]: level, [wall.id]: wall }
  const added = addObject(
    initial,
    {
      compiled,
      parentId: wall.id,
      side: 'back',
      position: [4.5, 0.55, 0],
      reason: 'Cinema projection screen and acoustic surround.',
    },
    { activeLevelId: level.id },
  )
  const placed = applySceneChanges(initial, added.changes)
  expect(ItemNode.parse(placed[added.result.nodeId as string]).rotation).toEqual([0, Math.PI, 0])
  expect(
    (
      verifyScene(placed, {}, { activeLevelId: level.id }).result.issues as { type: string }[]
    ).filter((issue) => /^item_(wall_|through_wall|faces_wall)/.test(issue.type)),
  ).toEqual([])
})

test('the rebuilt chef lamp hangs down and verification observes its saved upward-built bounds', async () => {
  const compiled = await compileGeometryScript({
    code: CHEF_LAMP_SCRIPT,
    params: { radius: 0.72, drop: 0.85, tiers: 1 },
  })
  expect(compiled.manifest.bounds).toEqual({
    min: [-0.764, -0.8285, -0.764],
    max: [0.764, 0, 0.764],
  })
  const polygon: [number, number][] = [
    [6, -3],
    [10, -3],
    [10, 1],
    [6, 1],
  ]
  const building = BuildingNode.parse({ id: 'building_chef' })
  const ground = LevelNode.parse({
    id: 'level_chef_ground',
    parentId: building.id,
    level: 0,
    height: 3.6,
  })
  const upper = LevelNode.parse({
    id: 'level_chef_upper',
    parentId: building.id,
    level: 1,
    height: 3.3,
  })
  const ceiling = CeilingNode.parse({
    id: 'ceiling_88zvkao8naaye0gw',
    parentId: ground.id,
    polygon,
  })
  const slab = SlabNode.parse({
    id: 'slab_0000evo624j6qr31',
    parentId: upper.id,
    polygon,
    elevation: 0.05,
    thickness: 0.05,
  })
  building.children = [ground.id, upper.id]
  ground.children = [ceiling.id]
  upper.children = [slab.id]
  const initial = Object.fromEntries(
    [building, ground, upper, ceiling, slab].map((node) => [node.id, node]),
  )
  const context = { activeLevelId: ground.id }
  const added = addObject(
    initial,
    {
      compiled,
      parentId: ceiling.id,
      position: [8, 0, -1],
      name: 'Chef Kitchen alabaster light',
      reason: 'Warm alabaster ring lighting',
    },
    context,
  )
  const correct = applySceneChanges(initial, added.changes)
  const item = ItemNode.parse(correct[added.result.nodeId as string])
  const plane = resolveCeilingHeight(ceiling, correct) - CEILING_DRAW_OFFSET
  expect(plane).toBeCloseTo(3.58)
  const artifact = await new GLTFLoader().parseAsync(compiled.glb, '')
  artifact.scene.position.set(8, plane, -1)
  const worldBounds = new Box3().setFromObject(artifact.scene)
  expect(worldBounds.max.y).toBeCloseTo(plane)
  expect(worldBounds.min.y).toBeCloseTo(plane - 0.8285)
  const observations = (nodes: Record<string, AnyNode>) =>
    (verifyScene(nodes, {}, context).result.issues as { type: string }[]).filter((issue) =>
      ['item_above_ceiling', 'item_covering_slab_overlap'].includes(issue.type),
    )
  expect(observations(correct)).toEqual([])

  // The old compiler translated these same meshes to minY = 0 instead of maxY = 0.
  const saved = ItemNode.parse({
    ...item,
    id: 'item_pq9vb5ybn2em2cr9',
    source: {
      ...item.source,
      manifest: {
        ...compiled.manifest,
        bounds: { min: [-0.764, 0, -0.764], max: [0.764, 0.8285, 0.764] },
      },
    },
  })
  const savedNodes = { ...correct, [saved.id]: saved }
  delete savedNodes[item.id]
  savedNodes[ceiling.id] = { ...ceiling, children: [saved.id] }
  const before = JSON.stringify(savedNodes)
  expect(observations(savedNodes)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'item_above_ceiling',
        itemId: saved.id,
        ceilingId: ceiling.id,
        aboveAttachmentMeters: expect.closeTo(0.8285),
      }),
      expect.objectContaining({
        type: 'item_covering_slab_overlap',
        itemId: saved.id,
        slabId: slab.id,
        overlapHeightMeters: expect.closeTo(0.05),
      }),
    ]),
  )
  expect(JSON.stringify(savedNodes)).toBe(before)
})

test('an edit keeps the current param values the new code still accepts', async () => {
  const module = (params: string) => `export const params = ${params}
  export default function build({ THREE }) {
    const g = new THREE.Group(); g.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1))); return g
  }`
  const before = await compileGeometryScript({
    code: module(
      `{ width: { default: 5.2, min: 3, max: 8 }, depth: 2.4, height: 2.75, finish: 'pine', rail: 1, gone: 9 }`,
    ),
    params: { width: 6.3, depth: 1.7, height: 2.52, finish: 'walnut', rail: 0, gone: 4 },
  })
  const node = { type: 'item', source: scriptSource(before) } as AnyNode
  const after = await compileGeometryScript({
    code: module(`{
      width: { default: 5.2, min: 3, max: 8 },
      depth: { default: 2.4, min: 2, max: 4 },
      height: 2.75,
      finish: { default: 'oak', options: ['oak', 'ash'] },
      rail: true,
      lit: false,
    }`),
    params: editedScriptParams(node, { height: 3 }),
  })
  expect(after.params).toEqual({
    width: 6.3,
    depth: 2,
    height: 3,
    finish: 'oak',
    rail: true,
    lit: false,
  })
})

test('building and adding a scripted item assigns Pascal finishes and rebuilding keeps paint', async () => {
  const compiled = await compileGeometryScript({
    code: `export default function build({ THREE }) {
      const group = new THREE.Group();
      const samples = [
        ['slot_oak', '#a77440', 0, 1, false],
        ['slot_hardware', '#b08d57', 0.9, 1, false],
        ['glass', '#87ceeb', 0, 0.3, true],
        ['slot_paint', '#eae6de', 0, 1, false],
        ['slot_unknown', '#ff00ff', 0, 1, false],
        ['slot_oakTop', '#f3dcb5', 0, 1, false],
      ];
      samples.forEach(([name, color, metalness, opacity, transparent], i) => {
        const material = new THREE.MeshStandardMaterial({ color, metalness, opacity, transparent, roughness: 0.7 });
        material.name = name;
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.2, 0.1), material);
        mesh.position.x = i * 0.2; group.add(mesh);
      });
      const bulb = new THREE.MeshStandardMaterial({color: '#ffffff', emissive: '#ffffff'});
      bulb.name = 'slot_bulb'; group.add(new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), bulb));
      return group;
    }`,
  })
  const level = LevelNode.parse({ id: 'level_material_test' })
  const initial = { [level.id]: level }
  const context = { activeLevelId: level.id }
  const added = addObject(initial, { compiled, reason: 'no catalog cabinet' }, context)
  const nodes = applySceneChanges(initial, added.changes)
  const node = ItemNode.parse(nodes[added.result.nodeId as string])
  expect(node.slots).toEqual({
    oak: 'library:wood-finewood27',
    hardware: 'library:metal-brass',
    glass: 'library:preset-glass',
    paint: 'library:preset-softwhite',
    oaktop: 'library:wood-finewood27',
  })
  expect(node.source!.manifest.slots.find((slot) => slot.id === 'hardware')).toMatchObject({
    color: '#b08d57',
    metalness: 0.9,
    roughness: 0.7,
  })
  expect(node.source!.manifest.slots.find((slot) => slot.id === 'unknown')?.color).toBe('#ff00ff')
  expect(node.source!.manifest.slots.find((slot) => slot.id === 'bulb')?.emissive).toBe(true)
  const artifact = await new GLTFLoader().parseAsync(compiled.glb, '')
  expect(
    artifact.parser.json.materials.some(
      (material: { name?: string }) => material.name === 'slot_glass',
    ),
  ).toBe(true)

  for (const paint of ['scene:mtl_user', 'library:preset-white', '#123456']) {
    const painted = ItemNode.parse({ ...node, slots: { ...node.slots, oak: paint } })
    const rebuilt = addObject(
      { ...nodes, [node.id]: painted },
      { compiled, nodeId: node.id },
      context,
    )
    const after = applySceneChanges({ ...nodes, [node.id]: painted }, rebuilt.changes)
    expect(ItemNode.parse(JSON.parse(JSON.stringify(after[node.id]))).slots).toEqual({
      ...node.slots,
      oak: paint,
    })
  }
})

test('conflicting materials in one slot do not invent a matching tone', async () => {
  const { manifest } = await compileGeometryScript({
    code: `export default function build({ THREE }) {
      const group = new THREE.Group();
      for (const color of ['#a77440', '#3e220d']) {
        const material = new THREE.MeshStandardMaterial({ color }); material.name = 'slot_body';
        group.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material));
      }
      return group;
    }`,
  })
  expect(manifest.slots).toHaveLength(1)
  expect(manifest.slots[0]!.color).toBeUndefined()
})

test('only see-through materials hint glass', async () => {
  const { manifest } = await compileGeometryScript({
    code: `export default function build({ THREE }) {
      const group = new THREE.Group();
      const materials = [
        new THREE.MeshStandardMaterial({ color: '#fff8e7', transparent: true, opacity: 0.85 }),
        new THREE.MeshStandardMaterial({ color: '#2e7d32', transparent: true }),
        new THREE.MeshStandardMaterial({ color: '#ffffff', transparent: true, opacity: 0.3 }),
        new THREE.MeshPhysicalMaterial({ color: '#ffffff', transmission: 1 }),
      ];
      ['slot_shade', 'slot_leaves', 'slot_pane', 'slot_lens'].forEach((name, i) => {
        materials[i].name = name;
        group.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), materials[i]));
      });
      return group;
    }`,
  })
  expect(matchScriptSlotsToLibrary(manifest)).toMatchObject({
    pane: 'library:preset-glass',
    lens: 'library:preset-glass',
  })
  expect(matchScriptSlotsToLibrary(manifest).shade).not.toBe('library:preset-glass')
  expect(matchScriptSlotsToLibrary(manifest).leaves).not.toBe('library:preset-glass')
})

test('cutter footprints retain concavity and host kind while old manifests still load', async () => {
  const { manifest } = await compileGeometryScript({
    code: `export default function build({ THREE }) {
    const g = new THREE.Group();
    g.add(new THREE.Mesh(new THREE.BoxGeometry(4, 1, 4), new THREE.MeshStandardMaterial()));
    const shape = new THREE.Shape(); shape.moveTo(0,0); shape.lineTo(2,0); shape.lineTo(2,1); shape.lineTo(1,1); shape.lineTo(1,2); shape.lineTo(0,2); shape.closePath();
    const geometry = new THREE.ExtrudeGeometry(shape, {depth:2, bevelEnabled:false}); geometry.rotateX(-Math.PI/2);
    const cutter = new THREE.Mesh(geometry); cutter.name='cut:slab'; cutter.position.y=-1; g.add(cutter); return g;
  }`,
  })
  const parsed = GeometryArtifactManifest.parse(manifest)
  expect(parsed.cutters).toHaveLength(1)
  expect(parsed.cutters![0]!.host).toBe('slab')
  const ring = parsed.cutters![0]!.polygon
  const area =
    Math.abs(
      ring.reduce((sum, p, i) => {
        const q = ring[(i + 1) % ring.length]!
        return sum + p[0]! * q[1]! - q[0]! * p[1]!
      }, 0),
    ) / 2
  expect(area).toBeCloseTo(3)
  expect(ring).toHaveLength(6)
  const { cutters, ...legacy } = manifest
  expect(GeometryArtifactManifest.parse(legacy).cutters).toBeUndefined()
})

test('only slab and ceiling cutter outlines are stored while wall cutters stay in the artifact', async () => {
  for (const [mount, name, host] of [
    ['floor', 'cut:wall', undefined],
    ['wall', 'cutout', undefined],
    ['wall-side', 'cutout', undefined],
    ['floor', 'cutout', 'mounted'],
    ['ceiling', 'cutout', 'mounted'],
    ['ceiling', 'cut:ceiling', 'ceiling'],
  ] as const) {
    const { manifest, glb } = await compileGeometryScript({
      code: `export const mount = '${mount}';
      export default function build({ THREE }) {
        const group = new THREE.Group();
        group.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)));
        const cutter = new THREE.Mesh(new THREE.BoxGeometry(0.5, 2, 0.5));
        cutter.name = '${name}'; group.add(cutter); return group;
      }`,
    })
    expect(manifest.cutout).toBe(true)
    expect(manifest.cutters?.map((cutter) => cutter.host)).toEqual(host ? [host] : [])
    const artifact = await new GLTFLoader().parseAsync(glb, '')
    expect(artifact.parser.json.nodes.some((node: { name?: string }) => node.name === name)).toBe(
      true,
    )
  }
})

test('compiles a bespoke bed with consecutive allowlisted imports on one line', async () => {
  const { manifest, mount, params, glb } = await compileGeometryScript({
    code: `import * as THREE from 'three'; import {RoundedBoxGeometry} from 'three/addons/geometries/RoundedBoxGeometry.js';
export const params={width:{default:4,min:2.8,max:4.6,step:.1},depth:{default:2.8,min:2.5,max:3.2,step:.1},color:{default:'#d5c5ad'}};export const mount='floor';
export default function build({params:p}){const g=new THREE.Group();const fabric=new THREE.MeshStandardMaterial({color:p.color,roughness:.94});fabric.name='slot_upholstery';const linen=new THREE.MeshStandardMaterial({color:'#f2ece1',roughness:1});linen.name='slot_linen';const wood=new THREE.MeshStandardMaterial({color:'#493426',roughness:.4});wood.name='slot_joinery';const brass=new THREE.MeshStandardMaterial({color:'#b39660',metalness:.78,roughness:.3});brass.name='slot_bronze';const accent=new THREE.MeshStandardMaterial({color:'#6b6e57',roughness:1});accent.name='slot_throw';
function part(id,type){let q=new THREE.Group();q.name='part:'+id;q.userData.type=type;g.add(q);return q;}function b(q,w,h,d,x,y,z,m,r=.05){let a=new THREE.Mesh(new RoundedBoxGeometry(w,h,d,3,r),m);a.position.set(x,y,z);q.add(a);return a;}
let a=part('headboard','panel');b(a,p.width,1.48,.2,0,.84,-p.depth/2+.1,fabric,.085);for(let x=-p.width/2+.22;x<p.width/2;x+=.24)b(a,.012,1.12,.012,x,.94,-p.depth/2+.207,brass,.003);
a=part('bed','bed');b(a,2.24,.17,2.26,0,.13,.13,brass);b(a,2.4,.24,2.36,0,.3,.13,fabric,.09);b(a,2.2,.27,2.22,0,.555,.15,linen,.11);b(a,2.21,.075,.83,0,.73,.87,accent,.025);for(let x of[-.56,.56]){const pillow=b(a,.88,.18,.53,x,.78,-.62,linen,.085);pillow.rotation.x=-.14;b(a,.46,.19,.32,x,.83,-.28,fabric,.09);}
a=part('bedside_cabinets','cabinet');for(let s of[-1,1]){let x=s*(p.width/2-.34);b(a,.6,.11,.55,x,.08,-.78,brass);b(a,.64,.47,.58,x,.37,-.78,wood);b(a,.67,.035,.61,x,.625,-.78,brass,.015);b(a,.22,.018,.024,x,.37,-.478,brass,.005);let ball=new THREE.Mesh(new THREE.SphereGeometry(.10,24,16),brass);ball.position.set(x,.74,-.78);a.add(ball);}
return g;}`,
    params: { width: 3.15, depth: 2.7, color: '#b6c0b5' },
  })
  expect(mount).toBe('floor')
  expect(params).toEqual({ width: 3.15, depth: 2.7, color: '#b6c0b5' })
  expect(manifest.parts.map((part) => part.id)).toEqual(['headboard', 'bed', 'bedside_cabinets'])
  expect(manifest.slots.map((slot) => slot.id).sort()).toEqual([
    'bronze',
    'joinery',
    'linen',
    'throw',
    'upholstery',
  ])
  expect(manifest.triangles).toBeGreaterThan(0)
  const artifact = await new GLTFLoader().parseAsync(glb, '')
  expect(artifact.scene.children.length).toBeGreaterThan(0)
})

test.each(['node:fs', 'https://example.com/module.js', 'three/addons/loaders/GLTFLoader.js'])(
  'rejects a non-allowlisted import after a same-line import: %s',
  async (specifier) => {
    await expect(
      compileGeometryScript({
        code: `import * as THREE from 'three'; import { unavailable } from '${specifier}';
export default function build() { return new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)); }`,
      }),
    ).rejects.toThrow(`Unsupported import ${specifier}`)
  },
)

// `Box3.isEmpty()` is false for a box with a NaN corner, so a mesh at a position that is not a
// number used to compile into NaN bounds, which reached the item schema as a raw validation dump.
describe('an object that cannot be measured', () => {
  const built = (body: string) => `import * as THREE from 'three'
export default function build() {
  const g = new THREE.Group()
  ${body}
  return g
}`

  test('the cabinet builds at its defaults and with its display branch off', async () => {
    for (const params of [undefined, { width: 7.7, display: false }]) {
      const { manifest } = await compileGeometryScript({ code: FITTED_CABINET_SCRIPT, params })
      const { min, max } = manifest.bounds
      expect([...min, ...max].every(Number.isFinite)).toBe(true)
      expect(max[0] - min[0]).toBeGreaterThan(4)
    }
  })

  test('a mesh whose position holds a material is refused, naming the mesh and its axis', async () => {
    const failure = await compileGeometryScript({
      code: FITTED_CABINET_SCRIPT,
      params: { width: 7.7, display: true },
    }).then(
      () => null,
      (error: Error) => error,
    )
    expect(failure?.message).toContain('cannot be measured')
    expect(failure?.message).toContain('BoxGeometry mesh')
    expect(failure?.message).toContain('position.z = a MeshStandardMaterial')
  })

  test('a named group moved to NaN is named with its axis', async () => {
    const code = built(`const shelf = new THREE.Group()
  shelf.name = 'part:shelf'
  shelf.position.y = Number.NaN
  shelf.add(new THREE.Mesh(new THREE.BoxGeometry(1, 0.1, 0.4), new THREE.MeshStandardMaterial()))
  g.add(shelf)`)
    await expect(compileGeometryScript({ code })).rejects.toThrow(
      '"part:shelf" has position.y = NaN',
    )
  })

  test('vertices that are NaN keep their own message', async () => {
    const code = built(`const geometry = new THREE.BoxGeometry(1, 1, 1)
  geometry.getAttribute('position').setX(0, Number.NaN)
  const lid = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial())
  lid.name = 'lid'
  g.add(lid)`)
    await expect(compileGeometryScript({ code })).rejects.toThrow(
      'lid has non-finite vertex positions',
    )
  })

  test('an object with no mesh at all is still refused as empty', async () => {
    await expect(compileGeometryScript({ code: built('') })).rejects.toThrow(
      'build() returned no visible meshes',
    )
  })
})

describe('a sliding door built from a script', () => {
  test('keeps its open clip with every track bound to a leaf that is in the artifact', async () => {
    const { glb, manifest } = await compileGeometryScript({
      code: SLIDING_DOOR_SCRIPT,
      params: { width: 1.2, height: 2.55, glazed: false },
    })
    expect(manifest.lods).toBeUndefined()
    expect(manifest.animations).toEqual([{ name: 'open', duration: 1.3 }])

    const gltf = await new GLTFLoader().parseAsync(glb, '')
    const clip = gltf.animations.find((candidate) => candidate.name === 'open')!
    expect(clip.tracks.map((track) => track.name).sort()).toEqual([
      'leaf_0.position',
      'leaf_1.position',
    ])

    // played the way the viewer plays it, the leaves slide apart from where they stand closed
    const leaf = (name: string) => gltf.scene.getObjectByName(name)!
    const closed = [leaf('leaf_0').position.x, leaf('leaf_1').position.x]
    const action = new AnimationMixer(gltf.scene).clipAction(clip)
    action.setLoop(LoopOnce, 1)
    action.clampWhenFinished = true
    action.play()
    action.getMixer().setTime(clip.duration)
    expect(leaf('leaf_0').position.x).toBeLessThan(closed[0]! - 0.4)
    expect(leaf('leaf_1').position.x).toBeGreaterThan(closed[1]! + 0.4)
  })
})

// A Blender module is read into the same `finishBuild` a three.js one ends in, so what refuses an
// object there refuses it for both languages: a node at a position that is not a number, or no mesh.
describe('what refuses an object that cannot be measured, for a Blender build too', () => {
  const finish = (built: Group) =>
    finishBuild({
      built,
      mount: 'floor',
      specs: [],
      params: {},
      code: 'import bpy',
      language: 'bpy',
    })

  test('a mesh at a position that is not a number is refused, naming it', async () => {
    const built = new Group()
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial())
    mesh.position.set(0, 0.5, new MeshStandardMaterial() as unknown as number)
    built.add(mesh)
    await expect(finish(built)).rejects.toThrow('position.z = a MeshStandardMaterial')
  })

  test('a build with no mesh is refused as empty', async () => {
    await expect(finish(new Group())).rejects.toThrow('build() returned no visible meshes')
  })

  test('a build that is measurable carries its language into the artifact', async () => {
    const built = new Group()
    built.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()))
    expect((await finish(built)).language).toBe('bpy')
  })
})

describe("a build for its host's inputs", () => {
  const FLOOR = `
import * as THREE from 'three'
export const params = { thickness: { default: 0.01, min: 0.005, max: 0.03 } }
export default function build({ params, inputs }) {
  const xs = params.polygon.map((p) => p[0])
  const zs = inputs.polygon.map((p) => p[1])
  const [x0, x1, z0, z1] = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)]
  const board = new THREE.Mesh(
    new THREE.BoxGeometry(x1 - x0, params.thickness, z1 - z0),
    new THREE.MeshStandardMaterial({ name: 'slot_oak' }),
  )
  board.position.set((x0 + x1) / 2, params.thickness / 2, (z0 + z1) / 2)
  const group = new THREE.Group()
  group.add(board)
  return group
}
`
  const inputs = {
    polygon: [
      [2, 1],
      [6, 1],
      [6, 4],
      [2, 4],
    ],
    holes: [],
  }

  test('reads them in params and inputs, stays in their frame and keeps only its own params', async () => {
    const compiled = await compileGeometryScript({ code: FLOOR, inputs })
    const { min, max } = compiled.manifest.bounds
    expect(min[0]).toBeCloseTo(2, 5)
    expect(max[0]).toBeCloseTo(6, 5)
    expect(min[1]).toBeCloseTo(0, 5)
    expect(min[2]).toBeCloseTo(1, 5)
    expect(max[2]).toBeCloseTo(4, 5)
    expect(compiled.params).toEqual({ thickness: 0.01 })
  })

  test('without them, the same kind of module is re-origined for its mount', async () => {
    const compiled = await compileGeometryScript({
      code: FLOOR.replace(/(params|inputs)\.polygon/g, '[[2, 1], [6, 1], [6, 4], [2, 4]]'),
    })
    expect(compiled.manifest.bounds.min[0]).toBeCloseTo(-2, 5)
    expect(compiled.manifest.bounds.min[1]).toBeCloseTo(0, 5)
    expect(compiled.manifest.coverage).toBeUndefined()
  })
})

describe("a build cut to its host's floor or face", () => {
  /** Every triangle of a compiled GLB (or of its meshes in one material), in the build's frame. */
  const trianglesOf = async (glb: ArrayBuffer, material?: string) => {
    const gltf = await new GLTFLoader().parseAsync(glb, '')
    gltf.scene.updateWorldMatrix(true, true)
    const triangles: [Vector3, Vector3, Vector3][] = []
    gltf.scene.traverse((object) => {
      const mesh = object as Mesh
      if (!mesh.isMesh) return
      if (material && (mesh.material as MeshStandardMaterial).name !== material) return
      const position = mesh.geometry.getAttribute('position')
      const index = mesh.geometry.getIndex()
      const corner = (i: number) =>
        new Vector3()
          .fromBufferAttribute(position, index ? index.getX(i) : i)
          .applyMatrix4(mesh.matrixWorld)
      for (let i = 0; i < (index?.count ?? position.count); i += 3) {
        triangles.push([corner(i), corner(i + 1), corner(i + 2)])
      }
    })
    return triangles
  }
  const normalOf = ([a, b, c]: [Vector3, Vector3, Vector3]) =>
    new Vector3().subVectors(b, a).cross(new Vector3().subVectors(c, a))
  /** Area of the triangles facing `axis` (their normal within ~18° of it). */
  const facingArea = (triangles: [Vector3, Vector3, Vector3][], axis: Vector3) =>
    triangles.reduce((sum, triangle) => {
      const normal = normalOf(triangle)
      const area = normal.length() / 2
      return area > 0 && normal.normalize().dot(axis) > 0.95 ? sum + area : sum
    }, 0)
  const centroid = ([a, b, c]: [Vector3, Vector3, Vector3]) =>
    new Vector3().add(a).add(b).add(c).divideScalar(3)

  const PLANKS = (planks: [number, number][]) => `
export default function build({ THREE, params }) {
  const m = new THREE.MeshStandardMaterial({ color: '#b08060' }); m.name = 'slot_oak'
  const g = new THREE.Group()
  for (const [from, to] of ${JSON.stringify(planks)}) {
    const plank = new THREE.Mesh(new THREE.BoxGeometry(to - from, 0.02, 0.2), m)
    plank.position.set((from + to) / 2, 0.01, 1.5)
    g.add(plank)
  }
  return g
}
`
  const ROOM = {
    polygon: [
      [0, 0],
      [4, 0],
      [4, 3],
      [0, 3],
    ],
    holes: [],
  }

  test('a plank across the floor edge is cut at the edge, one wholly outside is dropped', async () => {
    const compiled = await compileGeometryScript({
      code: PLANKS([
        [3, 5],
        [6, 7],
      ]),
      inputs: ROOM,
    })
    const { min, max } = compiled.manifest.bounds
    expect(min[0]).toBeCloseTo(3, 5)
    expect(max[0]).toBeCloseTo(4, 5)
    const triangles = await trianglesOf(compiled.glb)
    expect(compiled.manifest.triangles).toBe(triangles.length)
    // The cut plank is closed again: an end face stands on the edge.
    expect(facingArea(triangles, new Vector3(1, 0, 0))).toBeCloseTo(0.02 * 0.2, 6)
    expect(facingArea(triangles, new Vector3(0, 1, 0))).toBeCloseTo(1 * 0.2, 6)
  })

  test('a tile over a window is cut a few mm outside it, one wholly in the window is dropped', async () => {
    const TILES = `
export default function build({ THREE }) {
  const m = new THREE.MeshStandardMaterial({ color: '#ffffff' }); m.name = 'slot_tile'
  const g = new THREE.Group()
  for (const [size, x, y] of [[1, 1, 1], [0.5, 1.5, 1.5]]) {
    const tile = new THREE.Mesh(new THREE.BoxGeometry(size, size, 0.01), m)
    tile.position.set(x, y, 0.005)
    g.add(tile)
  }
  return g
}
`
    const window = { x0: 1, y0: 1, x1: 2, y1: 2 }
    const compiled = await compileGeometryScript({
      code: TILES,
      inputs: {
        outline: { x0: 0, y0: 0, x1: 4, y1: 2.5 },
        holes: [window],
        base: [],
        thickness: 0.1,
      },
    })
    const triangles = await trianglesOf(compiled.glb)
    // The 1 m tile less the window's quarter of it and a margin round the window, so its cut faces
    // stand clear of the frame's and the reveal's planes; the small tile inside the window is gone.
    const front = facingArea(triangles, new Vector3(0, 0, 1))
    expect(front).toBeLessThan(1 - 0.5005 ** 2)
    expect(front).toBeGreaterThan(1 - 0.505 ** 2)
    for (const triangle of triangles) {
      const { x, y } = centroid(triangle)
      expect(
        x > window.x0 - 5e-4 &&
          x < window.x1 + 5e-4 &&
          y > window.y0 - 5e-4 &&
          y < window.y1 + 5e-4,
      ).toBe(false)
    }
    expect(compiled.manifest.bounds.max[0]).toBeCloseTo(1.5, 5)
    expect(compiled.manifest.triangles).toBe(triangles.length)
  })

  test('tiles over a grout bed, cut at a window and the face top, share no plane with the bed', async () => {
    const TILED = `
export default function build({ THREE }) {
  const tile = new THREE.MeshStandardMaterial({ color: '#ffffff' }); tile.name = 'slot_tile'
  const grout = new THREE.MeshStandardMaterial({ color: '#999999' }); grout.name = 'slot_grout'
  const g = new THREE.Group()
  const bed = new THREE.Mesh(new THREE.BoxGeometry(3, 1.5, 0.004), grout)
  bed.position.set(1.5, 0.75, 0.002)
  g.add(bed)
  for (let x = 0; x < 3; x += 0.303) for (let y = 0; y < 1.5; y += 0.303) {
    const piece = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.009), tile)
    piece.position.set(x + 0.15, y + 0.15, 0.0045)
    g.add(piece)
  }
  return g
}
`
    const compiled = await compileGeometryScript({
      code: TILED,
      inputs: {
        outline: { x0: 0, y0: 0, x1: 3, y1: 1.2 },
        holes: [{ x0: 1, y0: 0.4, x1: 2, y1: 0.9 }],
        base: [],
        thickness: 0.1,
      },
    })
    const tiles = await trianglesOf(compiled.glb, 'slot_tile')
    const bed = await trianglesOf(compiled.glb, 'slot_grout')
    /** A face across the finish's thickness (a cut or an edge): its plane and its extent in it. */
    const across = (triangle: [Vector3, Vector3, Vector3]) => {
      const normal = normalOf(triangle).normalize()
      const axis = Math.abs(normal.x) > 0.999 ? 'x' : Math.abs(normal.y) > 0.999 ? 'y' : null
      if (!axis) return null
      const along = axis === 'x' ? 'y' : 'x'
      const values = (key: 'x' | 'y' | 'z') => triangle.map((corner) => corner[key])
      return {
        facing: `${axis}${Math.sign(normal[axis])}`,
        plane: triangle[0][axis],
        along: [Math.min(...values(along)), Math.max(...values(along))] satisfies [number, number],
        depth: [Math.min(...values('z')), Math.max(...values('z'))] satisfies [number, number],
      }
    }
    const shared = (a: [number, number], b: [number, number]) =>
      Math.min(a[1], b[1]) - Math.max(a[0], b[0]) > 1e-6
    const tileFaces = tiles.flatMap((triangle) => across(triangle) ?? [])
    const coplanar = bed.flatMap((triangle) => {
      const face = across(triangle)
      return face
        ? tileFaces.filter(
            (other) =>
              other.facing === face.facing &&
              Math.abs(other.plane - face.plane) < 1e-5 &&
              shared(other.along, face.along) &&
              shared(other.depth, face.depth),
          )
        : []
    })
    expect(coplanar).toEqual([])
    // The bed still runs to within a few mm of the window's side and the face's top.
    const reach = (triangles: [Vector3, Vector3, Vector3][], test: (p: Vector3) => boolean) =>
      triangles.some((triangle) => test(centroid(triangle)))
    expect(reach(bed, (p) => p.x > 0.994 && p.x < 1 && p.y > 0.4 && p.y < 0.9)).toBe(true)
    expect(reach(bed, (p) => p.y > 1.194 && p.y < 1.2)).toBe(true)
  })

  test('a plank wholly inside and away from the holes is exported as built, uncut', async () => {
    const code = PLANKS([[1, 2.5]])
    const cut = await compileGeometryScript({
      code,
      inputs: {
        ...ROOM,
        holes: [
          [
            [3, 0.2],
            [3.5, 0.2],
            [3.5, 0.7],
            [3, 0.7],
          ],
        ],
      },
    })
    const uncut = await compileGeometryScript({ code, inputs: {} })
    expect(Buffer.from(cut.glb).equals(Buffer.from(uncut.glb))).toBe(true)
  })

  test('a staggered floor laid past its edges covers the floor to the edge, the same every time', async () => {
    // Odd rows start 0.4 m in: their first plank begins 0.8 m outside the floor and is cut to its
    // edge; every row runs its last plank past the far edge and the notch of the L.
    const STAGGERED = `
export default function build({ THREE, params }) {
  const xs = params.polygon.map((p) => p[0]), zs = params.polygon.map((p) => p[1])
  const [x0, x1, z0, z1] = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)]
  const m = new THREE.MeshStandardMaterial({ color: '#b08060' }); m.name = 'slot_oak'
  const g = new THREE.Group()
  const length = 1.2, width = 0.2, thickness = 0.01
  for (let row = 0; z0 + row * width < z1; row++) {
    for (let x = x0 + (row % 2 ? 0.4 - length : 0); x < x1; x += length) {
      const plank = new THREE.Mesh(new THREE.BoxGeometry(length, thickness, width), m)
      plank.position.set(x + length / 2, thickness / 2, z0 + (row + 0.5) * width)
      g.add(plank)
    }
  }
  return g
}
`
    const column: [number, number][] = [
      [1, 1],
      [1.5, 1],
      [1.5, 1.5],
      [1, 1.5],
    ]
    const floor = {
      polygon: [
        [0, 0],
        [5, 0],
        [5, 2],
        [3, 2],
        [3, 4],
        [0, 4],
      ],
      holes: [column],
    }
    const compiled = await compileGeometryScript({ code: STAGGERED, inputs: floor })
    const top = (await trianglesOf(compiled.glb)).filter(
      (triangle) => normalOf(triangle).normalize().y > 0.95,
    )
    expect(facingArea(top, new Vector3(0, 1, 0))).toBeCloseTo(5 * 2 + 3 * 2 - 0.25, 4)
    const onFloor = (x: number, z: number) =>
      (z < 2 ? x < 5 : x < 3) && !(x > 1 && x < 1.5 && z > 1 && z < 1.5)
    const covers = ([a, b, c]: [Vector3, Vector3, Vector3], x: number, z: number) => {
      const side = (p: Vector3, q: Vector3) => (q.x - p.x) * (z - p.z) - (q.z - p.z) * (x - p.x)
      const [ab, bc, ca] = [side(a, b), side(b, c), side(c, a)]
      return (ab >= -1e-9 && bc >= -1e-9 && ca >= -1e-9) || (ab <= 1e-9 && bc <= 1e-9 && ca <= 1e-9)
    }
    const bare: [number, number][] = []
    for (let x = 0.05; x < 5; x += 0.1) {
      for (let z = 0.05; z < 4; z += 0.1) {
        if (onFloor(x, z) && !top.some((triangle) => covers(triangle, x, z))) bare.push([x, z])
      }
    }
    expect(bare).toEqual([])
    const again = await compileGeometryScript({ code: STAGGERED, inputs: floor })
    expect(again.sha256).toBe(compiled.sha256)
  })
})

describe('how much of its floor or face a build covers', () => {
  /** Rows of 1.2 × 0.2 m boards over the floor's bounds; odd rows start `oddStart` from its west edge. */
  const BOARDS = (oddStart: number) => `
export default function build({ THREE, params }) {
  const xs = params.polygon.map((p) => p[0]), zs = params.polygon.map((p) => p[1])
  const [x0, x1, z0, z1] = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)]
  const m = new THREE.MeshStandardMaterial({ color: '#b08060' }); m.name = 'slot_oak'
  const g = new THREE.Group()
  const length = 1.2, width = 0.2, thickness = 0.01
  for (let row = 0; z0 + row * width < z1; row++) {
    for (let x = x0 + (row % 2 ? ${oddStart} : 0); x < x1; x += length) {
      const plank = new THREE.Mesh(new THREE.BoxGeometry(length, thickness, width), m)
      plank.position.set(x + length / 2, thickness / 2, z0 + (row + 0.5) * width)
      g.add(plank)
    }
  }
  return g
}
`
  const ROOM = {
    polygon: [
      [0, 0],
      [3, 0],
      [3, 4.9],
      [0, 4.9],
    ],
    holes: [],
  }

  test('a plank floor laid to every edge covers all of it, with no patch', async () => {
    const compiled = await compileGeometryScript({ code: BOARDS(0.4 - 1.2), inputs: ROOM })
    expect(compiled.manifest.coverage).toBe(1)
    expect(compiled.manifest.uncovered).toEqual([])
  })

  test('odd rows started 0.4 m in leave a strip bare along the west edge, measured and bounded', async () => {
    const compiled = await compileGeometryScript({ code: BOARDS(0.4), inputs: ROOM })
    // Every odd row leaves 0.4 m of its own width bare at x = 0; the far ends are cut, not short.
    let bare = 0
    for (let row = 1; row * 0.2 < 4.9; row += 2)
      bare += 0.4 * (Math.min(4.9, row * 0.2 + 0.2) - row * 0.2)
    expect(compiled.manifest.coverage).toBeCloseTo(1 - bare / (3 * 4.9), 2)
    expect(compiled.manifest.uncovered).toHaveLength(1)
    const [strip] = compiled.manifest.uncovered!
    expect(strip!.min[0]).toBeCloseTo(0, 2)
    expect(strip!.max[0]).toBeCloseTo(0.4, 2)
    expect(strip!.min[1]).toBeCloseTo(0.2, 2)
    expect(strip!.max[1]).toBeCloseTo(4.8, 2)
  })

  test('tile joints count as bare but make no patch', async () => {
    const [size, joint] = [0.25, 0.004]
    const TILES = `
export default function build({ THREE, params }) {
  const { outline } = params
  const m = new THREE.MeshStandardMaterial({ color: '#ffffff' }); m.name = 'slot_tile'
  const g = new THREE.Group()
  const pitch = ${size + joint}
  for (let x = outline.x0; x < outline.x1; x += pitch)
    for (let y = outline.y0; y < outline.y1; y += pitch) {
      const tile = new THREE.Mesh(new THREE.BoxGeometry(${size}, ${size}, 0.008), m)
      tile.position.set(x + ${size / 2}, y + ${size / 2}, 0.004)
      g.add(tile)
    }
  return g
}
`
    const outline = { x0: 0, y0: 0, x1: 3, y1: 2.4 }
    const compiled = await compileGeometryScript({
      code: TILES,
      inputs: { outline, holes: [], base: [], thickness: 0.1 },
    })
    const tiled = (length: number) => {
      let covered = 0
      for (let at = 0; at < length; at += size + joint) covered += Math.min(length, at + size) - at
      return covered / length
    }
    const expected = tiled(outline.x1) * tiled(outline.y1)
    expect(Math.abs(expected - 0.97)).toBeLessThan(0.01)
    expect(Math.abs(compiled.manifest.coverage! - expected)).toBeLessThanOrEqual(0.01)
    expect(compiled.manifest.uncovered).toEqual([])
  })
})

describe('an InstancedMesh in a build', () => {
  /** A compiled GLB's meshes, loaded back as a viewer would. */
  const meshesOf = async (glb: ArrayBuffer) => {
    const gltf = await new GLTFLoader().parseAsync(glb, '')
    const meshes: Mesh[] = []
    gltf.scene.traverse((object) => {
      if ((object as Mesh).isMesh) meshes.push(object as Mesh)
    })
    return meshes
  }
  const stored = (geometry: Mesh['geometry']) =>
    (geometry.index?.count ?? geometry.getAttribute('position').count) / 3
  const copies = (mesh: Mesh) =>
    (mesh as InstancedMesh).isInstancedMesh ? (mesh as InstancedMesh).count : 1
  /** Triangles drawn: every instanced copy counts. */
  const trianglesIn = (meshes: Mesh[]) =>
    meshes.reduce((sum, mesh) => sum + stored(mesh.geometry) * copies(mesh), 0)

  /** Red and blue stripes 0.2 m wide across the floor, laid from y = 0, as meshes or as two InstancedMeshes. */
  const STRIPES = (instanced: boolean) => `
export default function build({ THREE, params }) {
  const xs = params.polygon.map((p) => p[0]), zs = params.polygon.map((p) => p[1])
  const [x0, x1, z0, z1] = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)]
  const red = new THREE.MeshStandardMaterial({ color: '#cc2222' }); red.name = 'slot_red'
  const blue = new THREE.MeshStandardMaterial({ color: '#2244cc' }); blue.name = 'slot_blue'
  const stripe = new THREE.BoxGeometry(x1 - x0, 0.015, 0.2)
  const rows = Math.ceil((z1 - z0) / 0.2)
  const g = new THREE.Group()
  const at = (row) => new THREE.Vector3((x0 + x1) / 2, 0.0075, z0 + 0.1 + row * 0.2)
  if (${instanced}) {
    for (const [k, material] of [red, blue].entries()) {
      const mesh = new THREE.InstancedMesh(stripe, material, rows)
      let count = 0
      for (let row = k; row < rows; row += 2)
        mesh.setMatrixAt(count++, new THREE.Matrix4().makeTranslation(at(row)))
      mesh.count = count
      g.add(mesh)
    }
  } else {
    for (let row = 0; row < rows; row++) {
      const mesh = new THREE.Mesh(stripe, row % 2 ? blue : red)
      mesh.position.copy(at(row))
      g.add(mesh)
    }
  }
  return g
}
`
  const FLOOR = {
    polygon: [
      [4.1, 0.1],
      [7.9, 0.1],
      [7.9, 3.9],
      [4.1, 3.9],
    ],
    holes: [],
  }

  test('a floor of instanced stripes compiles as the same floor of meshes does', async () => {
    const meshes = await compileGeometryScript({ code: STRIPES(false), inputs: FLOOR })
    const instanced = await compileGeometryScript({ code: STRIPES(true), inputs: FLOOR })
    expect(instanced.manifest.coverage).toBe(1)
    expect(instanced.manifest.coverage).toBe(meshes.manifest.coverage!)
    expect(instanced.manifest.triangles).toBe(meshes.manifest.triangles)
    expect(instanced.manifest.bounds).toEqual(meshes.manifest.bounds)
    expect(instanced.manifest.slots.map((slot) => slot.id).sort()).toEqual(['blue', 'red'])
    expect(trianglesIn(await meshesOf(instanced.glb))).toBe(meshes.manifest.triangles)
  })

  test("an item's instances are measured where they are drawn, and none is lost in the merge", async () => {
    // Two rows of four 1 m crates sharing one material, the second row's InstancedMesh moved 2 m.
    const CRATES = `
export default function build({ THREE }) {
  const wood = new THREE.MeshStandardMaterial({ color: '#a07040' }); wood.name = 'slot_wood'
  const g = new THREE.Group()
  for (const z of [0, 2]) {
    const crates = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), wood, 4)
    for (let i = 0; i < 4; i++) crates.setMatrixAt(i, new THREE.Matrix4().makeTranslation(i, 0.5, 0))
    crates.position.z = z
    g.add(crates)
  }
  return g
}
`
    const compiled = await compileGeometryScript({ code: CRATES })
    const { min, max } = compiled.manifest.bounds
    expect([max[0] - min[0], max[1] - min[1], max[2] - min[2]]).toEqual([4, 1, 3])
    expect(compiled.manifest.triangles).toBe(8 * 12)
    const meshes = await meshesOf(compiled.glb)
    expect(trianglesIn(meshes)).toBe(8 * 12)
    // The repeats load back as repeats: each row one geometry drawn four times.
    expect(meshes.map(copies)).toEqual([4, 4])
    expect(meshes.reduce((sum, mesh) => sum + stored(mesh.geometry), 0)).toBe(2 * 12)
  })

  test('each instance keeps its own colour', async () => {
    const TINTED = `
export default function build({ THREE }) {
  const tiles = new THREE.InstancedMesh(
    new THREE.BoxGeometry(0.5, 0.01, 0.5),
    new THREE.MeshStandardMaterial({ name: 'slot_tile' }),
    2,
  )
  tiles.setMatrixAt(1, new THREE.Matrix4().makeTranslation(1, 0, 0))
  tiles.setColorAt(0, new THREE.Color(1, 0, 0))
  tiles.setColorAt(1, new THREE.Color(0, 0, 1))
  return tiles
}
`
    const compiled = await compileGeometryScript({ code: TINTED })
    expect(compiled.manifest.triangles).toBe(2 * 12)
    const meshes = (await meshesOf(compiled.glb)) as InstancedMesh[]
    expect(meshes.map(copies)).toEqual([2])
    const colour = (i: number) => meshes[0]!.getColorAt(i, new Color()).toArray().map(Math.round)
    expect([colour(0), colour(1)]).toEqual([
      [1, 0, 0],
      [0, 0, 1],
    ])
  })

  test('2,000 repeated columns compile as one instanced column', async () => {
    const HALL = `
export default function build({ THREE }) {
  const columns = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.3, 0.3, 8, 24), new THREE.MeshStandardMaterial(), 2000)
  for (let i = 0; i < 2000; i++)
    columns.setMatrixAt(i, new THREE.Matrix4().makeTranslation((i % 200) * 1.2, 4, Math.floor(i / 200) * 6))
  return columns
}
`
    const compiled = await compileGeometryScript({ code: HALL })
    const column = 24 * 4
    expect(compiled.manifest.triangles).toBe(2000 * column)
    const meshes = await meshesOf(compiled.glb)
    expect(meshes.map(copies)).toEqual([2000])
    expect(stored(meshes[0]!.geometry)).toBe(column)
  })

  test('a runaway build is stopped by what it holds and draws, not by its size', async () => {
    const REPEATS = (count: number, segments: number) => `
export default function build({ THREE }) {
  const m = new THREE.InstancedMesh(new THREE.SphereGeometry(0.1, ${segments}, ${segments}), new THREE.MeshStandardMaterial(), ${count})
  for (let i = 0; i < ${count}; i++) m.setMatrixAt(i, new THREE.Matrix4().makeTranslation(i * 0.3, 0, 0))
  return m
}
`
    const run = (count: number, segments: number) =>
      compileGeometryScript({ code: REPEATS(count, segments) })
    await expect(run(250_000, 4)).rejects.toThrow(/instanced copies exceeds/)
    // 9,800 triangles a sphere, 2,000 copies: under the copy limit, over the drawn triangles.
    await expect(run(2000, 70)).rejects.toThrow(/triangles drawn exceeds/)
  })
})

describe('post-merge geometry statistics', () => {
  const boxes = (count: number, emissive: boolean, separateParts: boolean) => `
    export default function build({ THREE }) {
      const root = new THREE.Group()
      const material = new THREE.MeshStandardMaterial({ emissive: ${emissive ? '0xffffff' : '0'} })
      const geometry = new THREE.BoxGeometry()
      for (let i = 0; i < ${count}; i++) {
        const part = new THREE.Group()
        if (${separateParts}) part.name = 'part:box_' + i
        part.add(new THREE.Mesh(geometry, material))
        root.add(part)
      }
      return root
    }`
  test.each([
    [155, false, 0],
    [56, true, 56],
  ] as const)(
    'compiles %i separately addressable parts and reports their full draw cost',
    async (count, emissive, emissiveMeshes) => {
      const { glb, manifest } = await compileGeometryScript({ code: boxes(count, emissive, true) })
      expect(glb.byteLength).toBeGreaterThan(0)
      expect(manifest.stats).toMatchObject({ meshes: count, emissiveMeshes })
    },
  )
  test('a shared emissive slot merges within budget and reports its measured cost', async () => {
    const { manifest } = await compileGeometryScript({ code: boxes(65, true, false) })
    expect(manifest.stats).toMatchObject({ meshes: 1, emissiveMeshes: 1, distinctMaterials: 1 })
  })

  test('forty loop-allocated materials produce one visible GLB mesh in their part', async () => {
    const { glb, manifest } = await compileGeometryScript({
      code: `
      export default function build({ THREE }) {
        const part = new THREE.Group()
        part.name = 'part:slats'
        for (let i = 0; i < 40; i++) {
          const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial())
          mesh.position.x = i / 2
          part.add(mesh)
        }
        return part
      }`,
    })
    const { scene } = await new GLTFLoader().parseAsync(glb, '')
    expect(scene.getObjectsByProperty('isMesh', true)).toHaveLength(1)
    expect(manifest.stats).toEqual({
      meshes: 1,
      distinctMaterials: 1,
      emissiveMeshes: 0,
      transparentMeshes: 0,
      animatedMeshes: 0,
    })
    expect(manifest.triangles).toBe(480)
  })

  test('root-level leaf parts keep their meshes even when they share a material', async () => {
    const { glb, manifest } = await compileGeometryScript({
      code: `
      export default function build({ THREE }) {
        const assembly = new THREE.Group()
        const frame = new THREE.Group()
        assembly.add(frame)
        const panel = new THREE.MeshStandardMaterial({ name: 'slot_panel' })
        for (const [i, id] of ['left', 'right'].entries()) {
          const leaf = new THREE.Mesh(new THREE.BoxGeometry(), panel)
          leaf.name = 'part:' + id
          leaf.position.x = i * 2
          frame.add(leaf)
        }
        frame.add(new THREE.Mesh(new THREE.BoxGeometry(), panel))
        return assembly
      }`,
    })
    const { scene } = await new GLTFLoader().parseAsync(glb, '')
    expect(manifest.parts.map((part) => part.id).sort()).toEqual(['left', 'right'])
    for (const id of ['left', 'right']) {
      const leaf = scene.getObjectByName(`part_${id}`) as THREE.Mesh
      expect(leaf?.isMesh).toBe(true)
      expect(leaf.userData.pascal.part).toBe(id)
    }
    expect(scene.getObjectsByProperty('isMesh', true)).toHaveLength(3)
  })

  test('equivalent materials on static details share a draw in each enclosing section', async () => {
    const { glb } = await compileGeometryScript({
      code: `
      export default function build({ THREE }) {
        const root = new THREE.Group()
        for (const id of ['fixed', 'moving']) {
          const section = new THREE.Group()
          section.name = 'part:' + id
          for (let i = 0; i < 2; i++) {
            const panel = new THREE.MeshStandardMaterial({ name: 'slot_panel' })
            const rail = new THREE.Mesh(new THREE.BoxGeometry(), panel)
            if (i === 0) rail.name = 'part:' + id + '_rail'
            rail.position.x = i
            section.add(rail)
          }
          root.add(section)
        }
        root.animations = [new THREE.AnimationClip('open', 1, [new THREE.VectorKeyframeTrack('part:moving.position', [0,1], [0,0,0,0,1,0])])]
        return root
      }`,
    })
    const { scene } = await new GLTFLoader().parseAsync(glb, '')
    for (const id of ['fixed', 'moving']) {
      expect(
        scene.getObjectByName(`part_${id}`)!.getObjectsByProperty('isMesh', true),
      ).toHaveLength(1)
    }
  })
  test('counts visible slot, emissive, transmissive and animated meshes after merging', async () => {
    const { manifest } = await compileGeometryScript({
      code: `
      export default function build({ THREE }) {
        const root = new THREE.Group()
        const add = (parent, name, emissive, transmission = 0) => {
          const material = new THREE.MeshPhysicalMaterial({ name, emissive, transmission })
          parent.add(new THREE.Mesh(new THREE.BoxGeometry(), material))
        }
        add(root, 'slot_a', 0)
        add(root, 'slot_a', 0)
        add(root, 'slot_b', 0)
        add(root, 'slot_b', 0xff0000)
        add(root, 'slot_b', 0x00ff00, 0.8)
        const moving = new THREE.Group()
        moving.name = 'moving'
        add(moving, 'slot_a', 0)
        root.add(moving)
        root.animations = [new THREE.AnimationClip('open', 1, [new THREE.VectorKeyframeTrack('moving.position', [0,1], [0,0,0,1,0,0])])]
        for (const name of ['collider', 'hidden']) {
          const child = new THREE.Group()
          child.name = name
          child.visible = name !== 'hidden'
          add(child, 'slot_b', 0xff0000)
          root.add(child)
        }
        return root
      }`,
    })
    expect(manifest.stats).toEqual({
      meshes: 5,
      distinctMaterials: 5,
      emissiveMeshes: 2,
      transparentMeshes: 1,
      animatedMeshes: 1,
    })
    expect(GeometryArtifactManifest.parse(manifest).stats).toEqual(manifest.stats)
  })
})

test('static sharing respects part, material class, custom hooks and texture identity', async () => {
  const { manifest } = await compileGeometryScript({
    code: `
    export default function build({ THREE }) {
      const root = new THREE.Group()
      const populate = (part) => {
        const map = new THREE.Texture()
        const standard = () => new THREE.MeshStandardMaterial({name: 'slot_body', envMap: map})
        const other = standard()
        other.envMap = map.clone()
        other.envMap.repeat.set(2, 1)
        const custom = standard()
        custom.onBeforeCompile = () => {}
        const physical = new THREE.MeshPhysicalMaterial({name:'slot_body',envMap:map})
        for (const mat of [standard(),standard(),other,custom,physical]) {
          part.add(new THREE.Mesh(new THREE.BoxGeometry(), mat))
        }
      }
      for (const name of ['part:left','part:right']) {
        const part = new THREE.Group(); part.name = name
        populate(part); root.add(part)
      }
      return root
    }`,
  })
  expect(manifest.stats?.meshes).toBe(8)
  expect(manifest.stats?.distinctMaterials).toBe(8)
})

describe('performance stats and merges', () => {
  test('a mirrored copy merges into its material bucket with front faces and normals intact', async () => {
    const { glb, manifest } = await compileGeometryScript({
      code: `
      export default function build({ THREE }) {
        const part = new THREE.Group()
        part.name = 'part:pair'
        const material = new THREE.MeshStandardMaterial({ name: 'slot_body' })
        const geometry = new THREE.BoxGeometry(1, 1, 1)
        const left = new THREE.Mesh(geometry, material)
        left.position.x = -1
        const right = new THREE.Mesh(geometry, material)
        right.position.x = 1
        right.scale.x = -1
        part.add(left, right)
        return part
      }`,
    })
    expect(manifest.stats).toMatchObject({ meshes: 1, distinctMaterials: 1 })
    const { scene } = await new GLTFLoader().parseAsync(glb, '')
    const meshes = scene.getObjectsByProperty('isMesh', true) as Mesh[]
    expect(meshes).toHaveLength(1)
    const geometry = meshes[0]!.geometry.index
      ? meshes[0]!.geometry.toNonIndexed()
      : meshes[0]!.geometry
    const position = geometry.getAttribute('position')
    const normal = geometry.getAttribute('normal')
    expect(position.count / 3).toBe(24)
    geometry.computeBoundingBox()
    const middle = geometry.boundingBox!.getCenter(new Vector3())
    const a = new Vector3()
    const b = new Vector3()
    const c = new Vector3()
    const n = new Vector3()
    const centroid = new Vector3()
    let wound = 0
    let outward = 0
    for (let i = 0; i < position.count; i += 3) {
      a.fromBufferAttribute(position, i)
      b.fromBufferAttribute(position, i + 1)
      c.fromBufferAttribute(position, i + 2)
      n.fromBufferAttribute(normal, i)
      const face = b.clone().sub(a).cross(c.clone().sub(a)).normalize()
      if (face.dot(n) > 0.99) wound++
      centroid.copy(a).add(b).add(c).divideScalar(3)
      // Each box is centred 1 m either side of the pair's centre.
      const centre = middle.clone().setX(middle.x + (centroid.x < middle.x ? -1 : 1))
      if (centroid.sub(centre).dot(n) > 0) outward++
    }
    expect(wound).toBe(24)
    expect(outward).toBe(24)
  })

  test('a lamp keeps its lights on the node and still gets LOD1 / LOD2 meshes', async () => {
    const compiled = await compileGeometryScript({
      code: `
      export default function build({ THREE }) {
        const g = new THREE.Group()
        const shade = new THREE.Mesh(
          new THREE.SphereGeometry(0.3, 48, 32),
          new THREE.MeshStandardMaterial({ name: 'slot_shade' }),
        )
        shade.position.y = 1.4
        const stem = new THREE.Mesh(
          new THREE.CylinderGeometry(0.02, 0.02, 1.4, 24),
          new THREE.MeshStandardMaterial({ name: 'slot_brass' }),
        )
        stem.position.y = 0.7
        g.add(shade, stem)
        const bulb = new THREE.PointLight('#ffcf95', 2, 5)
        bulb.name = 'light:bulb'
        bulb.position.y = 1.4
        g.add(bulb)
        return g
      }`,
    })
    const { manifest, sidecars } = compiled
    expect(manifest.lights.map((light) => light.id)).toEqual(['bulb'])
    expect(manifest.lods?.lod1).toMatchObject({ kind: 'mesh' })
    expect(manifest.lods?.lod2.kind).not.toBe('reuse')
    expect(Object.keys(sidecars ?? {}).length).toBeGreaterThan(0)
    for (const bytes of Object.values(sidecars ?? {})) {
      const tier = await new GLTFLoader().parseAsync(bytes, '')
      expect(tier.scene.getObjectsByProperty('isLight', true)).toEqual([])
    }
  })

  test('geometryStats reports instanced copies only when the build instances', async () => {
    const { manifest } = await compileGeometryScript({
      code: `
      export default function build({ THREE }) {
        const mesh = new THREE.InstancedMesh(
          new THREE.BoxGeometry(0.1, 0.1, 0.1),
          new THREE.MeshStandardMaterial(),
          10,
        )
        const m = new THREE.Matrix4()
        for (let i = 0; i < 10; i++) mesh.setMatrixAt(i, m.makeTranslation(i * 0.2, 0, 0))
        const g = new THREE.Group()
        g.add(mesh)
        return g
      }`,
    })
    expect(manifest.stats).toMatchObject({ meshes: 1, instancedCopies: 10 })
  })
})
