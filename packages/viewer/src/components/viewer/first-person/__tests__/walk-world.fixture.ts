import {
  type AnyNode,
  type AnyNodeDefinition,
  elementBaseKind,
  registerNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { Group, type Mesh, Raycaster, Vector3 } from 'three'
import type { ViewerContribution } from '../../../../lib/viewer-contribution'
import { buildFirstPersonColliderWorldFromRegistry, type WalkWorld } from '../build-collider-world'
import { stepCapsuleWithBvhCollisions } from '../bvh-capsule-collision'
import { acquireWalkColliderCells } from '../walk-collider-cells'

const DOWN = new Vector3(0, -1, 0)
/** The standing capsule's centre over the floor: 0.5 m of float, then half of 0.25 + 0.8 + 0.25. */
export const CENTRE = 1.15
const releases: Array<() => void> = []

/** Gives back every world that was asked for here. */
export function releaseWorlds() {
  for (const release of releases.splice(0)) release()
}

/** The world the Walk controller installs around a point, through the cell stream. */
export function streamed(x: number, y: number, z: number): WalkWorld {
  const lease = acquireWalkColliderCells(undefined)
  releases.push(() => lease.release())
  const at = new Vector3(x, y, z)
  let world = lease.stream.advance(at, false)
  while (lease.stream.pending) world = lease.stream.advance(at, false)
  if (!world) throw new Error('no collision world')
  return world
}

function merged(): WalkWorld {
  const world = buildFirstPersonColliderWorldFromRegistry()
  if (!world) throw new Error('no collision world')
  releases.push(world.dispose)
  return world
}

export const worlds = [
  ['streamed', () => streamed(0, 1, 0)],
  ['merged', merged],
] as const

export function floorUnder(world: WalkWorld, x: number, z: number, from = 50) {
  const ray = new Raycaster(new Vector3(x, from, z), DOWN)
  return ray.intersectObjects(world.meshes ?? [world.mesh], false)[0]?.point.y
}

/** Walks the standing capsule in a straight line at 3 m/s and returns where it ends. */
export function walk(world: WalkWorld, from: [number, number], to: [number, number], floor = 0) {
  const position = new Vector3(from[0], floor + CENTRE, from[1])
  const path = new Vector3(to[0] - from[0], 0, to[1] - from[1])
  const frames = Math.ceil((path.length() / 3) * 60)
  const velocity = path.clone().normalize().multiplyScalar(3)
  for (let i = 0; i < frames; i++)
    stepCapsuleWithBvhCollisions({
      position,
      velocity,
      colliderMeshes: world.meshes ?? [world.mesh],
      capsuleRadius: 0.25,
      capsuleLength: 0.8,
      delta: 1 / 60,
    })
  return position
}

export const square = (half: number): Array<[number, number]> => [
  [-half, -half],
  [half, -half],
  [half, half],
  [-half, half],
]

export function register(
  kind: string,
  category: AnyNodeDefinition['category'],
  schema: unknown,
  viewer?: ViewerContribution,
) {
  const base = elementBaseKind(kind)
  registerNode({
    kind,
    schema,
    schemaVersion: base?.version ?? 1,
    elementBase: Boolean(base),
    category,
    capabilities: {},
    extensions: { 'pascal:viewer': viewer },
  } as never)
}

export function setNodes(...nodes: AnyNode[]) {
  useScene.setState({ nodes: Object.fromEntries(nodes.map((node) => [node.id, node])) } as never)
}

export function mount(node: AnyNode, ...meshes: Mesh[]) {
  const root = new Group()
  if (meshes.length) root.add(...meshes)
  root.updateMatrixWorld(true)
  sceneRegistry.nodes.set(node.id, root)
  sceneRegistry.byType[node.type]?.add(node.id)
  return root
}
