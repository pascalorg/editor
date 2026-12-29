import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  heightAt,
  persistedTerrainFieldOf,
  type SiteNode,
  terrainOverFloorCuts,
  terrainOverFloors,
} from '@pascal-app/core'
import {
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  Raycaster,
  Vector3,
} from 'three'
import { agentHouse, runSettled } from '../../../core/src/agent-operations/__fixtures__/sloped-lots'
import type { GroundCutFaceSpec } from './ramp-cut-faces'
import { buildTerrainGroundMesh } from './terrain-ground'

/** The house of the lot (x -6..6, z -4..4) put in a hill, open to +z, and its ground as it is drawn. */
function drawn() {
  const nodes = runSettled(agentHouse({ ground: null }), 'seat_house', {
    strategy: 'earth_sheltered',
  }).nodes as Record<AnyNodeId, AnyNode>
  const field = persistedTerrainFieldOf(nodes['site_lot' as AnyNodeId] as SiteNode, nodes)!
  const holes = terrainOverFloors(nodes)
  const cuts = terrainOverFloorCuts(nodes).map(
    (cut): GroundCutFaceSpec => ({
      ring: cut.ring,
      structureAt: (x, z) =>
        cut.meetsRoof?.(x, z) ? null : { top: cut.floorY, bottom: cut.floorY - 0.15 },
    }),
  )
  const material = new MeshBasicMaterial({ side: DoubleSide })
  const ground = buildTerrainGroundMesh(field, field, holes, cuts)
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(ground.positions, 3))
  geometry.setIndex([...ground.indices])
  const tiled = new Group().add(new Mesh(geometry, material))
  tiled.updateMatrixWorld(true)
  return { nodes, field, tiled }
}

const { field, tiled } = drawn()
const hits = (from: Vector3, direction: Vector3, far = 100) =>
  new Raycaster(from, direction.normalize(), 0, far).intersectObject(tiled)

test('no ground stands in the room, whichever way one looks across it', () => {
  for (let y = 0.15; y < 2.6; y += 0.3) {
    for (let z = -3.9; z < 3.9; z += 0.17)
      expect(hits(new Vector3(-5.9, y, z), new Vector3(1, 0, 0), 11.8), `z ${z}`).toEqual([])
    for (let x = -5.9; x < 5.9; x += 0.17)
      expect(hits(new Vector3(x, y, -3.9), new Vector3(0, 0, 1), 7.8), `x ${x}`).toEqual([])
  }
})

test('from the room up there is only the ceiling, then the hill over it', () => {
  for (const [x, z] of [
    [0.03, 0.04],
    [-5.71, -3.67],
    [4.13, 2.21],
  ] as const) {
    const [hill, ...more] = hits(new Vector3(x, 30, z), new Vector3(0, -1, 0))
    expect(more).toEqual([])
    expect(hill!.point.y).toBeCloseTo(heightAt(field, x, z), 3)
    expect(hill!.point.y).toBeGreaterThan(2.7)
  }
})

test('the facade looks out over the apron, no earth across the door', () => {
  for (let x = -5.9; x < 5.9; x += 0.31)
    expect(hits(new Vector3(x, 1.5, 3.5), new Vector3(0, 0, 1), 14), `x ${x}`).toEqual([])
  expect(heightAt(field, 0, 5)).toBeCloseTo(0, 5)
})
