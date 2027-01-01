import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  DoorNode,
  elementBaseKind,
  LevelNode,
  nodeRegistry,
  registerNode,
  SiteNode,
  sceneRegistry,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { BoxGeometry, Mesh, MeshBasicMaterial, Vector3 } from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import { stepConstrainedCapsule } from './constrained-capsule-step'
import { walkClearance } from './walk-clearance'

const restoreRegistry = nodeRegistry._snapshot()
const prevScene = useScene.getState()

afterEach(() => {
  sceneRegistry.clear()
  restoreRegistry()
  useScene.setState(prevScene, true)
})

function registerDoorStrip() {
  const existing = nodeRegistry.get('door')
  if (existing?.walkCollisionStrip) return
  const base = elementBaseKind('door')
  registerNode({
    ...(existing ?? {
      kind: 'door',
      schema: DoorNode,
      schemaVersion: base?.version ?? 1,
      elementBase: Boolean(base),
      category: 'opening',
      capabilities: {},
    }),
    walkCollisionStrip(node: AnyNode) {
      const parentId = node.parentId as AnyNodeId
      return { host: parentId, x: 0, z: 0, nx: 0, nz: 1, depth: 0.4 }
    },
  } as never)
}

describe('Sign-Off #10 merge guards', () => {
  test('B2: rotated linked floor disables single-strip walk clearance so linked openings cannot be entered', () => {
    registerDoorStrip()
    const site = SiteNode.parse({ id: 'site_1', children: ['building_1'] })
    const building = BuildingNode.parse({
      id: 'building_1',
      parentId: 'site_1',
      children: ['level_proto', 'level_linked'],
    })
    const proto = LevelNode.parse({
      id: 'level_proto',
      parentId: 'building_1',
      level: 0,
      children: ['wall_1'],
    })
    const linked = LevelNode.parse({
      id: 'level_linked',
      parentId: 'building_1',
      level: 1,
      instanceOf: { prototypeLevelId: 'level_proto', rotationDeg: 90 },
      children: [],
    })
    const wall = WallNode.parse({
      id: 'wall_1',
      parentId: 'level_proto',
      start: [-2, 0],
      end: [2, 0],
      children: ['door_1'],
    })
    const door = DoorNode.parse({
      id: 'door_1',
      parentId: 'wall_1',
      wallId: 'wall_1',
      position: [2, 1.05, 0],
    })

    useScene.setState({
      nodes: {
        site_1: site,
        building_1: building,
        level_proto: proto,
        level_linked: linked,
        wall_1: wall,
        door_1: door,
      } as unknown as Record<AnyNodeId, AnyNode>,
      rootNodeIds: ['site_1' as AnyNodeId],
    })

    const baseRev = useScene.document.revision()
    const clearance = walkClearance()
    const unsub = useScene.document.subscribe((commit) => clearance.edit(commit))
    try {
      useScene.getState().updateNode('door_1' as AnyNodeId, { position: [2.2, 1.05, 0] })
      // Rotated linked level exists for `level_proto`: clearance must be conservatively disabled.
      expect(clearance.permits(baseRev, new Vector3(0, 1, 5), 0.25)).toBe(false)
      expect(clearance.permits(baseRev, new Vector3(5, 1, 0), 0.25)).toBe(false)
    } finally {
      unsub()
    }
  })

  test('B3: walkClearance covers only its edited node and host wall, not unrelated static nodes', () => {
    registerDoorStrip()
    const site = SiteNode.parse({ id: 'site_1', children: ['building_1'] })
    const building = BuildingNode.parse({
      id: 'building_1',
      parentId: 'site_1',
      children: ['level_1'],
    })
    const level = LevelNode.parse({
      id: 'level_1',
      parentId: 'building_1',
      level: 0,
      children: ['wall_1'],
    })
    const wall = WallNode.parse({
      id: 'wall_1',
      parentId: 'level_1',
      start: [-2, 0],
      end: [2, 0],
      children: ['door_1'],
    })
    const door = DoorNode.parse({
      id: 'door_1',
      parentId: 'wall_1',
      wallId: 'wall_1',
      position: [2, 1.05, 0],
    })

    useScene.setState({
      nodes: {
        site_1: site,
        building_1: building,
        level_1: level,
        wall_1: wall,
        door_1: door,
      } as unknown as Record<AnyNodeId, AnyNode>,
      rootNodeIds: ['site_1' as AnyNodeId],
    })

    const baseRev = useScene.document.revision()
    const clearance = walkClearance()
    const unsub = useScene.document.subscribe((commit) => clearance.edit(commit))
    try {
      useScene.getState().updateNode('door_1' as AnyNodeId, { position: [2.2, 1.05, 0] })
      expect(clearance.permits(baseRev, new Vector3(0, 1, 5), 0.25)).toBe(true)
      expect(clearance.covers('door_1')).toBe(true)
      expect(clearance.covers('wall_1')).toBe(true)
      expect(clearance.covers('column_new')).toBe(false)
    } finally {
      unsub()
    }
  })

  test('B4: airborne walker deflected into constrained strip falls safely without hovering or accumulating gravity', () => {
    // 45-degree wall deflecting +X motion toward -Z (into the constrained strip z <= 0.4).
    const wallGeo = new BoxGeometry(4, 6, 0.2)
    wallGeo.rotateY(Math.PI / 4)
    wallGeo.translate(1.2, 3, 1.2)
    wallGeo.boundsTree = new MeshBVH(wallGeo)
    const wallMesh = new Mesh(wallGeo, new MeshBasicMaterial())
    wallMesh.updateMatrixWorld(true)

    const floorGeo = new BoxGeometry(20, 0.2, 20)
    floorGeo.translate(0, -0.1, 0)
    floorGeo.boundsTree = new MeshBVH(floorGeo)
    const floorMesh = new Mesh(floorGeo, new MeshBasicMaterial())
    floorMesh.updateMatrixWorld(true)

    // Constrain motion across z = 0.65 (capsule radius 0.25 -> must keep z > 0.90).
    const constrainStep = (pos: Vector3, vel: Vector3, radius: number, dt: number) => {
      const nextZ = pos.z + vel.z * dt
      if (nextZ <= 0.65 + radius && vel.z < 0) vel.z = 0
    }

    const position = new Vector3(0.75, 2.5, 0.95)
    const velocity = new Vector3(0, 0, 0)
    const movingDir = new Vector3()
    const velocityOnPlane = new Vector3()
    const upAxis = new Vector3(0, 1, 0)
    const stepStart = new Vector3()
    const stepTaken = new Vector3()
    const dt = 1 / 60

    try {
      for (let frame = 0; frame < 90; frame++) {
        velocity.x = 3 // Push into the 45-degree wall so deflection aims toward -Z.
        velocity.y -= 9.81 * dt
        stepConstrainedCapsule({
          position,
          velocity,
          movingDir,
          velocityOnPlane,
          upAxis,
          stepStart,
          stepTaken,
          colliderMeshes: [wallMesh, floorMesh],
          capsuleRadius: 0.25,
          capsuleLength: 0.8,
          delta: dt,
          maxIterations: 6,
          pushBackDamping: 0.001,
          pushBackThreshold: 0.001,
          constrainStep,
        })
        // Never crosses into the constrained strip and never accumulates runaway gravity.
        expect(position.z).toBeGreaterThanOrEqual(0.89)
        expect(velocity.y).toBeGreaterThan(-12)
      }
      // Reached the floor instead of hovering at Y=2.5.
      expect(position.y).toBeLessThan(1.0)
    } finally {
      wallGeo.dispose()
      floorGeo.dispose()
    }
  })
})
