import { describe, expect, test } from 'bun:test'
import {
  DoorNode,
  type FloorplanGeometry,
  type GeometryContext,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { buildDoorPreviewMesh } from '@pascal-app/viewer'
import * as THREE from 'three'
import { buildDoorFloorplan } from './floorplan'

/**
 * The plan draws an automatic door's leaves where the 3D door builds them, across the wall: from
 * the frame's face in the reveal, from the wall's face on it, for a frame shallower or deeper than
 * the wall. Both read the door's depth from `getDoorDepth`.
 */
const WALL = 0.2
const wall = WallNode.parse({ id: 'wall_parity', start: [0, 0], end: [6, 0], thickness: WALL })

function planLeaves(door: DoorNode): [number, number][] {
  const geometry = buildDoorFloorplan(door, {
    children: [],
    parent: wall,
    resolve: () => undefined,
    siblings: [],
  } as GeometryContext)
  const children = geometry?.kind === 'group' ? geometry.children : []
  return (
    children
      .filter(
        (item): item is Extract<FloorplanGeometry, { kind: 'polygon' }> =>
          item.kind === 'polygon' && !item.strokeDasharray,
      )
      .map((item) => {
        const zs = item.points.map((point) => point[1])
        return [Math.min(...zs), Math.max(...zs)] as [number, number]
      })
      // The leaves are 4 cm deep; the footprint and side panels are not.
      .filter(([z0, z1]) => Math.abs(z1 - z0 - 0.04) < 1e-6)
      .sort((a, b) => a[0] - b[0])
  )
}

function modelLeaves(door: DoorNode): [number, number][] {
  const previous = useScene.getState().nodes
  useScene.setState({ nodes: { ...previous, [wall.id]: wall } })
  const mesh = buildDoorPreviewMesh(door)
  useScene.setState({ nodes: previous })
  // In the door's own frame, as the plan measures from the door's centre plane.
  mesh.updateMatrixWorld(true)
  const toDoor = mesh.matrixWorld.clone().invert()
  const leaves: [number, number][] = []
  mesh.traverse((part) => {
    if (!part.name.startsWith('door-sliding-leaf-')) return
    const box = new THREE.Box3().setFromObject(part).applyMatrix4(toDoor)
    leaves.push([box.min.z, box.max.z])
  })
  return leaves.sort((a, b) => a[0] - b[0])
}

describe('the plan and the 3D door agree across the wall', () => {
  for (const mounting of ['reveal', 'face'] as const)
    for (const frameDepth of [0.07, WALL, 0.4])
      test(`${mounting}, a ${frameDepth} m frame in a ${WALL} m wall`, () => {
        const door = DoorNode.parse({
          id: 'door_parity',
          parentId: wall.id,
          wallId: wall.id,
          position: [3, 1.05, 0],
          doorType: 'sliding',
          slidingStyle: 'telescopic',
          leafCount: 3,
          width: 1.5,
          sidelightLeft: 0.6,
          frameDepth,
          mounting,
          handle: false,
        })
        const plan = planLeaves(door)
        const model = modelLeaves(door)
        expect(plan).toHaveLength(3)
        expect(model).toHaveLength(3)
        // Plan z runs along the wall's normal, door-local z for a door facing it.
        plan.forEach(([z0, z1], i) => {
          expect(z0).toBeCloseTo(model[i]![0], 6)
          expect(z1).toBeCloseTo(model[i]![1], 6)
        })
      })
})
