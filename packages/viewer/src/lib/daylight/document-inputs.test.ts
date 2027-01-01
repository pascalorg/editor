// @ts-expect-error — Bun is the test runner, not a production dependency.
import { expect, spyOn, test } from 'bun:test'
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
  sceneRegistry,
  useScene,
  usesDocumentRoomGeometry,
  WallNode,
  WindowNode,
  wallSupportForNodes,
  ZoneNode,
} from '@pascal-app/core'
import { prepareSceneSnapshot } from '@pascal-app/core/store'
// biome-ignore lint/style/noRestrictedImports: Reference uses the live built-in host capabilities.
import { builtinPlugin } from '@pascal-app/nodes'
// biome-ignore lint/style/noRestrictedImports: Parity uses the same public builders as the host.
import { createBuiltinGeometryBuilder } from '@pascal-app/nodes/geometry'
import { Box3, BoxGeometry, Group, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three'
import { multiLevelWallFixture } from '../../../../../fixtures/multi-level-wall'
import * as doorRecipe from '../../systems/door/door-recipe'
import { notifyWallRebuilt } from '../../systems/wall/wall-rebuild-notifications'
import * as windowRecipe from '../../systems/window/window-recipe'
import { daylightParity, parityScene, wallCorpusScene } from './__tests__/parity'
import { reuseRoomInputRevisions, snapshotRoomInput } from './build-input'
import { documentRoomMatrix, documentRoomOpening } from './document-openings'
import { documentWallBlocks } from './document-walls'
import { lampFeeds, liveRoomScene, liveRoomSceneSteps, restRoomOpenings } from './room-scene'
import { RoomLighting } from './rooms'
import { affectedRoomBounds, roomGeometryBusy } from './scene-changes'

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

test.each(['stepped base', 'face bottoms', 'non-cutting item'] as const)(
  'document daylight and short probes match meshes with %s',
  (variant) => {
    const nodes = rooms(0.37, false)
    const wall = nodes.wall_daylight_0 as WallNode
    const level = nodes.level_daylight as LevelNode
    ;(nodes.window_daylight as WindowNode).openingShape = 'rectangle'
    const artifacts = new Map<string, Group>()
    if (variant === 'non-cutting item') {
      const item = ItemNode.parse({
        id: 'item_art',
        parentId: wall.id,
        position: [6, 1.6, 0],
        asset: {
          id: 'art',
          name: 'Art',
          category: 'art',
          thumbnail: '',
          src: '/art.glb',
          attachTo: 'wall-side',
        },
      })
      nodes[item.id] = item
      wall.children.push(item.id)
      const art = new Group()
      const panel = new Mesh(new BoxGeometry(1, 1, 0.05), new MeshBasicMaterial())
      panel.name = 'art'
      art.add(panel)
      artifacts.set(item.id, art)
    } else {
      const slab = SlabNode.parse({
        id: 'slab_probe',
        parentId: level.id,
        polygon:
          variant === 'stepped base'
            ? [
                [-1, -1],
                [4, -1],
                [4, 7],
                [-1, 7],
              ]
            : [
                [-1, -1],
                [9, -1],
                [9, 7],
                [-1, 7],
              ],
        elevation: variant === 'stepped base' ? 0.6 : 0.05,
        thickness: 0.1,
      })
      nodes[slab.id] = slab
      level.children.push(slab.id)
      if (variant === 'face bottoms') {
        wall.supportOffset = 0.55
        slab.boundary = 'auto'
        slab.plateRole = 'base'
        slab.zoneIds = ['zone_daylight']
        slab.polygon = [
          [-0.1, -0.1],
          [8.1, -0.1],
          [8.1, 6.1],
          [-0.1, 6.1],
        ]
        ;(nodes.zone_daylight as ZoneNode).floor = { elevation: 0.05 }
        ;(nodes.zone_daylight as ZoneNode).spaceRole = 'room'
      }
    }
    const scene = parityScene(
      nodes,
      createBuiltinGeometryBuilder(nodes),
      artifacts,
      builtinPlugin.nodes,
    )
    try {
      const input = scene.document.documentWalls!.find((input) => input.id === wall.id)!
      expect(input).toBeDefined()
      if (variant !== 'non-cutting item')
        expect(new Set(input.baseSpans.map((span) => span.elevation)).size).toBeGreaterThan(1)
      const support = wallSupportForNodes(wall, nodes)
      const root = scene.objects.get(wall.id)!
      const meshes = root.children.filter(
        (child): child is Mesh => child instanceof Mesh && !child.name,
      )
      let blocked = 0,
        open = 0
      for (const x of [0.2, 3.8, 4.2, 6]) {
        for (const height of [0.35, 1.6]) {
          // Both half bodies, the internal face and the longitudinal step riser.
          for (const [z, dx, dz, far] of [
            [0.4, 0, -1, 0.35],
            [-0.4, 0, 1, 0.35],
            [0.4, 0, -1, 0.9],
            [0.025, 1, 0, 0.4],
          ]) {
            const origin = new Vector3(x, height - support.elevation, z).applyMatrix4(
              root.matrixWorld,
            )
            const direction = new Vector3(dx, 0, dz).transformDirection(root.matrixWorld)
            const ray = new Raycaster(origin, direction, 0, far)
            const expected = ray.intersectObjects(meshes, false).length > 0
            expect(documentWallBlocks(ray, [input], [])).toBe(expected)
            if (expected) blocked++
            else open++
          }
        }
      }
      expect(blocked).toBeGreaterThan(0)
      expect(open).toBeGreaterThan(0)
      expect(daylightParity(scene.document, scene.mesh).agreement).toBe(1)
      if (variant === 'non-cutting item') {
        useScene.setState({ dirtyNodes: new Set([wall.id]) })
        expect(roomGeometryBusy()).toBe(false)
        const item = scene.objects.get('item_art')!
        const cutter = new Mesh(new BoxGeometry(1, 1, 0.3), new MeshBasicMaterial())
        cutter.visible = false
        cutter.name = 'cut:slab'
        item.add(cutter)
        expect(liveRoomScene(true)!.documentWalls!.some((input) => input.id === wall.id)).toBe(true)
        // A legacy GLB's cutter can arrive after the document level cache was populated.
        cutter.userData.name = 'cut:wall'
        notifyWallRebuilt(wall.id)
        expect(liveRoomScene(true)!.documentWalls!.some((input) => input.id === wall.id)).toBe(
          false,
        )
        expect(roomGeometryBusy()).toBe(true)
        item.remove(cutter)
        cutter.geometry.dispose()
        ;(cutter.material as MeshBasicMaterial).dispose()
        expect(liveRoomScene(true)!.documentWalls!.some((input) => input.id === wall.id)).toBe(true)
        expect(roomGeometryBusy()).toBe(false)
      }
    } finally {
      scene.dispose()
    }
  },
)

test.each(['floor-length window', 2.2, 2.4, 2.7] as const)(
  'padded and full-height %s cut bounds match the wall mesh',
  (variant) => {
    const nodes = rooms(0, false)
    const building = nodes.building_daylight as BuildingNode
    building.position = [0, 0, 0]
    const wall = nodes.wall_daylight_0 as WallNode
    const level = nodes.level_daylight as LevelNode
    const window = nodes.window_daylight as WindowNode
    window.openingShape = 'rectangle'
    const door = nodes.door_daylight as DoorNode
    door.doorType = 'hinged'
    door.sidelightLeft = 0
    door.transomHeight = 0
    door.openingKind = 'opening'
    if (variant === 'floor-length window') {
      const slab = SlabNode.parse({
        id: 'slab_raised',
        parentId: level.id,
        boundary: 'auto',
        zoneIds: ['zone_daylight'],
        elevation: 0.36,
        thickness: 0.1,
        polygon: [
          [-0.1, -0.1],
          [8.1, -0.1],
          [8.1, 6.1],
          [-0.1, 6.1],
        ],
      })
      nodes[slab.id] = slab
      level.children.push(slab.id)
      const zone = nodes.zone_daylight as ZoneNode
      zone.spaceRole = 'room'
      zone.floor = { elevation: 0.36 }
      window.parentId = wall.id
      window.position = [5, 1, 0]
      window.height = 2
      window.verticalAnchor = 'wall'
      ;(nodes.wall_daylight_1 as WallNode).children = []
      wall.children.push(window.id)
    } else {
      wall.height = variant
      door.height = variant
      door.position = [2, variant / 2, 0]
    }
    const scene = parityScene(
      nodes,
      createBuiltinGeometryBuilder(nodes),
      undefined,
      builtinPlugin.nodes,
    )
    try {
      const input = scene.document.documentWalls!.find((entry) => entry.id === wall.id)!
      const support = wallSupportForNodes(wall, nodes)
      if (variant === 'floor-length window') {
        expect(support.elevation).toBeCloseTo(0.36)
        expect(support.faceBottom.b[0]!.elevation).toBe(0)
        const ray = new Raycaster(new Vector3(5, 0.35, -0.4), new Vector3(0, 0, 1), 0, 0.9)
        expect(documentWallBlocks(ray, [input], [])).toBe(false)
      } else {
        expect(input.openings[0]!.head).toBe(input.top[0])
      }
      expect(daylightParity(scene.document, scene.mesh).agreement).toBe(1)
    } finally {
      scene.dispose()
    }
  },
)

test.each(['raised door', 'stepped parapet', 'stepped empty body'] as const)(
  'translated Float32 heights preserve mesh daylight for %s',
  (variant) => {
    const nodes = rooms(0, false)
    ;(nodes.building_daylight as BuildingNode).position = [0, 0, 0]
    const wall = nodes.wall_daylight_0 as WallNode
    const level = nodes.level_daylight as LevelNode
    const door = nodes.door_daylight as DoorNode
    ;(nodes.window_daylight as WindowNode).openingShape = 'rectangle'
    const raised = variant === 'raised door'
    const elevation = variant === 'stepped empty body' ? 0.5 : 0.35
    wall.height = raised ? 2.1 : variant === 'stepped parapet' ? 1 : 0.5
    if (variant === 'stepped empty body') level.height = 0.5
    if (raised) {
      door.height = 2.1
      door.position = [2, 1.05, 0]
      door.sidelightLeft = 0
      door.transomHeight = 0
      door.openingKind = 'opening'
      const zone = nodes.zone_daylight as ZoneNode
      zone.spaceRole = 'room'
      zone.floor = { elevation }
    } else {
      wall.children = []
      delete nodes[door.id]
    }
    const slab = SlabNode.parse({
      id: 'slab_float_heights',
      parentId: level.id,
      elevation,
      thickness: 0.1,
      ...(raised ? { boundary: 'auto', zoneIds: ['zone_daylight'] } : {}),
      polygon: [
        [-0.1, -0.1],
        [raised ? 8.1 : 4, -0.1],
        [raised ? 8.1 : 4, 6.1],
        [-0.1, 6.1],
      ],
    })
    nodes[slab.id] = slab
    level.children.push(slab.id)
    const scene = parityScene(
      nodes,
      createBuiltinGeometryBuilder(nodes),
      undefined,
      builtinPlugin.nodes,
    )
    try {
      const input = scene.document.documentWalls!.find((entry) => entry.id === wall.id)!
      const support = wallSupportForNodes(wall, nodes)
      expect(support.elevation).toBe(elevation)
      if (raised) {
        expect(support.faceBottom.b[0]!.elevation).toBe(0)
        // The mesh retains a sub-micron lintel; its all-height projection closes the doorway.
        expect(input.top[0]).toBeGreaterThan(input.openings[0]!.head)
        expect(input.mapFootprints).toHaveLength(1)
      } else {
        const root = scene.objects.get(wall.id)!
        const meshes = root.children.filter(
          (child): child is Mesh => child instanceof Mesh && !child.name,
        )
        const ray = new Raycaster(new Vector3(2, 0.35, -0.4), new Vector3(0, 0, 1), 0, 0.9)
        expect(documentWallBlocks(ray, [input], [])).toBe(
          ray.intersectObjects(meshes, false).length > 0,
        )
        if (variant === 'stepped empty body') {
          expect(input.top[0]).toBe(0.5)
          expect(input.mapFootprints.some((ring) => ring.some(([x]) => x < 3))).toBe(true)
        }
      }
      const parity = daylightParity(scene.document, scene.mesh)
      expect(parity.agreement).toBe(1)
      expect(parity.nonEdge).toBe(0)
      expect(parity.doorError).toBeLessThanOrEqual(0.001)
      expect(parity.portalError).toBeLessThanOrEqual(0.001)
    } finally {
      scene.dispose()
    }
  },
)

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
  }, 240_000)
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
  'catalog cutter',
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
    if (variant === 'item cutter' || variant === 'catalog cutter') {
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
        source:
          variant === 'catalog cutter'
            ? undefined
            : {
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
      expect(scene.document.documentWalls?.some((input) => input.id === wall.id)).toBe(
        variant === 'uncased' || variant === 'base',
      )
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

test('unrelated item edits reuse wall support and opening selection across cached levels', () => {
  const nodes = rooms(0, false)
  ;(nodes.window_daylight as WindowNode).openingShape = 'rectangle'
  const item = ItemNode.parse({
    id: 'item_unrelated',
    parentId: 'level_daylight',
    asset: { id: 'art', name: 'Art', category: 'art', thumbnail: '', src: '/art.glb' },
  })
  nodes[item.id] = item
  let supportReads = 0
  for (const node of Object.values(nodes)) {
    if (node.type !== 'wall') continue
    Object.defineProperty(node, 'supportOffset', {
      enumerable: false,
      get: () => {
        supportReads++
        return 0
      },
    })
  }
  const scene = parityScene(
    nodes,
    createBuiltinGeometryBuilder(nodes),
    undefined,
    builtinPlugin.nodes,
  )
  const getState = spyOn(useScene, 'getState').mockReturnValue({
    ...useScene.getState(),
    nodes,
  } as never)
  try {
    const before = liveRoomScene(true)!
    getState.mockReturnValue({
      ...useScene.getState(),
      nodes: { ...nodes, [item.id]: { ...item, name: 'Renamed' } },
    } as never)
    supportReads = 0
    const after = liveRoomScene(true)!
    expect(after.documentWalls).toEqual(before.documentWalls)
    expect(after.openings.map((opening) => opening.id)).toEqual(
      before.openings.map((opening) => opening.id),
    )
    expect(supportReads).toBe(0)
  } finally {
    getState.mockRestore()
    scene.dispose()
  }
})

test.each([
  [0.35, false],
  [1.6, false],
  [0.35, true],
  [1.6, true],
] as const)('nominally empty body at %s m, stepped %s, matches mesh probes', (height, stepped) => {
  const nodes = rooms(0, false)
  ;(nodes.building_daylight as BuildingNode).position = [0, 0, 0]
  const level = nodes.level_daylight as LevelNode
  level.height = height
  const wall = nodes.wall_daylight_0 as WallNode
  wall.children = []
  delete nodes.door_daylight
  wall.height = height
  if (stepped) {
    const slab = SlabNode.parse({
      id: 'slab_empty_step',
      parentId: level.id,
      elevation: height,
      thickness: 0.1,
      polygon: [
        [-1, -1],
        [4, -1],
        [4, 7],
        [-1, 7],
      ],
    })
    nodes[slab.id] = slab
    level.children.push(slab.id)
  } else wall.supportOffset = height
  const scene = parityScene(
    nodes,
    createBuiltinGeometryBuilder(nodes),
    undefined,
    builtinPlugin.nodes,
  )
  try {
    const input = scene.document.documentWalls!.find((entry) => entry.id === wall.id)!
    const root = scene.objects.get(wall.id)!
    const meshes = root.children.filter((child): child is Mesh => child instanceof Mesh)
    for (const y of [height, input.top[0]]) {
      const ray = new Raycaster(new Vector3(1, y, -0.4), new Vector3(0, 0, 1), 0, 0.9)
      expect(documentWallBlocks(ray, [input], [])).toBe(
        ray.intersectObjects(meshes, false).length > 0,
      )
    }
    if (stepped) {
      expect(input.bottom).toBeLessThan(input.top[0])
      expect(Math.max(...input.baseSpans.map((span) => span.elevation))).toBeCloseTo(height, 6)
    } else expect(input.mapFootprints).toEqual([])
  } finally {
    scene.dispose()
  }
})

test('a daylight opening stays local above 256 rooms without reading a mesh', () => {
  const previous = useScene.document.retainedView()
  const nodes = rooms(0, false)
  const level = nodes.level_daylight as LevelNode
  ;(nodes.wall_daylight_0 as WallNode).end = [30, 0]
  const extra = LevelNode.parse({ id: 'level_other', parentId: level.parentId, level: 1 })
  nodes[extra.id] = extra
  ;(nodes.building_daylight as BuildingNode).children.push(extra.id)
  for (let i = 0; i < 300; i++) {
    const parent = i === 0 ? extra : level
    const x = i * 10
    const zone = ZoneNode.parse({
      id: `zone_local_${i}`,
      parentId: parent.id,
      name: 'Room',
      polygon: [
        [x, 0],
        [x + 8, 0],
        [x + 8, 6],
        [x, 6],
      ],
    })
    nodes[zone.id] = zone
    parent.children.push(zone.id)
  }
  const meshRead = spyOn(Box3.prototype, 'setFromObject')
  const object = new Group()
  const doorId = 'door_daylight'
  const oldObject = sceneRegistry.nodes.get(doorId)
  try {
    useScene.document.load({ ...previous, nodes, rootNodeIds: ['building_daylight'] })
    sceneRegistry.nodes.set(doorId, object)
    const before = useScene.document.retainedView().nodes
    const scans = useScene.document.diagnostics.nodeEnumerations
    expect(affectedRoomBounds(new Set([doorId]))).toHaveLength(1)
    useScene.getState().updateNode(doorId, { position: [22, 1.1, 0] })
    expect(affectedRoomBounds(new Set([doorId]), before)).toHaveLength(2)
    expect(affectedRoomBounds(new Set([doorId]))).toHaveLength(1)
    expect(meshRead).not.toHaveBeenCalled()
    expect(useScene.document.diagnostics.nodeEnumerations).toBe(scans)
  } finally {
    meshRead.mockRestore()
    if (oldObject) sceneRegistry.nodes.set(doorId, oldObject)
    else sceneRegistry.nodes.delete(doorId)
    useScene.document.load(previous)
  }
})

test('room bounds cover both sides of a slab and all bands of a wall and its openings', () => {
  const previous = useScene.document.snapshot()
  const { doc, levels, slabs, walls, openings } = multiLevelWallFixture()
  doc.transact({ origin: 'local', history: 'ignore' }, (tx) => {
    for (const level of levels)
      tx.createNode(
        ZoneNode.parse({
          id: `zone_${level.id}`,
          parentId: level.id,
          name: 'Room',
          polygon: slabs[0]!.polygon,
        }),
        level.id,
      )
  })
  try {
    useScene.document.load(doc.snapshot())
    const count = (id: string) => affectedRoomBounds(new Set([id]))?.length
    expect([count(slabs[1]!.id), count(walls[0]!.id), count(openings[0]!.id)]).toEqual([2, 3, 3])
    expect(affectedRoomBounds(new Set([walls[0]!.id, 'wall_deleted']))).toBeUndefined()
  } finally {
    useScene.document.load(previous)
  }
})

test('cancelling live room collection leaves the previous result intact and restarts at the latest pose', () => {
  const previous = useScene.document.snapshot()
  const nodes = rooms(0, false)
  const zone = new Group()
  sceneRegistry.byType.zone!.add('zone_daylight')
  sceneRegistry.nodes.set('zone_daylight', zone)
  try {
    useScene.document.load({ ...previous, nodes, rootNodeIds: ['building_daylight'] })
    const original = liveRoomScene(true)!
    const work = liveRoomSceneSteps(true)
    zone.position.x = 10
    expect(work.next().done).toBe(false)
    expect(work.next().done).toBe(false)
    work.return(null)
    zone.position.x = 20
    const latest = liveRoomScene(true)!
    expect(original.zones[0]!.polygon[0]).toEqual([0, 0])
    expect(latest.zones[0]!.polygon[0]).toEqual([20, 0])
    expect(latest.documentWalls).toEqual(original.documentWalls)
  } finally {
    sceneRegistry.byType.zone!.delete('zone_daylight')
    sceneRegistry.nodes.delete('zone_daylight')
    useScene.document.load(previous)
  }
})

test('repeated opening shapes build once per resolved host and retain independent poses', () => {
  const doors = spyOn(doorRecipe, 'buildPlainDoorGeometry')
  const windows = spyOn(windowRecipe, 'buildPlainWindowGeometry')
  try {
    const door = DoorNode.parse({ id: 'door_repeat', width: 0.78123 })
    const window = WindowNode.parse({ id: 'window_repeat', width: 1.78123 })
    for (let i = 0; i < 32; i++) {
      const wall = WallNode.parse({
        id: `wall_repeat_${i}`,
        start: [0, i],
        end: [6, i],
        thickness: 0.2,
      })
      const nodes = { [wall.id]: wall }
      const host = {
        parentId: wall.id,
        wallId: wall.id,
        position: [2, 1, 0] as [number, number, number],
      }
      const placed = documentRoomOpening({ ...door, ...host, id: `door_repeat_${i}` }, nodes)
      expect(placed.matrixWorld.elements[14]).toBeCloseTo(i)
      documentRoomOpening({ ...window, ...host, id: `window_repeat_${i}` }, nodes)
    }
    expect(doors).toHaveBeenCalledTimes(1)
    expect(windows).toHaveBeenCalledTimes(1)
    const wall = WallNode.parse({ id: 'wall_deep', start: [0, 0], end: [6, 0], thickness: 0.5 })
    const deep = { ...door, wallId: wall.id, parentId: wall.id }
    documentRoomOpening(deep, { [wall.id]: wall })
    documentRoomOpening({ ...deep, width: 1.37123 }, { [wall.id]: wall })
    expect(doors).toHaveBeenCalledTimes(3)
  } finally {
    doors.mockRestore()
    windows.mockRestore()
  }
})

test('compiled cover snapshots keep unchanged revisions and detect both pose and buffer edits', () => {
  const previous = useScene.document.snapshot()
  const nodes = rooms(0, false)
  const geometry = new BoxGeometry()
  const material = new MeshBasicMaterial()
  const covers = Array.from({ length: 12 }, (_, i) => {
    const id = `slab_snapshot_${i}`
    const frame = Object.assign(new Group(), {
      nodeId: id,
      compiler: {
        forEachGeometry(_: string, visit: (...args: unknown[]) => void) {
          visit(geometry, frame.matrixWorld, {}, material)
        },
      },
    })
    frame.userData.compilerStandIn = true
    sceneRegistry.byType.slab!.add(id)
    sceneRegistry.nodes.set(id, frame)
    return frame
  })
  sceneRegistry.byType.zone!.add('zone_daylight')
  sceneRegistry.nodes.set('zone_daylight', new Group())
  const snapshots: ReturnType<typeof snapshotRoomInput>[] = []
  try {
    useScene.document.load({ ...previous, nodes, rootNodeIds: ['building_daylight'] })
    const read = () => {
      const last = snapshots.at(-1)
      const current = snapshotRoomInput(liveRoomScene(true)!)
      snapshots.push(current)
      for (const _ of reuseRoomInputRevisions(current.input, last?.input)) {
        // Drain the same incremental comparison as the live job.
      }
      return current.input.covers.map(({ object }) => object.userData.roomRevision)
    }
    const first = read()
    expect(first).toHaveLength(12)
    covers[2]!.matrixWorld.makeTranslation(1, 0, 0)
    const moved = read()
    expect(moved.filter((revision, i) => revision !== first[i])).toHaveLength(1)
    geometry.translate(0, 1, 0)
    expect(read().filter((revision, i) => revision !== moved[i])).toHaveLength(12)
  } finally {
    for (const snapshot of snapshots) snapshot.dispose()
    geometry.dispose()
    material.dispose()
    for (const frame of covers) {
      sceneRegistry.byType.slab!.delete(frame.nodeId)
      sceneRegistry.nodes.delete(frame.nodeId)
    }
    sceneRegistry.byType.zone!.delete('zone_daylight')
    sceneRegistry.nodes.delete('zone_daylight')
    useScene.document.load(previous)
  }
})

test('linked storeys share opening and lamp controls with distinct mirrored world-space ray inputs', () => {
  const nodes = rooms(0.37, false)
  const building = nodes.building_daylight as BuildingNode
  const master = nodes.level_daylight as LevelNode
  const linked = LevelNode.parse({
    id: 'level_link',
    parentId: building.id,
    level: 1,
    instanceOf: { prototypeLevelId: master.id, rotationDeg: 90, mirrorAxis: 'x' },
  })
  nodes[linked.id] = linked
  building.children.push(linked.id)
  const zone = nodes.zone_daylight as ZoneNode
  const hole: [number, number][] = [
    [3, 2],
    [5, 2],
    [5, 4],
    [3, 4],
  ]
  zone.holes = [hole]
  const slab = SlabNode.parse({
    id: 'slab_daylight',
    parentId: master.id,
    polygon: zone.polygon,
    holes: [hole],
  })
  nodes[slab.id] = slab
  master.children.push(slab.id)
  const scene = parityScene(
    nodes,
    createBuiltinGeometryBuilder(nodes),
    undefined,
    builtinPlugin.nodes,
  )
  const world = (x: number, y: number, z: number) =>
    scene.objects.get(master.id)!.localToWorld(new Vector3(x, y, z))
  // Rotate 90° around Y after mirroring X. The composed plan transform swaps x and z.
  const placed = (x: number, y: number, z: number) =>
    scene.objects.get(linked.id)!.localToWorld(new Vector3(z, y, x))
  const feed = {
    lights: () => [
      {
        key: 'master-light',
        nodeId: zone.id,
        distance: 5,
        color: '#fff',
        getWorldPosition: (out: Vector3) => {
          out.copy(world(2, 2, 1))
          return true
        },
        spot: { direction: [1, 0, 0] as const },
      },
    ],
    intensity: () => 1,
  }
  lampFeeds.add(feed)
  const lighting = new RoomLighting()
  try {
    const input = liveRoomScene(true)!
    expect(input.zones).toHaveLength(2)
    expect(input.zones[1]!.id).not.toBe(zone.id)
    expect(input.levels[1]!.y).toBeGreaterThan(input.levels[0]!.y)
    expect(input.covers.filter((c) => c.kind === 'slab')).toHaveLength(2)
    const cut = placed(3, 0, 2)
    const linkedSlab = input.covers.find((c) => c.kind === 'slab' && c.levelIndex === 1)!
    expect(linkedSlab.holes![0]![0]![0]).toBeCloseTo(cut.x)
    expect(linkedSlab.holes![0]![0]![1]).toBeCloseTo(cut.z)
    expect(input.verticalOpenings?.some((o) => o.levelIndex === 1 && o.direction === -1)).toBe(true)
    expect(input.openings.filter((o) => o.instance)).toHaveLength(2)
    const walls = input.documentWalls!.filter((w) => w.levelIndex === 1)
    expect(walls.length).toBeGreaterThan(0)
    const original = input.documentWalls!.find((w) => w.levelIndex === 0)!
    expect(walls[0]!.bottom - original.bottom).toBeCloseTo(input.levels[1]!.y - input.levels[0]!.y)
    expect(input.lamps[1]!.position.distanceTo(placed(2, 2, 1))).toBeLessThan(1e-6)
    expect(input.lamps[1]!.spot!.direction.length()).toBeCloseTo(1)
    lighting.build(input)
    expect(lighting.rooms.map((r) => r.enclosed)).toEqual([true, true])
    expect(lighting.rooms[1]!.ceilingY - lighting.rooms[0]!.ceilingY).toBeCloseTo(
      input.levels[1]!.y - input.levels[0]!.y,
      1,
    )
    expect(lighting.roomAt(placed(4, 1, 3))).toBe(-1)
    expect(lighting.roomAt(placed(2, 1, 1))).toBe(1)
    expect(lighting.rooms[1]!.portals.some((p) => p.kind === 0)).toBe(true)
    expect(lighting.rooms[1]!.lamps.map((l) => l.itemId)).toEqual(['master-light'])
  } finally {
    lampFeeds.delete(feed)
    lighting.dispose()
    scene.dispose()
  }
})
