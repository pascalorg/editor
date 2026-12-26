import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  DoorNode,
  getWallChordFractionAt,
  getWallCurveFrameAt,
  getWallCurveLength,
  getWallTopLineForNodes,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  releaseTop,
  SceneDocument,
  WallNode,
  wallTopAt,
} from '@pascal-app/core'
import { generateRoofSegmentGeometry } from '@pascal-app/viewer/geometry'
import * as THREE from 'three'
import { resolveRoofGeometryDependencies } from '../roof/plain-geometry'
import { buildPlainWallGeometry, buildWallPlainInput } from './plain-geometry'

const STOREY = 2.7

/** A wall crossing under a turned roof at an angle, attached to it. */
function wallUnder(roof: Partial<RoofSegmentNode>, wall: Partial<WallNode> = {}) {
  const nodes = [
    BuildingNode.parse({ id: 'building_1' }),
    LevelNode.parse({ id: 'level_0', parentId: 'building_1', level: 0, height: STOREY }),
    LevelNode.parse({ id: 'level_1', parentId: 'building_1', level: 1, height: 3 }),
    RoofNode.parse({
      id: 'roof_1',
      parentId: 'level_1',
      position: [0.3, 0.1, -0.2],
      rotation: 0.4,
    }),
    RoofSegmentNode.parse({
      id: 'rseg_1',
      parentId: 'roof_1',
      width: 10,
      depth: 7.5,
      pitch: 35,
      wallHeight: 0,
      position: [0.5, 0, 0.1],
      rotation: 0.2,
      ...roof,
    }),
    WallNode.parse({
      id: 'wall_1',
      parentId: 'level_0',
      start: [-2.4, -2],
      end: [2.9, 1.8],
      top: { target: 'roof_1', feature: 'underside', offset: 0 },
      ...wall,
    }),
    DoorNode.parse({ id: 'door_1', parentId: 'wall_1', position: [3.4, 1.05, 0], height: 2.1 }),
  ]
  const doc = new SceneDocument()
  doc.transact({ origin: 'local' }, (tx) =>
    tx.createNodes(nodes.map((node) => ({ node, parentId: node.parentId as AnyNode['id'] }))),
  )
  return doc.snapshot().nodes
}

const solid = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })
const cast = (object: THREE.Object3D, x: number, y: number, z: number, up: 1 | -1) =>
  new THREE.Raycaster(new THREE.Vector3(x, y, z), new THREE.Vector3(0, up, 0))
    .intersectObject(object, true)
    .map(({ point }) => point.y)

describe('a wall attached to a roof', () => {
  for (const roofType of ['gable', 'hip', 'shed', 'gambrel', 'mansard', 'dutch', 'flat'] as const)
    test(`meets the drawn underside of a ${roofType} roof all along`, () => {
      const nodes = wallUnder({ roofType })
      const wall = nodes.wall_1 as WallNode
      const segment = nodes.rseg_1 as RoofSegmentNode
      const bare = { ...segment, wallShell: 'omit' as const }
      const deck = new THREE.Mesh(generateRoofSegmentGeometry(bare), solid)
      deck.position.set(...segment.position)
      deck.rotation.y = segment.rotation
      const roof = new THREE.Group().add(deck)
      const { position, rotation } = nodes.roof_1 as RoofNode
      roof.position.set(...position)
      roof.position.y += STOREY
      roof.rotation.y = rotation
      roof.updateMatrixWorld(true)

      const body = new THREE.Group()
      for (const part of buildPlainWallGeometry(buildWallPlainInput(wall, nodes)).parts) {
        const geometry = new THREE.BufferGeometry()
        geometry.setAttribute('position', new THREE.BufferAttribute(part.positions, 3))
        if (part.indices) geometry.setIndex(new THREE.BufferAttribute(part.indices, 1))
        body.add(new THREE.Mesh(geometry, solid))
      }
      body.position.set(wall.start[0], 0, wall.start[1])
      body.rotation.y = -Math.atan2(wall.end[1] - wall.start[1], wall.end[0] - wall.start[0])
      body.updateMatrixWorld(true)

      const line = getWallTopLineForNodes(wall, nodes)
      const length = getWallCurveLength(wall)
      for (let i = 1; i < 60; i++) {
        const { x, y: z } = getWallCurveFrameAt(wall, i / 60).point
        const top = wallTopAt(line, getWallChordFractionAt(wall, (i / 60) * length))
        const under = cast(roof, x, -5, z, 1).map((y) => Math.abs(y - top))
        expect(Math.min(...under)).toBeLessThan(0.005)
        expect(Math.abs(cast(body, x, 20, z, -1)[0]! - top)).toBeLessThan(0.005)
      }
    })

  test('is refused where no wall can follow: on a curve, or under a round or a trimmed part', () => {
    for (const [roof, wall] of [
      [{}, { curveOffset: 1.2 }],
      [{ roofType: 'barrel' }, {}],
      [{ roofType: 'conical' }, {}],
      [{ trim: { left: 0.5 } }, {}],
    ] as [Partial<RoofSegmentNode>, Partial<WallNode>][])
      expect(() => wallUnder(roof, wall)).toThrow('No roof to attach to')
  })

  test('fills a gable the roof then draws none of, while it is attached to it', () => {
    const roof = {
      roofType: 'gable',
      width: 6,
      depth: 5,
      position: [0, 0, 0],
      rotation: 0,
    } as const
    // Over the roof's turned frame: its right end.
    const end = (z: number): [number, number] => [
      0.3 + 3 * Math.cos(0.4) + z * Math.sin(0.4),
      -0.2 - 3 * Math.sin(0.4) + z * Math.cos(0.4),
    ]
    const nodes = wallUnder(roof, { start: end(-2.5), end: end(2.5) })
    const segment = nodes.rseg_1 as RoofSegmentNode
    const panel = (scene: typeof nodes, side: 1 | -1) => {
      const { cuts } = resolveRoofGeometryDependencies(segment, { sceneNodes: scene })
      const mesh = new THREE.Mesh(generateRoofSegmentGeometry(segment, scene, { cuts }), solid)
      mesh.updateMatrixWorld(true)
      return new THREE.Raycaster(
        new THREE.Vector3(9 * side, 0.6, 0.3),
        new THREE.Vector3(-side, 0, 0),
      )
        .intersectObject(mesh)
        .some(({ point }) => Math.abs(point.x * side - 3) < 0.2)
    }
    expect([panel(nodes, 1), panel(nodes, -1)]).toEqual([false, true])
    const wall = nodes.wall_1 as WallNode
    // Detached, whatever its shape, the roof closes the gable itself.
    for (const how of ['keep', 'storey'] as const)
      expect(panel({ ...nodes, wall_1: { ...wall, ...releaseTop(wall, how) } }, 1)).toBe(true)
    // Moved off the gable, or ending under it, it fills nothing.
    expect(panel({ ...nodes, wall_1: { ...wall, start: end(-2.5), end: [0, 0] } }, 1)).toBe(true)
    expect(panel({ ...nodes, wall_1: { ...wall, top: { ...wall.top!, offset: -1 } } }, 1)).toBe(
      true,
    )
  })
})
