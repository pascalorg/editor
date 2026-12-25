import { strict as assert } from 'node:assert'
import {
  type AnyNode,
  type AnyNodeId,
  CEILING_DRAW_OFFSET,
  CeilingNode,
  DoorNode,
  extractRooms,
  getDormerWallFaceFrame,
  getLevelElevations,
  getRoofWallFaceFrame,
  LevelNode,
  type NodeDefinition,
  nodeRegistry,
  resolveCeilingHeight,
  sceneRegistry,
  useScene,
  WallNode,
  WindowNode,
  wallSupportForNodes,
  ZoneNode,
} from '@pascal-app/core'
import type { PlainGeometryResult } from '@pascal-app/core/geometry'
import {
  BackSide,
  Box3,
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  FrontSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  Vector3,
} from 'three'
import { updateDoorMesh } from '../../../systems/door/door-system'
import { updateWindowMesh } from '../../../systems/window/window-system'
import { disposeObject3DResources } from '../../dispose-object3d'
import { snapshotRoomInput } from '../build-input'
import { liveRoomScene, restRoomOpenings } from '../room-scene'
import { RoomLighting, type RoomSceneInput } from '../rooms'

/** Build the reference meshes through the same public host registry used by headless export. */
export function parityScene(
  nodes: Record<string, AnyNode>,
  build: (node: AnyNode) => PlainGeometryResult | undefined,
  artifacts: ReadonlyMap<string, Object3D> = new Map(),
  definitions: readonly NodeDefinition[] = [],
) {
  const restoreRegistry = nodeRegistry._snapshot()
  for (const definition of definitions)
    if (!nodeRegistry.has(definition.kind)) nodeRegistry._register(definition)
  const previous = useScene.getState()
  const objects = new Map<string, Object3D>()
  const oldObjects = new Map(sceneRegistry.nodes)
  const oldTypes = Object.fromEntries(
    Object.entries(sceneRegistry.byType).map(([key, ids]) => [key, new Set(ids)]),
  )
  const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  const structural = new Set([
    'site',
    'building',
    'level',
    'wall',
    'zone',
    'slab',
    'ceiling',
    'roof',
    'roof-segment',
    'dormer',
    'item',
    'door',
    'window',
  ])
  for (const node of Object.values(nodes)) {
    if (!structural.has(node.type)) continue
    const root =
      node.type === 'door' || node.type === 'window'
        ? new Mesh(new BufferGeometry(), new MeshBasicMaterial())
        : new Group()
    root.name = node.id
    if ('position' in node) root.position.fromArray(node.position as number[])
    if ('rotation' in node) {
      if (typeof node.rotation === 'number') root.rotation.y = node.rotation
      else root.rotation.set(...(node.rotation as [number, number, number]))
    }
    if (node.type === 'level') root.position.y = elevations.get(node.id)?.baseY ?? 0
    if (node.type === 'ceiling')
      root.position.y = resolveCeilingHeight(node, nodes) - CEILING_DRAW_OFFSET
    if (node.type === 'wall') {
      root.position.set(node.start[0], wallSupportForNodes(node, nodes).elevation, node.start[1])
      root.rotation.y = -Math.atan2(node.end[1] - node.start[1], node.end[0] - node.start[0])
    }
    objects.set(node.id, root)
  }
  const scene = new Group()
  for (const [id, object] of objects) {
    const node = nodes[id]!
    let parent = objects.get(node.parentId ?? '') ?? scene
    if ('roofSegmentId' in node && node.roofSegmentId) {
      const segment = nodes[node.roofSegmentId]
      if (segment?.type === 'roof-segment') {
        const segmentFrame = new Group()
        segmentFrame.position.fromArray(segment.position)
        segmentFrame.rotation.y = segment.rotation
        ;(objects.get(segment.parentId ?? '') ?? scene).add(segmentFrame)
        parent = segmentFrame
        if ((node.type === 'door' || node.type === 'window') && node.roofFace) {
          const frame = getRoofWallFaceFrame(segment, node.roofFace)
          const face = new Group()
          face.position.fromArray(frame.origin)
          face.rotation.y = frame.yaw
          parent.add(face)
          parent = face
        }
      }
    }
    const host = node.parentId ? nodes[node.parentId] : undefined
    if (node.type === 'window' && host?.type === 'dormer') {
      const frame = getDormerWallFaceFrame(host, node.dormerFace ?? 'front')
      const face = new Group()
      face.position.fromArray(frame.origin)
      face.rotation.y = frame.yaw
      parent.add(face)
      parent = face
    }
    parent.add(object)
  }
  scene.updateMatrixWorld(true)
  sceneRegistry.clear()
  // Replay the reference snapshot verbatim, including historic openings
  // whose spans a new edit would reject.
  useScene.document.load({
    ...useScene.document.snapshot(),
    nodes: nodes as never,
    rootNodeIds: Object.values(nodes)
      .filter((node) => !node.parentId)
      .map((node) => node.id),
  })
  useScene.setState({ dirtyNodes: new Set() })
  for (const [id, object] of objects) {
    sceneRegistry.nodes.set(id, object)
    sceneRegistry.byType[nodes[id]!.type]!.add(id)
  }
  // Use the live systems, including hitboxes, moving groups and authored operation state.
  // Script fixtures supply the loaded artifact just as the renderer would.
  for (const node of Object.values(nodes)) {
    if (node.type === 'item') {
      const artifact = artifacts.get(node.id)
      if (artifact) objects.get(node.id)!.add(artifact)
    }
    if (node.type !== 'door' && node.type !== 'window') continue
    const root = objects.get(node.id)! as Mesh
    const artifact = artifacts.get(node.id)
    if (artifact) root.add(artifact)
    const update = node.type === 'door' ? updateDoorMesh : updateWindowMesh
    assert(update(node as never, root, { textures: false }), `Opening did not settle: ${node.id}`)
  }
  scene.updateMatrixWorld(true)
  for (const node of Object.values(nodes)) {
    if (node.type === 'door' || node.type === 'window' || node.type === 'item') continue
    const root = objects.get(node.id)
    if (!root) continue
    const result = build(node)
    for (const part of result?.parts ?? []) {
      const geometry = new BufferGeometry()
      geometry.setAttribute('position', new BufferAttribute(part.positions, 3))
      if (part.indices) geometry.setIndex(new BufferAttribute(part.indices, 1))
      geometry.boundingBox = new Box3(
        new Vector3(...part.bounds.slice(0, 3)),
        new Vector3(...part.bounds.slice(3)),
      )
      const mesh = new Mesh(
        geometry,
        new MeshBasicMaterial({
          side: part.side === 'back' ? BackSide : part.side === 'double' ? DoubleSide : FrontSide,
        }),
      )
      mesh.visible = part.visible !== false
      mesh.userData = { slotId: part.materialSlot, ...part.metadata }
      if (part.localMatrix) {
        mesh.matrixAutoUpdate = false
        mesh.matrix.fromArray(part.localMatrix)
      }
      root.add(mesh)
    }
  }
  scene.updateMatrixWorld(true)
  const document: RoomSceneInput = liveRoomScene(true) ?? {
    bounds: new Box3(),
    levels: [],
    zones: [],
    covers: [],
    walls: [],
    openings: [],
    lamps: [],
    virtualLampsOn: true,
  }
  const walls: RoomSceneInput['walls'] = []
  const levels = Object.values(nodes).filter((node) => node.type === 'level')
  for (const node of Object.values(nodes)) {
    if (node.type !== 'wall') continue
    for (const child of objects.get(node.id)!.children)
      if (child instanceof Mesh && child.visible && objects.get(child.name) !== child)
        walls.push({
          object: child,
          levelIndex: levels.findIndex((level) => level.id === node.parentId),
        })
  }
  const mesh: RoomSceneInput = {
    ...document,
    documentWalls: undefined,
    walls,
    openings: document.openings.map((opening) => ({
      ...opening,
      object: objects.get(opening.id)!,
    })),
  }
  return {
    document,
    mesh,
    objects,
    dispose() {
      disposeObject3DResources(scene)
      sceneRegistry.clear()
      for (const [id, object] of oldObjects) sceneRegistry.nodes.set(id, object)
      for (const [key, ids] of Object.entries(oldTypes))
        for (const id of ids) sceneRegistry.byType[key]!.add(id)
      useScene.document.load({
        ...useScene.document.snapshot(),
        nodes: previous.nodes,
        rootNodeIds: previous.rootNodeIds,
      })
      useScene.setState(previous)
      restoreRegistry()
    },
  }
}

