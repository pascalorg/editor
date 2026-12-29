import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  heightAt,
  nodeRegistry,
  persistedTerrainFieldOf,
  type SiteNode,
  SlabNode,
  sceneRegistry,
  terrainOverFloorCuts,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { BoxGeometry, DoubleSide, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three'
import {
  agentHouse,
  runSettled,
} from '../../../../../core/src/agent-operations/__fixtures__/sloped-lots'
import { mount, register, releaseWorlds, worlds } from './__tests__/walk-world.fixture'
import type { WalkWorld } from './build-collider-world'
import { stepCapsuleWithBvhCollisions } from './bvh-capsule-collision'
import { buildFloorCutSkirtColliderGeometry } from './floor-cut-skirts'
import {
  FLOAT_SPRING,
  STAND_CAPSULE,
  STAND_FLOAT_HEIGHT,
  STAND_REST,
  WALK_GRAVITY,
} from './walk-scale'

const [RADIUS, LENGTH] = STAND_CAPSULE as [number, number]
const DAMPING = 36
const FLOOR = 0.05
const restoreRegistry = nodeRegistry._snapshot()
let nodes: Record<AnyNodeId, AnyNode>

const box = (w: number, h: number, d: number, x: number, y: number, z: number) => {
  const part = new Mesh(new BoxGeometry(w, h, d), new MeshBasicMaterial())
  part.position.set(x, y, z)
  return part
}

beforeEach(() => {
  register('slab', 'structure', SlabNode)
  register('wall', 'structure', WallNode)
  // The house of the lot (x -6..6, z -4..4), in a hill open to +z, a 1 m doorway in its front wall.
  nodes = runSettled(agentHouse({ ground: null }), 'seat_house', { strategy: 'earth_sheltered' })
    .nodes as Record<AnyNodeId, AnyNode>
  useScene.setState({ nodes } as never)
  for (const node of Object.values(nodes)) {
    if (node.type === 'site') mount(node)
    if (node.type === 'slab') mount(node, box(12, 0.05, 8, 0, FLOOR - 0.025, 0))
    if (node.type !== 'wall') continue
    const [[ax, az], [bx, bz]] = [node.start, node.end]
    if (az === 4 && bz === 4)
      mount(node, box(5.5, 2.7, 0.1, -3.25, 1.35, 4), box(5.5, 2.7, 0.1, 3.25, 1.35, 4))
    else
      mount(
        node,
        box(
          Math.abs(bx - ax) + 0.1,
          2.7,
          Math.abs(bz - az) + 0.1,
          (ax + bx) / 2,
          1.35,
          (az + bz) / 2,
        ),
      )
  }
})

afterEach(() => {
  releaseWorlds()
  sceneRegistry.clear()
  restoreRegistry()
  useScene.setState({ nodes: {}, rootNodeIds: [] } as never)
})

/** Walks the capsule at 3 m/s along a line, held up as the controller holds it (gravity, and a
 * spring over whatever is under it): the height of its feet at every frame, and where it ends. */
function walk(world: WalkWorld, from: [number, number, number], to: [number, number]) {
  const position = new Vector3(from[0], from[1] + STAND_REST, from[2])
  const path = new Vector3(to[0] - from[0], 0, to[1] - from[2])
  const frames = Math.ceil((path.length() / 3) * 60)
  const pace = path.clone().normalize().multiplyScalar(3)
  const velocity = pace.clone()
  const colliderMeshes = world.meshes ?? [world.mesh]
  const delta = 1 / 60
  const reach = STAND_FLOAT_HEIGHT + RADIUS
  const feet: number[] = []
  let grounded = true
  for (let i = 0; i < frames; i++) {
    velocity.set(pace.x, velocity.y, pace.z)
    if (!grounded) velocity.y -= WALK_GRAVITY * (velocity.y < 0 ? 4 : 1) * delta
    const sensor = new Vector3(position.x, position.y - LENGTH / 2, position.z)
    const [hit] = new Raycaster(sensor, new Vector3(0, -1, 0), 0, reach + 0.35).intersectObjects(
      colliderMeshes,
      false,
    )
    grounded = Boolean(hit && hit.distance < reach)
    if (hit) {
      const normal = hit.face!.normal
      const push = (reach - hit.distance) * FLOAT_SPRING - velocity.dot(normal) * DAMPING
      velocity.addScaledVector(normal, (push - WALK_GRAVITY) * delta)
    }
    stepCapsuleWithBvhCollisions({
      position,
      velocity,
      colliderMeshes,
      capsuleRadius: RADIUS,
      capsuleLength: LENGTH,
      delta,
    })
    feet.push(position.y - STAND_REST)
  }
  return { position, feet }
}

/** The surface a drop from `from` lands on. */
function under(world: WalkWorld, x: number, from: number, z: number) {
  const ray = new Raycaster(new Vector3(x, from, z), new Vector3(0, -1, 0))
  return ray.intersectObjects(world.meshes ?? [world.mesh], false)[0]?.point.y
}

describe('walking a house in a hill', () => {
  for (const [name, build] of worlds) {
    test(`${name}: indoors the floor is the floor, in every corner, with the hill overhead`, () => {
      const world = build()
      expect(under(world, 0, 2, 0)).toBeCloseTo(FLOOR, 3)
      expect(under(world, -3, 2.75, 4)).toBeCloseTo(2.7, 3)
      for (const [from, to] of [
        [
          [0, FLOOR, 3],
          [0, -3],
        ],
        [
          [-5, FLOOR, -3],
          [5, -3],
        ],
        [
          [5, FLOOR, 3.4],
          [-5, 3.4],
        ],
        [
          [5.4, FLOOR, -3],
          [5.4, 3.3],
        ],
      ] as [[number, number, number], [number, number]][]) {
        const { position, feet } = walk(world, from, to)
        expect(Math.hypot(position.x - to[0], position.z - to[1]), `${from} to ${to}`).toBeLessThan(
          0.2,
        )
        expect(Math.max(...feet)).toBeLessThan(FLOOR + 0.03)
        expect(Math.min(...feet)).toBeGreaterThan(FLOOR - 0.03)
      }
    })

    test(`${name}: the door leads out onto the apron and on, level`, () => {
      const { position, feet } = walk(build(), [0, FLOOR, 1], [0, 9])
      expect(position.z).toBeGreaterThan(8.8)
      expect(Math.max(...feet)).toBeLessThan(FLOOR + 0.03)
      expect(Math.min(...feet)).toBeGreaterThan(-0.03)
    })

    test(`${name}: outside one climbs the berm and walks over the roof without a jump`, () => {
      const world = build()
      const field = persistedTerrainFieldOf(nodes['site_lot' as AnyNodeId] as SiteNode, nodes)!
      const { position, feet } = walk(world, [0, 0, -19], [0, 2])
      expect(position.z).toBeCloseTo(2, 1)
      expect(position.y - STAND_REST).toBeCloseTo(heightAt(field, 0, position.z), 1)
      expect(feet.at(-1)).toBeGreaterThan(3.4)
      for (let i = 1; i < feet.length; i++)
        expect(Math.abs(feet[i]! - feet[i - 1]!)).toBeLessThan(0.06)
      expect(under(world, 0, 20, 0)).toBeCloseTo(heightAt(field, 0, 0), 3)
      expect(under(world, 0, 2, 0)).toBeCloseTo(FLOOR, 3)
    })
  }

  test('no soil face closes the rim under the roof', () => {
    const field = persistedTerrainFieldOf(nodes['site_lot' as AnyNodeId] as SiteNode, nodes)!
    const cuts = terrainOverFloorCuts(nodes)
    const across = (geometry: ReturnType<typeof buildFloorCutSkirtColliderGeometry>) => {
      if (!geometry) return 0
      const mesh = new Mesh(geometry, new MeshBasicMaterial({ side: DoubleSide }))
      return new Raycaster(new Vector3(0, 1.5, 0), new Vector3(0, 0, 1), 0, 3.95).intersectObject(
        mesh,
      ).length
    }
    expect(across(buildFloorCutSkirtColliderGeometry(cuts, field))).toBe(0)
    // The same cuts with the mark taken off: the curtain that stood behind the facade.
    const unmarked = cuts.map(({ slabId, ring, floorY }) => ({ slabId, ring, floorY }))
    expect(across(buildFloorCutSkirtColliderGeometry(unmarked, field))).toBeGreaterThan(0)
  })
})
