// @ts-expect-error — Bun is the test runner, not a production dependency.
import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  DoorNode,
  DormerNode,
  GeometryArtifactManifest,
  getDormerWallFaceFrame,
  getRoofWallFaceFrame,
  ItemNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  SlabNode,
  usesDocumentRoomGeometry,
  WallNode,
  WindowNode,
  ZoneNode,
} from '@pascal-app/core'
import { prepareSceneSnapshot } from '@pascal-app/core/store'
// biome-ignore lint/style/noRestrictedImports: Reference uses the live built-in host capabilities.
import { builtinPlugin } from '@pascal-app/nodes'
// biome-ignore lint/style/noRestrictedImports: Parity uses the same public builders as the host.
import { createBuiltinGeometryBuilder } from '@pascal-app/nodes/geometry'
import { Box3, BoxGeometry, Group, Mesh, MeshBasicMaterial } from 'three'
import { daylightParity, parityScene, wallCorpusScene } from './__tests__/parity'
import { documentRoomMatrix, documentRoomOpening } from './document-openings'
import { restRoomOpenings } from './room-scene'

function rooms(yaw: number, curved: boolean) {
  const building = BuildingNode.parse({
    id: 'building_daylight',
    position: [13, 2, -7],
    rotation: [0, yaw, 0],
    children: ['level_daylight'],
  })
  const level = LevelNode.parse({ id: 'level_daylight', parentId: building.id, height: 3 })
  const ring = [
    [0, 0],
    [8, 0],
    [8, 6],
    [0, 6],
  ] as [number, number][]
  const walls = ring.map((start, index) =>
    WallNode.parse({
      id: `wall_daylight_${index}`,
      parentId: level.id,
      start,
      end: ring[(index + 1) % ring.length],
      height: 3,
      curveOffset: curved && index === 2 ? 0.6 : 0,
    }),
  )
  const door = DoorNode.parse({
    id: 'door_daylight',
    parentId: walls[0]!.id,
    position: [2, 1.1, 0],
    width: 1.1,
    height: 2.2,
    doorType: 'french',
    sidelightLeft: 0.25,
    transomHeight: 0.25,
    swingAngle: 0.8,
  })
  const window = WindowNode.parse({
    id: 'window_daylight',
    parentId: walls[1]!.id,
    position: [3, 1.5, 0],
    width: 1.7,
    height: 1.3,
    openingShape: 'arch',
    windowType: 'casement',
    operationState: 0.7,
  })
  walls[0]!.children.push(door.id)
  walls[1]!.children.push(window.id)
  const zone = ZoneNode.parse({
    id: 'zone_daylight',
    name: 'Room',
    parentId: level.id,
    polygon: ring,
  })
  const ceiling = CeilingNode.parse({
    id: 'ceiling_daylight',
    parentId: level.id,
    polygon: ring,
    height: 3,
  })
  level.children = [...walls.map((wall) => wall.id), zone.id, ceiling.id]
  return Object.fromEntries(
    [building, level, ...walls, door, window, zone, ceiling].map((node) => [node.id, node]),
  ) as Record<string, AnyNode>
}

for (const yaw of [0, 0.37]) {
  for (const curved of [false, true]) {
    test(`document daylight matches rest meshes, yaw ${yaw}, curved ${curved}`, () => {
      const nodes = rooms(yaw, curved)
      const scene = parityScene(
        nodes,
        createBuiltinGeometryBuilder(nodes),
        undefined,
        builtinPlugin.nodes,
      )
      try {
        const parity = daylightParity(scene.document, scene.mesh)
        expect(parity.clusters).toBeGreaterThan(0)
        expect(parity.portals).toBeGreaterThan(0)
        expect(parity.agreement).toBeGreaterThanOrEqual(0.999)
        expect(parity.doorError).toBeLessThanOrEqual(0.001)
        expect(parity.portalError).toBeLessThanOrEqual(0.001)
        expect(parity.nonEdge).toBe(0)
      } finally {
        scene.dispose()
      }
    })
  }
}