export function daylightParity(document: RoomSceneInput, mesh: RoomSceneInput) {
  const restore = restRoomOpenings()
  const a = snapshotRoomInput(document),
    b = snapshotRoomInput(mesh)
  restore()
  const actual = new RoomLighting(),
    expected = new RoomLighting()
  try {
    actual.build(a.input)
    expected.build(b.input)
    actual.updateDoors(() => 0)
    expected.updateDoors(() => 0)
    assert.deepEqual(
      actual.portals.map((portal) => [portal.doorId, portal.gain]),
      expected.portals.map((portal) => [portal.doorId, portal.gain]),
      'Door portal identity and gain',
    )
    let doorError = 0,
      portalError = 0
    const error = (a: number[], b: number[]) =>
      Math.max(0, ...a.map((value, index) => Math.abs(value - b[index]!)))
    for (const opening of a.input.openings) {
      if (opening.kind !== 'door') continue
      const other = b.input.openings.find((entry) => entry.id === opening.id)!
      const box = new Box3().setFromObject(opening.object),
        old = new Box3().setFromObject(other.object)
      assert.equal(box.isEmpty(), old.isEmpty(), `Empty door ${opening.id}`)
      if (box.isEmpty()) continue
      doorError = Math.max(
        doorError,
        error(
          [...box.min.toArray(), ...box.max.toArray()],
          [...old.min.toArray(), ...old.max.toArray()],
        ),
      )
    }
    assert.equal(actual.openings.length, expected.openings.length, 'Opening cluster count')
    const openingNumbers = (opening: (typeof actual.openings)[number]) => [
      opening.a,
      opening.b,
      ...opening.center.toArray(),
      ...opening.normal.toArray(),
      opening.width,
      opening.height,
    ]
    for (const [index, opening] of actual.openings.entries()) {
      assert.equal(opening.doorId, expected.openings[index]!.doorId, 'Opening door identity')
      assert(
        error(openingNumbers(opening), openingNumbers(expected.openings[index]!)) <= 0.001,
        `Opening cluster ${index}: ${JSON.stringify(openingNumbers(opening))} != ${JSON.stringify(openingNumbers(expected.openings[index]!))}`,
      )
    }
    const portals = actual.portals.filter((portal) => portal.kind === 0),
      oldPortals = expected.portals.filter((portal) => portal.kind === 0)
    assert.equal(portals.length, oldPortals.length, 'Window portal count')
    const portalNumbers = (portal: (typeof portals)[number]) => [
      ...portal.center.toArray(),
      ...portal.normal.toArray(),
      portal.width,
      portal.height,
    ]
    for (const [index, portal] of portals.entries()) {
      assert.equal(portal.room, oldPortals[index]!.room, 'Window portal room')
      portalError = Math.max(
        portalError,
        error(portalNumbers(portal), portalNumbers(oldPortals[index]!)),
      )
    }
    let cells = 0,
      disagreements = 0,
      nonEdge = 0
    const map = expected.map as any
    const walls = document.documentWalls ?? []
    const edgeDistance = (x: number, z: number) =>
      Math.min(
        ...walls.flatMap((wall) =>
          wall.footprint.map((a, index) => {
            const b = wall.footprint[(index + 1) % wall.footprint.length]!
            const dx = b[0] - a[0],
              dz = b[1] - a[1]
            const t = Math.max(
              0,
              Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz)),
            )
            return Math.hypot(x - a[0] - t * dx, z - a[1] - t * dz)
          }),
        ),
      )
    for (const level of map.levels) {
      const [cos, sin] = map.turns[level.building]
      for (const cluster of level.clusters) {
        for (let j = cluster.tz0 * 16; j < (cluster.tz0 + cluster.th) * 16; j++) {
          for (let i = cluster.tx0 * 16; i < (cluster.tx0 + cluster.tw) * 16; i++) {
            const mx = map.originX + (i + 0.5) * 0.1,
              mz = map.originZ + (j + 0.5) * 0.1
            const x = mx * cos - mz * sin,
              z = mx * sin + mz * cos
            cells++
            if (actual.map.roomAt(x, level.y + 1, z) === expected.map.roomAt(x, level.y + 1, z))
              continue
            disagreements++
            if (edgeDistance(x, z) > Math.SQRT2 * 0.1) nonEdge++
          }
        }
      }
    }
    const result = {
      clusters: actual.openings.length,
      portals: portals.length,
      doorError,
      portalError,
      cells,
      disagreements,
      nonEdge,
      agreement: cells ? 1 - disagreements / cells : 1,
    }
    assert(doorError <= 0.001, `Door box error ${doorError}`)
    assert(portalError <= 0.001, `Portal error ${portalError}`)
    assert.equal(result.agreement, 1, `Cell agreement ${JSON.stringify(result)}`)
    assert.equal(nonEdge, 0, 'Non-edge disagreements')
    return result
  } finally {
    a.dispose()
    b.dispose()
    actual.dispose()
    expected.dispose()
  }
}