const corpus = new URL('../../../../core/src/lib/__fixtures__/plate-corpus/', import.meta.url)
for (const file of readdirSync(corpus, { recursive: true })
  .filter((file) => file.endsWith('.json'))
  .sort()) {
  test(`document daylight corpus parity: ${file}`, () => {
    const raw = JSON.parse(readFileSync(new URL(file, corpus), 'utf8'))
    const source =
      raw.sceneGraph ??
      (raw.nodes ? raw : { nodes: Array.isArray(raw) ? wallCorpusScene(raw) : raw })
    const roots =
      source.rootNodeIds ??
      Object.values(source.nodes)
        .filter((node: any) => !node.parentId)
        .map((node: any) => node.id)
    const nodes = prepareSceneSnapshot(source.nodes, roots, source).nodes
    const scene = parityScene(
      nodes,
      createBuiltinGeometryBuilder(nodes),
      undefined,
      builtinPlugin.nodes,
    )
    try {
      expect(daylightParity(scene.document, scene.mesh).agreement).toBeGreaterThanOrEqual(0.999)
    } finally {
      scene.dispose()
    }
  })
}

for (const variant of [
  'uncased',
  'railing',
  'curtain',
  'curved openings',
  'doorCloser',
  'garage-rollup',
  'corner',
  'slope',
  'arch',
  'rounded',
  'clamped',
  'base',
  'terrain',
  'item cutter',
  'scripted',
] as const) {
  test(`live daylight parity with ${variant}`, () => {
    const nodes = rooms(0.37, false)
    const wall = nodes.wall_daylight_0 as WallNode
    const door = nodes.door_daylight as DoorNode
    const artifacts = new Map<string, Group>()
    if (variant === 'uncased') {
      door.openingKind = 'opening'
      door.casingFaceA = false
      door.casingFaceB = false
    }
    if (variant === 'railing') {
      wall.wallType = 'railing'
      wall.height = 1
      wall.railing = {
        style: 'cable',
        postSpacing: 1.8,
        postSize: 0.08,
        infillSize: 0.005,
        infillGap: 0.1,
        bottomClearance: 0.1,
        cap: false,
      }
    }
    if (variant === 'curtain') wall.wallType = 'curtain'
    if (variant === 'curved openings') {
      wall.curveOffset = 0.7
      ;(nodes.wall_daylight_1 as WallNode).curveOffset = -0.5
    }
    if (variant === 'doorCloser') door.doorCloser = true
    if (variant === 'garage-rollup') door.doorType = variant
    if (variant === 'slope') wall.endHeightOffset = -1.4
    if (variant === 'arch' || variant === 'rounded') {
      door.openingShape = variant
      door.sidelightLeft = 0
      door.sidelightRight = 0
      door.transomHeight = 0
      door.height = 1.8
      door.position[1] = 0.9
      door.archHeight = 0.7
    }
    if (variant === 'clamped') door.position[0] = 0
    if (variant === 'terrain') wall.fillToTerrain = true
    if (variant === 'base') {
      const slab = SlabNode.parse({
        id: 'slab_daylight',
        parentId: wall.parentId,
        polygon: [
          [0, -1],
          [4, -1],
          [4, 1],
          [0, 1],
        ],
        elevation: 0.5,
        thickness: 0.2,
      })
      nodes[slab.id] = slab
      ;(nodes.level_daylight as LevelNode).children.push(slab.id)
    }
    if (variant === 'corner') {
      const window = nodes.window_daylight as WindowNode
      window.openingShape = 'rectangle'
      window.position[0] = window.width / 2
      const partner = WindowNode.parse({
        id: 'window_corner',
        parentId: wall.id,
        position: [8 - window.width / 2, 1.5, 0],
        width: window.width,
        height: window.height,
        corner: { end: 'end', partnerId: window.id },
      })
      window.corner = { end: 'start', partnerId: partner.id, post: 'none' }
      nodes[partner.id] = partner
      wall.children.push(partner.id)
    }
    if (variant === 'item cutter') {
      const item = ItemNode.parse({
        id: 'item_daylight',
        parentId: wall.id,
        position: [5, 1, 0],
        asset: {
          id: 'fixture',
          name: 'Fixture',
          category: 'fixture',
          thumbnail: '',
          src: '/fixture.glb',
          dimensions: [1, 2, 0.2],
        },
        source: {
          kind: 'script',
          script: 'b'.repeat(64),
          artifact: 'a'.repeat(64),
          manifest: GeometryArtifactManifest.parse({
            bounds: { min: [-0.5, -1, -0.1], max: [0.5, 1, 0.1] },
            triangles: 12,
            cutout: true,
          }),
        },
      })
      nodes[item.id] = item
      wall.children.push(item.id)
      const artifact = new Group()
      const cutter = new Mesh(new BoxGeometry(1.2, 2, 0.3), new MeshBasicMaterial())
      cutter.name = 'cutout'
      cutter.visible = false
      artifact.add(cutter)
      artifacts.set(item.id, artifact)
    }
    if (variant === 'scripted') {
      door.source = {
        kind: 'script',
        script: 'b'.repeat(64),
        artifact: 'a'.repeat(64),
        manifest: GeometryArtifactManifest.parse({
          bounds: { min: [-0.5, -1, -0.1], max: [0.5, 1, 0.1] },
          triangles: 12,
        }),
      }
      const artifact = new Group()
      artifact.userData.scriptedModel = true
      artifact.userData.itemModelSettled = true
      const glass = new Mesh(new BoxGeometry(0.8, 1.6, 0.03), new MeshBasicMaterial())
      glass.userData.slotId = 'glass'
      artifact.add(glass)
      const cutter = new Mesh(new BoxGeometry(0.7, 1.8, 0.2), new MeshBasicMaterial())
      cutter.name = 'cutout'
      cutter.visible = false
      artifact.add(cutter)
      artifacts.set(door.id, artifact)
    }
    const scene = parityScene(
      nodes,
      createBuiltinGeometryBuilder(nodes),
      artifacts,
      builtinPlugin.nodes,
    )
    try {
      if (variant !== 'uncased')
        expect(scene.document.documentWalls?.some((input) => input.id === wall.id)).toBe(false)
      // A special wall cannot force the ordinary opposite wall onto the mesh path.
      expect(scene.document.documentWalls?.some((input) => input.id === 'wall_daylight_2')).toBe(
        true,
      )
      const parity = daylightParity(scene.document, scene.mesh)
      expect(parity.doorError).toBeLessThanOrEqual(0.001)
      const root = scene.objects.get(door.id)! as Mesh
      expect(root.isMesh).toBe(true)
      expect(new Box3().setFromObject(root).isEmpty()).toBe(false)
      if (variant === 'railing' || variant === 'uncased')
        expect(root.children.filter((child) => child.visible)).toHaveLength(0)
    } finally {
      scene.dispose()
    }
  })
}

test.each(['roof', 'dormer'] as const)('live %s face frame stays on the mesh path', (host) => {
  const nodes = rooms(0.37, false)
  const roof = RoofNode.parse({
    id: 'roof_daylight',
    parentId: 'level_daylight',
    position: [4, 0, 3],
    rotation: 0.2,
  })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_daylight',
    parentId: roof.id,
    width: 6,
    depth: 4,
    position: [1, 0, 0.5],
    rotation: -0.3,
  })
  const dormer = DormerNode.parse({
    id: 'dormer_daylight',
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [1, 1, 0.5],
    rotation: 0.4,
    width: 2,
    depth: 1.5,
  })
  const window = WindowNode.parse({
    id: 'window_face',
    parentId: host === 'roof' ? segment.id : dormer.id,
    roofSegmentId: host === 'roof' ? segment.id : undefined,
    roofFace: host === 'roof' ? 'right' : undefined,
    dormerFace: host === 'dormer' ? 'right' : undefined,
    position: [0.5, 1, 0],
    operationState: 0.6,
  })
  roof.children.push(segment.id)
  segment.children.push(host === 'roof' ? window.id : dormer.id)
  dormer.children.push(window.id)
  for (const node of [roof, segment, dormer, window]) nodes[node.id] = node
  ;(nodes.level_daylight as LevelNode).children.push(roof.id)
  const scene = parityScene(
    nodes,
    createBuiltinGeometryBuilder(nodes),
    undefined,
    builtinPlugin.nodes,
  )
  try {
    const object = scene.objects.get(window.id)!
    expect(scene.document.openings.find((entry) => entry.id === window.id)?.object).toBe(object)
    // Independently verify the renderer wrapper, so deleting it cannot make both inputs agree.
    const frame =
      host === 'roof'
        ? getRoofWallFaceFrame(segment, 'right')
        : getDormerWallFaceFrame(dormer, 'right')
    expect(object.parent!.position.toArray()).toEqual(frame.origin)
    expect(object.parent!.rotation.y).toBe(frame.yaw)
    expect(daylightParity(scene.document, scene.mesh).portals).toBeGreaterThan(1)
  } finally {
    scene.dispose()
  }
})