/** The wall-only plate corpus uses the same room extraction and alternating cuts as wall-room parity. */
export function wallCorpusScene(coordinates: Partial<WallNode>[]): Record<string, AnyNode> {
  const level = LevelNode.parse({ id: 'level_corpus', height: 3 })
  const walls = coordinates.map((wall, index) =>
    WallNode.parse({ ...wall, id: `wall_corpus_${index}`, parentId: level.id }),
  )
  const rooms = extractRooms(walls)
  const zones = rooms.map((room, index) =>
    ZoneNode.parse({
      id: `zone_corpus_${index}`,
      parentId: level.id,
      name: 'Room',
      polygon: room.referencePolygon,
      holes: room.holes,
    }),
  )
  const ceilings = zones.map((zone, index) =>
    CeilingNode.parse({
      id: `ceiling_corpus_${index}`,
      parentId: level.id,
      polygon: zone.polygon,
      holes: zone.holes,
      height: 3,
    }),
  )
  const openings = walls.map((wall, index) => {
    const length = Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])
    const opening =
      index % 2 === 0
        ? DoorNode.parse({
            id: `door_corpus_${index}`,
            parentId: wall.id,
            width: Math.min(0.8, length / 2),
            height: 2,
            position: [length / 2, 1, 0],
          })
        : WindowNode.parse({
            id: `window_corpus_${index}`,
            parentId: wall.id,
            width: Math.min(0.8, length / 2),
            height: 1.4,
            position: [length / 2, 1.6, 0],
          })
    wall.children = [opening.id]
    return opening
  })
  level.children = [...walls, ...zones, ...ceilings].map((node) => node.id)
  return Object.fromEntries(
    [level, ...walls, ...zones, ...ceilings, ...openings].map((node) => [node.id, node]),
  )
}