test('live moving groups are posed at rest and restored, not pre-zeroed by the fixture', () => {
  const nodes = rooms(0, false)
  const scene = parityScene(
    nodes,
    createBuiltinGeometryBuilder(nodes),
    undefined,
    builtinPlugin.nodes,
  )
  try {
    const root = scene.objects.get('door_daylight')!
    const leaf = root.children.find((child) => child.userData.pascalSwingLeaf)!
    expect(Math.abs(leaf.rotation.y)).toBeGreaterThan(0.5)
    const before = leaf.quaternion.clone()
    const sash = scene.objects.get('window_daylight')!.getObjectByName('casement-window-sash')!
    expect(Math.abs(sash.rotation.y)).toBeGreaterThan(0.5)
    const sashBefore = sash.quaternion.clone()
    const restore = restRoomOpenings()
    expect(leaf.rotation.y).toBe(0)
    expect(sash.rotation.y).toBeCloseTo(0)
    restore()
    expect(leaf.quaternion.equals(before)).toBe(true)
    expect(sash.quaternion.equals(sashBefore)).toBe(true)
    daylightParity(scene.document, scene.mesh)
  } finally {
    scene.dispose()
  }
})

test('evicting opening bounds does not dispose buffers still shared by clones', () => {
  const node = DoorNode.parse({ id: 'door_cached', openingKind: 'opening', width: 0.713 })
  const clone = documentRoomOpening(node, {})
  let disposed = 0
  clone.traverse((part) => {
    if (part instanceof Mesh) part.geometry.addEventListener('dispose', () => disposed++)
  })
  const before = new Box3().setFromObject(clone)
  for (let variant = 0; variant < 514; variant++)
    documentRoomOpening({ ...node, width: 1 + variant / 1000 }, {})
  expect(disposed).toBe(0)
  expect(new Box3().setFromObject(clone).equals(before)).toBe(true)
})

test('a dormer window reference keeps its mesh even with a level parent', () => {
  const node = WindowNode.parse({ id: 'window_dormer_guard', dormerId: 'dormer_guard' })
  expect(usesDocumentRoomGeometry(node, {})).toBe(false)
})

test('legacy child-linked levels use the building transform and tilt fallback', () => {
  const nodes = rooms(0.37, false)
  const level = nodes.level_daylight as LevelNode
  const door = nodes.door_daylight as DoorNode
  const expected = documentRoomMatrix(door, nodes)
  nodes[level.id] = { ...level, parentId: null }
  expect(documentRoomMatrix(door, nodes).elements).toEqual(expected.elements)
  const building = nodes.building_daylight as BuildingNode
  nodes[building.id] = { ...building, rotation: [0.1, 0.37, 0] }
  // Tilt cannot be represented by a plan extrusion.
  expect(usesDocumentRoomGeometry(nodes.wall_daylight_0 as WallNode, nodes)).toBe(false)
})

test('ordinary walls on unzoned levels also use document geometry', () => {
  const nodes = rooms(0, false)
  const level = LevelNode.parse({ id: 'level_unzoned', parentId: 'building_daylight', level: 1 })
  const wall = WallNode.parse({
    id: 'wall_unzoned',
    parentId: level.id,
    start: [0, 0],
    end: [8, 0],
  })
  level.children.push(wall.id)
  nodes[level.id] = level
  nodes[wall.id] = wall
  ;(nodes.building_daylight as BuildingNode).children.push(level.id)
  const scene = parityScene(
    nodes,
    createBuiltinGeometryBuilder(nodes),
    undefined,
    builtinPlugin.nodes,
  )
  try {
    expect(scene.document.documentWalls?.some((input) => input.id === wall.id)).toBe(true)
    daylightParity(scene.document, scene.mesh)
  } finally {
    scene.dispose()
  }
})
